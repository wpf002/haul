import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RetailerError } from './types';
import { mapWalmartItem, WalmartCatalog, walmartCartUrl, walmartSigningInput } from './walmart';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const CONSUMER_ID = '00000000-0000-4000-8000-000000000000';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const searchFixture = {
  query: 'whole milk',
  items: [
    {
      itemId: 10450114,
      name: 'Great Value Whole Vitamin D Milk, Gallon',
      salePrice: 3.62,
      size: '128 fl oz',
      stock: 'Available',
    },
    {
      itemId: 10450118,
      name: 'Great Value Milk Whole Vitamin D, Half Gallon, 64 fl oz',
      salePrice: 2.12,
      size: '64 fl oz',
      stock: 'Available',
    },
    {
      itemId: 46942839,
      name: 'Crystal Creamery Whole Milk, Gallon',
      salePrice: 5.54,
      size: '128 fl oz',
      stock: 'Available',
    },
  ],
};
// Store 2214 carries two of the three, at its own prices.
const storeItemsFixture = {
  items: [
    {
      itemId: 10450118,
      name: 'Great Value Milk Whole Vitamin D, Half Gallon, 64 fl oz',
      salePrice: 1.72,
      upc: '078742352008',
      brandName: 'Great Value',
      size: '64 fl oz',
      stock: 'Limited Supply',
      categoryPath: 'Home Page/Food/Dairy & Eggs/Milk',
      mediumImage: 'https://i5.walmartimages.com/milk-half.jpg',
    },
    {
      itemId: 10450114,
      name: 'Great Value Whole Vitamin D Milk, Gallon',
      salePrice: 2.87,
      upc: '078742351865',
      size: '128 fl oz',
      stock: 'Available',
    },
  ],
};

function fakeWalmart(handler: (url: URL, init?: RequestInit) => Response) {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    calls.push({ url: u, init });
    return handler(u, init);
  }) as typeof fetch;
  return {
    calls,
    catalog: new WalmartCatalog({ consumerId: CONSUMER_ID, keyVersion: 1, privateKey, fetch: f }),
  };
}

