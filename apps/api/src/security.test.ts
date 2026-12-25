import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_PANTRY, type ParsedRecipe } from '@haul/core';
import type { Reranker } from '@haul/resolver';
import { fixtureProduct, SAMPLE_CATALOG } from '@haul/resolver/fixtures';
import { type CatalogAdapter, FixtureCatalog, KrogerClient } from '@haul/retailers';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, serializeRequest } from './app';
import { loadEnv } from './lib/env';
import { assertPublicUrl, publicOnlyFetch, publicOnlyLookup } from './lib/ssrf';
import { MemoryStore } from './lib/store';

const ORIGIN = 'http://localhost:3000';
const base = {
  NODE_ENV: 'test',
  TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  SESSION_SECRET: randomBytes(48).toString('base64'),
  WEB_ORIGIN: ORIGIN,
};

const lookalike = (id: string, _term: string, brand: string) => fixtureProduct(id, `${brand} Pantry Staple`, brand, '16 oz', 3.99);

const NO_RECIPE_PAGE = '<html><body><h1>About us</h1><p>We sell knives.</p></body></html>';

function kroger(locationsBody: unknown = { data: [] }) {
  return new KrogerClient({
    clientId: 'id',
    clientSecret: 'secret',
    redirectUri: 'http://localhost:4000/auth/kroger/callback',
    fetch: (async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith('/token')) return new Response(JSON.stringify({ access_token: 'at', expires_in: 1800, token_type: 'bearer' }));
      if (u.includes('/locations')) return new Response(JSON.stringify(locationsBody));
      return new Response('{}', { status: 404 });
    }) as typeof fetch,
  });
}

async function build(opts: {
  env?: Record<string, string>;
  store?: MemoryStore;
  extractor?: { extract: (html: string, url: string) => Promise<ParsedRecipe | null> };
  reranker?: Reranker;
  pageFetch?: typeof fetch;
  urlGuard?: (u: URL) => Promise<unknown>;
  krogerClient?: KrogerClient;
  catalog?: CatalogAdapter;
} = {}) {
  const store = opts.store ?? new MemoryStore();
  const app = await buildApp({
    env: loadEnv({ ...base, ...opts.env }),
    store,
    kroger: opts.krogerClient ?? kroger(),
    catalog: opts.catalog ?? new FixtureCatalog(SAMPLE_CATALOG),
    instacart: null,
    walmart: null,
    extractor: opts.extractor ?? null,
    reranker: opts.reranker ?? null,
    pageFetch: opts.pageFetch,
    urlGuard: opts.urlGuard,
  });
  return { app, store };
}

async function mintCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({
    method: 'PUT',
    url: '/pantry',
    headers: { origin: ORIGIN },
    payload: { ...DEFAULT_PANTRY, krogerLocationId: null, modality: 'PICKUP' },
  });
  return res.cookies.find((c) => c.name === 'haul_sid')!.value;
}

