import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { SAMPLE_CATALOG } from '@haul/resolver/fixtures';
import { FixtureCatalog, KrogerClient, WalmartCatalog } from '@haul/retailers';
import { afterEach, describe, expect, it } from 'vitest';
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

async function setup(opts: { walmart?: WalmartCatalog } = {}) {
  const store = new MemoryStore();
  const app = await buildApp({ env, store, kroger: fakeKroger, catalog: new FixtureCatalog(SAMPLE_CATALOG), instacart: null, walmart: opts.walmart, urlGuard: async () => {} });
  // first request mints the session cookie
  const res = await app.inject({ method: 'GET', url: '/pantry' });
  const cookie = res.cookies.find((c) => c.name === 'haul_sid')!;
  const headers = { cookie: `haul_sid=${cookie.value}`, origin: env.WEB_ORIGIN };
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
    const other = await a.app.inject({ method: 'GET', url: '/pantry' });
    const otherCookie = other.cookies.find((c) => c.name === 'haul_sid')!;
    const cb = await a.app.inject({ method: 'GET', url: `/auth/kroger/callback?code=x&state=${state}`, headers: { cookie: `haul_sid=${otherCookie.value}` } });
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