describe('walmart signing', () => {
  it('signs consumer id, timestamp and key version with RSA-SHA256', async () => {
    const { calls, catalog } = fakeWalmart(() => json({ items: [] }));
    await catalog.search('whole milk', { locationId: '2214' });
    const headers = calls[0]!.init!.headers as Record<string, string>;
    expect(headers['WM_CONSUMER.ID']).toBe(CONSUMER_ID);
    expect(headers['WM_SEC.KEY_VERSION']).toBe('1');
    const timestamp = Number(headers['WM_CONSUMER.INTIMESTAMP']);
    expect(Math.abs(Date.now() - timestamp)).toBeLessThan(5_000);

    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${CONSUMER_ID}\n${timestamp}\n1\n`);
    expect(verifier.verify(publicKey, headers['WM_SEC.AUTH_SIGNATURE']!, 'base64')).toBe(true);
  });

  it('builds the signing input with a trailing newline', () => {
    expect(walmartSigningInput('abc', 1700000000000, 2)).toBe('abc\n1700000000000\n2\n');
  });

  it('refuses a malformed private key at construction', () => {
    expect(
      () => new WalmartCatalog({ consumerId: CONSUMER_ID, keyVersion: 1, privateKey: 'not a key' }),
    ).toThrow();
  });
});

describe('walmart catalog', () => {
  it('maps an item response', () => {
    expect(mapWalmartItem(storeItemsFixture.items[0]!)).toEqual({
      retailer: 'walmart',
      productId: '10450118',
      upc: '078742352008',
      description: 'Great Value Milk Whole Vitamin D, Half Gallon, 64 fl oz',
      brand: 'Great Value',
      sizeText: '64 fl oz',
      priceCents: 172,
      promoPriceCents: null,
      stock: 'low',
      categories: ['Food', 'Dairy & Eggs', 'Milk'],
      imageUrl: 'https://i5.walmartimages.com/milk-half.jpg',
    });
  });

  it.each([
    ['Available', 'in'],
    ['Limited Supply', 'low'],
    ['Last few items', 'low'],
    ['Not available', 'out'],
    ['Something new', null],
    [undefined, null],
  ])('maps stock %s to %s', (stock, expected) => {
    expect(mapWalmartItem({ itemId: 1, name: 'x', stock }).stock).toBe(expected);
  });

  it('searches, then re-prices at the store in search order and drops items it does not carry', async () => {
    const { calls, catalog } = fakeWalmart((u) =>
      json(u.pathname.endsWith('/search') ? searchFixture : storeItemsFixture),
    );
    const products = await catalog.search('whole milk', { locationId: '2214', limit: 3 });

    expect(calls.map((c) => c.url.pathname.split('/').pop())).toEqual(['search', 'items']);
    expect(calls[0]!.url.searchParams.get('query')).toBe('whole milk');
    expect(calls[0]!.url.searchParams.get('numItems')).toBe('3');
    expect(calls[1]!.url.searchParams.get('ids')).toBe('10450114,10450118,46942839');
    expect(calls[1]!.url.searchParams.get('storeId')).toBe('2214');
    expect(products.map((p) => [p.productId, p.priceCents, p.stock])).toEqual([
      ['10450114', 287, 'in'],
      ['10450118', 172, 'low'],
    ]);
  });

  it('caps the search at the 20 ids one lookup accepts', async () => {
    const { calls, catalog } = fakeWalmart(() => json({ items: [] }));
    await catalog.search('whole milk', { locationId: '2214', limit: 50 });
    expect(calls[0]!.url.searchParams.get('numItems')).toBe('20');
  });

  it('skips the network for terms under three characters', async () => {
    const { calls, catalog } = fakeWalmart(() => json({ items: [] }));
    expect(await catalog.search(' a ', { locationId: '2214' })).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('sends a timeout signal and reports a timeout as a retailer error', async () => {
    const { calls, catalog } = fakeWalmart(() => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    });
    const err = await catalog.search('whole milk', { locationId: '2214' }).catch((e: unknown) => e);
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
    expect(err).toBeInstanceOf(RetailerError);
    expect((err as RetailerError).status).toBe(504);
  });

  it('reports a non-2xx response as a retailer error', async () => {
    const { catalog } = fakeWalmart(() => json({ errors: [{ code: 401 }] }, 401));
    await expect(catalog.search('whole milk', { locationId: '2214' })).rejects.toMatchObject({
      retailer: 'walmart',
      status: 401,
    });
  });

  it('maps stores near a zip', async () => {
    const { calls, catalog } = fakeWalmart(() =>
      json([
        {
          no: 2967,
          name: 'Ft Wright Supercenter',
          streetAddress: '3450 Valley Plaza Pkwy',
          city: 'Ft Wright',
          stateProvCode: 'KY',
          zip: '41017',
        },
      ]),
    );
    expect(await catalog.stores('45202')).toEqual([
      {
        locationId: '2967',
        name: 'Ft Wright Supercenter',
        address: {
          addressLine1: '3450 Valley Plaza Pkwy',
          city: 'Ft Wright',
          state: 'KY',
          zipCode: '41017',
        },
      },
    ]);
    expect(calls[0]!.url.searchParams.get('zip')).toBe('45202');
    await expect(catalog.stores('4520')).rejects.toBeInstanceOf(RetailerError);
  });

  it('keeps the nearest five stores', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ no: i + 1, name: `Store ${i + 1}` }));
    const { catalog } = fakeWalmart(() => json(rows));
    expect((await catalog.stores('45202')).map((s) => s.locationId)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
    ]);
  });
});

describe('walmart cart link', () => {
  it('lists each item with its quantity', () => {
    expect(
      walmartCartUrl([
        { itemId: '10450114', quantity: 1 },
        { itemId: '10450118', quantity: 2 },
      ]),
    ).toBe('https://affil.walmart.com/cart/addToCart?items=10450114|1,10450118|2');
  });

  it('drops malformed lines and returns null when nothing is left', () => {
    expect(
      walmartCartUrl([
        { itemId: '12&x=1', quantity: 1 },
        { itemId: '5', quantity: 0 },
      ]),
    ).toBeNull();
  });
});