describe('SSRF: page fetches only reach public addresses', () => {
  let server: Server;
  let port: number;
  beforeAll(async () => {
    server = createServer((_req, res) => res.end('internal secret'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('refuses IPv6 spellings of loopback and metadata addresses before connecting', async () => {
    for (const url of ['http://[::ffff:127.0.0.1]/', 'http://[::ffff:169.254.169.254]/latest/meta-data/', 'http://[::]/', 'http://0.0.0.0/']) {
      await expect(assertPublicUrl(url), url).rejects.toThrow();
    }
  });

  it('blocks a name that resolves to a private address at connect time, so DNS can not change in between', async () => {
    // A plain fetch reaches the internal server; the guarded one never connects.
    expect(await (await fetch(`http://localhost:${port}/`)).text()).toBe('internal secret');
    await expect(publicOnlyFetch(`http://localhost:${port}/`)).rejects.toThrow();
    const err = await new Promise<Error | null>((resolve) => (publicOnlyLookup as any)('localhost', { all: true }, (e: Error | null) => resolve(e)));
    expect(err?.message).toMatch(/private address/);
  });

  it('import gives a fixed message and no reason when a URL is refused', async () => {
    const { app } = await build();
    const res = await app.inject({ method: 'POST', url: '/recipes/import', headers: { origin: ORIGIN }, payload: { url: 'http://[::ffff:7f00:1]/' } });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe("Couldn't load that page. Check the link, or paste the ingredient list instead.");
  });
});

describe('sessions are only created when something is saved', () => {
  it('reads without a cookie create no user, no session and no cookie', async () => {
    const store = new MemoryStore();
    const { app } = await build({ store, env: { DEMO_MODE: 'true' } });
    const reads = [
      app.inject({ method: 'GET', url: '/pantry' }),
      app.inject({ method: 'GET', url: '/auth/kroger/status' }),
      app.inject({ method: 'GET', url: '/kroger/locations?zip=45202' }),
      app.inject({ method: 'DELETE', url: '/auth/kroger', headers: { origin: ORIGIN } }),
      app.inject({ method: 'POST', url: '/recipes/import', headers: { origin: ORIGIN }, payload: { text: 'Ingredients\n- 1 lb ground beef' } }),
      app.inject({ method: 'POST', url: '/baskets/abc/kroger', headers: { origin: ORIGIN }, payload: { lines: [{ key: 'x', upc: '0001111041700', packs: 1 }] } }),
    ];
    for (const [i, res] of (await Promise.all(reads)).entries()) {
      expect(res.statusCode, `read ${i}`).toBeLessThan(500);
      expect(res.cookies.find((c) => c.name === 'haul_sid')).toBeUndefined();
    }
    expect(store.users.size).toBe(0);
    expect(store.sessions.size).toBe(0);
  });

  it('saving the pantry still creates the user once and reuses it', async () => {
    const store = new MemoryStore();
    const { app } = await build({ store });
    const cookie = await mintCookie(app);
    await app.inject({ method: 'GET', url: '/pantry', headers: { cookie: `haul_sid=${cookie}` } });
    expect(store.users.size).toBe(1);
  });
});

describe('LLM spend caps', () => {
  it('stops reading pages with the LLM once the daily budget is spent', async () => {
    let calls = 0;
    const extractor = { extract: async () => (calls++, null) };
    const pageFetch = (async () => new Response(NO_RECIPE_PAGE, { headers: { 'content-type': 'text/html' } })) as typeof fetch;
    const { app } = await build({ extractor, pageFetch, urlGuard: async () => {}, env: { LLM_DAILY_PAGE_READS: '2' } });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await app.inject({ method: 'POST', url: '/recipes/import', headers: { origin: ORIGIN }, payload: { url: 'https://example.com/about' } });
      statuses.push(res.statusCode);
    }
    expect(calls).toBe(2);
    expect(statuses).toEqual([422, 422, 429, 429]);
  });

  it('caps LLM page reads per client', async () => {
    let calls = 0;
    const extractor = { extract: async () => (calls++, null) };
    const pageFetch = (async () => new Response(NO_RECIPE_PAGE)) as typeof fetch;
    const { app } = await build({ extractor, pageFetch, urlGuard: async () => {}, env: { CLIENT_DAILY_PAGE_READS: '1' } });
    for (let i = 0; i < 3; i++) await app.inject({ method: 'POST', url: '/recipes/import', headers: { origin: ORIGIN }, payload: { url: 'https://example.com/about' } });
    expect(calls).toBe(1);
  });

  it('stops reranking once the daily budget is spent, and still builds the list', async () => {
    const run = async (budget: string) => {
      let calls = 0;
      const reranker: Reranker = { rerank: async () => (calls++, null) };
      // Two near-identical products per search, so no line is high confidence and each one asks the reranker.
      const catalog: CatalogAdapter = {
        id: 'kroger',
        search: async (term) => [lookalike('1', term, 'Brand A'), lookalike('2', term, 'Brand B')],
      };
      const { app } = await build({ reranker, catalog, env: { LLM_DAILY_RERANKS: budget } });
      const headers = { cookie: `haul_sid=${await mintCookie(app)}`, origin: ORIGIN };
      const recipe = (await app.inject({ method: 'POST', url: '/recipes/import', headers, payload: { text: 'Ingredients\n- 1 lb ground beef\n- 1 (28 oz) can tomatoes\n- 1 onion' } })).json();
      const res = await app.inject({ method: 'POST', url: '/baskets', headers, payload: { recipes: [{ recipe }], retailer: 'kroger', locationId: '01400943' } });
      expect(res.statusCode).toBe(200);
      return calls;
    };
    const unlimited = await run('1000');
    expect(unlimited).toBe(3);
    expect(await run('1')).toBe(1);
  });
});

describe('lows', () => {
  it('reports a changed retailer response as a retailer problem, not a bad request', async () => {
    const { app } = await build({ krogerClient: kroger({ data: [{ unexpected: true }] }) });
    const res = await app.inject({ method: 'GET', url: '/kroger/locations?zip=45202' });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'kroger is having trouble right now' });
  });

  it('keeps the OAuth code and state out of the request log', () => {
    const line = serializeRequest({ method: 'GET', url: '/auth/kroger/callback?code=SECRET&state=S', hostname: 'h', ip: '1.2.3.4' });
    expect(line.url).toBe('/auth/kroger/callback');
    expect(serializeRequest({ method: 'GET', url: '/kroger/locations?zip=45202' }).url).toBe('/kroger/locations?zip=45202');
  });

  it('rejects cross-site writes that leave out Origin', async () => {
    const { app } = await build();
    const put = (headers: Record<string, string>) =>
      app.inject({ method: 'PUT', url: '/pantry', headers, payload: { ...DEFAULT_PANTRY, krogerLocationId: null, modality: 'PICKUP' } });
    expect((await put({ 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    expect((await put({ 'sec-fetch-site': 'same-site' })).statusCode).toBe(403);
    expect((await put({ origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await put({ 'sec-fetch-site': 'same-origin' })).statusCode).toBe(200);
    expect((await put({ origin: ORIGIN })).statusCode).toBe(200);
  });

  it('only accepts http(s) recipe links', async () => {
    const { app } = await build();
    const headers = { cookie: `haul_sid=${await mintCookie(app)}`, origin: ORIGIN };
    const imp = await app.inject({ method: 'POST', url: '/recipes/import', headers, payload: { url: 'javascript:alert(1)' } });
    expect(imp.statusCode).toBe(400);
    const recipe = { title: null, servings: null, sourceUrl: 'javascript:alert(document.cookie)', source: 'text', ingredients: [] };
    const res = await app.inject({ method: 'POST', url: '/baskets', headers, payload: { recipes: [{ recipe }], retailer: 'instacart' } });
    expect(res.statusCode).toBe(400);
  });

  it('bounds line keys on the cart routes', async () => {
    const { app } = await build();
    const headers = { cookie: `haul_sid=${await mintCookie(app)}`, origin: ORIGIN };
    const long = 'k'.repeat(121);
    const kr = await app.inject({ method: 'POST', url: '/baskets/x/kroger', headers, payload: { lines: [{ key: long, upc: '0001111041700', packs: 1 }] } });
    expect(kr.statusCode).toBe(400);
    const ic = await app.inject({ method: 'POST', url: '/baskets/x/instacart', headers, payload: { keys: [long] } });
    expect([400, 503]).toContain(ic.statusCode);
  });
});
