import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { SAMPLE_CATALOG } from '@haul/resolver/fixtures';
import { type CatalogAdapter, FixtureCatalog, KrogerClient, WalmartCatalog } from '@haul/retailers';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PANTRY } from '@haul/core';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app';
import { TokenBox } from './lib/crypto';
import { loadEnv } from './lib/env';
import { MemoryStore } from './lib/store';

const env = loadEnv({
  NODE_ENV: 'test',
  TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  SESSION_SECRET: randomBytes(48).toString('base64'),
  WEB_ORIGIN: 'http://localhost:3000',
});

const CHILI = `Ingredients
- 1 lb ground beef
- 1 (28 oz) can crushed tomatoes
- 2 (15-ounce) cans kidney beans
- 1 tsp kosher salt`;

let cartCalls: unknown[] = [];
const fakeKroger = new KrogerClient({
  clientId: 'id',
  clientSecret: 'secret',
  redirectUri: 'http://localhost:4000/auth/kroger/callback',
  fetch: (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/token')) return new Response(JSON.stringify({ access_token: 'user-at', refresh_token: 'rt', expires_in: 1800, token_type: 'bearer' }));
    if (u.endsWith('/cart/add')) {
      cartCalls.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch,
});

// Walmart's search ignores the store; /items with storeId returns store prices and stock.
const WALMART_SHELF: Record<string, { itemId: number; name: string; size: string; salePrice: number; stock: string }> = {
  'ground beef': { itemId: 101, name: 'All Natural 80% Lean Ground Beef, 1 lb', size: '1 lb', salePrice: 4.98, stock: 'Available' },
  'crushed tomatoes': { itemId: 102, name: 'Great Value Crushed Tomatoes, 28 oz', size: '28 oz', salePrice: 1.48, stock: 'Available' },
  'kidney beans': { itemId: 103, name: 'Great Value Dark Red Kidney Beans, 15.5 oz', size: '15.5 oz', salePrice: 0.78, stock: 'Not available' },
};
const fakeWalmart = new WalmartCatalog({
  consumerId: '00000000-0000-4000-8000-000000000000',
  keyVersion: 1,
  privateKey: generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey,
  fetch: (async (url: string | URL) => {
    const u = new URL(String(url));
    const shelf = Object.values(WALMART_SHELF);
    if (u.pathname.endsWith('/search')) {
      const hit = WALMART_SHELF[u.searchParams.get('query') ?? ''];
      return new Response(JSON.stringify({ items: hit ? [hit] : [] }));
    }
    const ids = (u.searchParams.get('ids') ?? '').split(',').map(Number);
    return new Response(JSON.stringify({ items: shelf.filter((i) => ids.includes(i.itemId)) }));
  }) as typeof fetch,
});

/** Saving something mints the session cookie; reads don't. */
async function mintCookie(app: FastifyInstance, origin = 'http://localhost:3000'): Promise<string> {
  const res = await app.inject({
    method: 'PUT',
    url: '/pantry',
    headers: { origin },
    payload: { ...DEFAULT_PANTRY, krogerLocationId: null, modality: 'PICKUP' },
  });
  const cookie = res.cookies.find((c) => c.name === 'haul_sid');
  if (!cookie) throw new Error(`no session cookie (status ${res.statusCode})`);
  return cookie.value;
}

async function setup(opts: { walmart?: WalmartCatalog } = {}) {
  const store = new MemoryStore();
  const app = await buildApp({ env, store, kroger: fakeKroger, catalog: new FixtureCatalog(SAMPLE_CATALOG), instacart: null, walmart: opts.walmart, urlGuard: async () => {} });
  const headers = { cookie: `haul_sid=${await mintCookie(app)}`, origin: env.WEB_ORIGIN };
  return { app, store, headers };
}

afterEach(() => {
  cartCalls = [];
});

describe('api', () => {
  it('imports pasted text, builds a basket, and adds only confirmed items', async () => {
    const { app, store, headers } = await setup();

    const recipe = (await app.inject({ method: 'POST', url: '/recipes/import', headers, payload: { text: CHILI } })).json();
    expect(recipe.ingredients).toHaveLength(4);

    const basket = await app.inject({ method: 'POST', url: '/baskets', headers, payload: { recipes: [{ recipe }], retailer: 'kroger', locationId: '01400943' } });
    expect(basket.statusCode).toBe(200);
    const { draftId, lines, excluded } = basket.json();
    expect(excluded.map((e: { key: string }) => e.key)).toContain('salt');
    expect(lines).toHaveLength(3);

    // Not linked yet
    const confirm = lines.map((l: any) => ({ key: l.need.key, upc: l.pick.upc, packs: l.packs }));
    const noAuth = await app.inject({ method: 'POST', url: `/baskets/${draftId}/kroger`, headers, payload: { lines: confirm } });
    expect(noAuth.statusCode).toBe(401);

    // Link Kroger via the real start/callback flow
    const start = await app.inject({ method: 'GET', url: '/auth/kroger/start?returnTo=/review', headers });
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    const cb = await app.inject({ method: 'GET', url: `/auth/kroger/callback?code=abc&state=${state}`, headers });
    expect(cb.headers.location).toBe('http://localhost:3000/review?kroger=connected');
    // tokens are encrypted at rest
    const [link] = [...store.links.values()];
    expect(link!.accessTokenEnc).not.toContain('user-at');

    // A UPC that wasn't on the review screen is refused
    const sneaky = await app.inject({ method: 'POST', url: `/baskets/${draftId}/kroger`, headers, payload: { lines: [{ key: 'ground beef', upc: '9999999999999', packs: 1 }] } });
    expect(sneaky.statusCode).toBe(400);

    const ok = await app.inject({ method: 'POST', url: `/baskets/${draftId}/kroger`, headers, payload: { lines: confirm, modality: 'PICKUP' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().added).toBe(3);
    expect(cartCalls).toHaveLength(1);
    // draft (retailer product data) is gone after the write
    expect(store.drafts.size).toBe(0);
    expect(store.events).toEqual([{ userId: expect.any(String), retailer: 'kroger', lineCount: 3 }]);
  });

  it('prices the same basket at Kroger and Walmart and links the Walmart cart', async () => {
    const { app, headers } = await setup({ walmart: fakeWalmart });
    const recipe = (await app.inject({ method: 'POST', url: '/recipes/import', headers, payload: { text: CHILI } })).json();
    const res = await app.inject({ method: 'POST', url: '/compare', headers, payload: { recipes: [{ recipe }], krogerLocationId: '01400943', walmartStoreId: '2214' } });
    expect(res.statusCode).toBe(200);
    const { comparison, lines, walmartCartUrl } = res.json();

    // Kidney beans are out at this Walmart, so they count in neither total.
    expect(comparison.compared).toEqual(['ground beef', 'crushed tomatoes']);
    const [kroger, walmart] = comparison.stores;
    expect(walmart).toEqual({ retailer: 'walmart', locationId: '2214', totalCents: 498 + 148, missing: ['kidney beans'] });
    const krogerCompared = lines.kroger.filter((l: any) => comparison.compared.includes(l.need.key));
    expect(kroger.totalCents).toBe(krogerCompared.reduce((sum: number, l: any) => sum + l.pick.priceCents * l.packs, 0));
    expect(kroger.totalCents).toBeGreaterThan(walmart.totalCents);
    expect(comparison.cheaper).toBe('walmart');
    expect(comparison.savingsCents).toBe(kroger.totalCents - walmart.totalCents);
    expect(walmartCartUrl).toBe('https://affil.walmart.com/cart/addToCart?items=101|1,102|1');
  });

  it('refuses a comparison when Walmart is not configured or the body has extra fields', async () => {
    const off = await setup();
    const payload = { recipes: [{ recipe: { title: null, servings: null, sourceUrl: null, source: 'text', ingredients: [] } }], krogerLocationId: '01400943', walmartStoreId: '2214' };
    expect((await off.app.inject({ method: 'POST', url: '/compare', headers: off.headers, payload })).statusCode).toBe(503);
    expect((await off.app.inject({ method: 'GET', url: '/walmart/stores?zip=45202', headers: off.headers })).statusCode).toBe(503);

    const on = await setup({ walmart: fakeWalmart });
    const extra = await on.app.inject({ method: 'POST', url: '/compare', headers: on.headers, payload: { ...payload, retailer: 'kroger' } });
    expect(extra.statusCode).toBe(400);
  });

  it('rejects cross-origin writes', async () => {
    const { app, headers } = await setup();
    const res = await app.inject({ method: 'POST', url: '/recipes/import', headers: { ...headers, origin: 'https://evil.example' }, payload: { text: CHILI } });
    expect(res.statusCode).toBe(403);
  });

  it('refuses a callback whose state belongs to someone else', async () => {
    const a = await setup();
    const start = await a.app.inject({ method: 'GET', url: '/auth/kroger/start', headers: a.headers });
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    // different browser, same app
    const otherCookie = await mintCookie(a.app);
    const cb = await a.app.inject({ method: 'GET', url: `/auth/kroger/callback?code=x&state=${state}`, headers: { cookie: `haul_sid=${otherCookie}` } });
    expect(cb.statusCode).toBe(400);
  });

  it('blocks open redirects on returnTo', async () => {
    const { app, store, headers } = await setup();
    await app.inject({ method: 'GET', url: '/auth/kroger/start?returnTo=//evil.example', headers });
    const [s] = [...store.states.values()];
    expect(s!.returnTo).toBe('/');
  });

  it('round-trips the token box', () => {
    const box = new TokenBox(env.TOKEN_ENCRYPTION_KEY);
    const sealed = box.seal('secret', 'u:kroger');
    expect(box.open(sealed, 'u:kroger')).toBe('secret');
    expect(() => box.open(sealed, 'other:kroger')).toThrow();
  });
});

describe('abuse limits', () => {
  const ingredient = (name: string) => ({
    raw: `1 cup ${name}`, name, quantity: 1, quantityMax: null, unit: 'cup', notes: null, optional: false, unmeasured: false, section: null,
  });
  const recipe = (names: string[]) => ({ title: null, servings: null, sourceUrl: null, source: 'text', ingredients: names.map(ingredient) });

  async function build(overrides: Record<string, string> = {}, catalog?: CatalogAdapter) {
    const e = loadEnv({
      NODE_ENV: 'test',
      TOKEN_ENCRYPTION_KEY: env.TOKEN_ENCRYPTION_KEY,
      SESSION_SECRET: env.SESSION_SECRET,
      WEB_ORIGIN: 'http://localhost:3000',
      ...overrides,
    });
    const app = await buildApp({ env: e, store: new MemoryStore(), kroger: fakeKroger, catalog: catalog ?? new FixtureCatalog(SAMPLE_CATALOG), instacart: null, urlGuard: async () => {} });
    return { app, headers: { cookie: `haul_sid=${await mintCookie(app)}`, origin: 'http://localhost:3000' } };
  }

  it('caps retailer searches for a very long ingredient name', async () => {
    const terms: string[] = [];
    const counting: CatalogAdapter = { id: 'kroger', search: async (t) => (terms.push(t), []) };
    const { app, headers } = await build({}, counting);
    const longName = Array.from({ length: 500 }, (_, i) => `zq${i}`).join(' ');
    const res = await app.inject({ method: 'POST', url: '/baskets', headers, payload: { recipes: [{ recipe: recipe([longName]) }], retailer: 'kroger', locationId: '01400943' } });
    expect(res.statusCode).toBe(200);
    expect(terms.length).toBeLessThanOrEqual(4);
    expect(Math.max(...terms.map((t) => t.split(' ').length))).toBeLessThanOrEqual(8);
  });

  it('refuses a recipe with more than 100 ingredients', async () => {
    const { app, headers } = await build();
    const names = Array.from({ length: 101 }, (_, i) => `item${i}`);
    const res = await app.inject({ method: 'POST', url: '/baskets', headers, payload: { recipes: [{ recipe: recipe(names) }], retailer: 'kroger', locationId: '01400943' } });
    expect(res.statusCode).toBe(400);
  });

  it('stops searching once the daily Kroger budget is spent', async () => {
    let calls = 0;
    const counting: CatalogAdapter = { id: 'kroger', search: async () => (calls++, []) };
    const { app, headers } = await build({ KROGER_DAILY_SEARCHES: '3' }, counting);
    const res = await app.inject({ method: 'POST', url: '/baskets', headers, payload: { recipes: [{ recipe: recipe(['apple', 'pear', 'plum', 'kiwi']) }], retailer: 'kroger', locationId: '01400943' } });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toMatch(/limit for today/);
    expect(calls).toBe(3);
  });

  it('caps basket builds per client per day', async () => {
    const { app, headers } = await build({ CLIENT_DAILY_BASKETS: '1' });
    const payload = { recipes: [{ recipe: recipe(['ground beef']) }], retailer: 'kroger', locationId: '01400943' };
    expect((await app.inject({ method: 'POST', url: '/baskets', headers, payload })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/baskets', headers, payload })).statusCode).toBe(429);
  });

  it('takes the client IP from trusted hops, not from a forged X-Forwarded-For', async () => {
    const { app, headers } = await build({ NODE_ENV: 'production', CLIENT_DAILY_BASKETS: '1' });
    const payload = { recipes: [{ recipe: recipe(['ground beef']) }], retailer: 'kroger', locationId: '01400943' };
    // Railway's proxy (private address) appends the real client after whatever the client sent.
    const send = (forged: string, real: string) =>
      app.inject({ method: 'POST', url: '/baskets', remoteAddress: '100.64.0.2', headers: { ...headers, 'x-forwarded-for': `${forged}, ${real}` }, payload });
    expect((await send('1.1.1.1', '203.0.113.9')).statusCode).toBe(200);
    // A new forged address doesn't make a new client.
    expect((await send('2.2.2.2', '203.0.113.9')).statusCode).toBe(429);
    // A different real client still gets through.
    expect((await send('3.3.3.3', '198.51.100.4')).statusCode).toBe(200);
  });
});
