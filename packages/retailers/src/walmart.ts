import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import type { RetailProduct, StockLevel } from '@haul/core';
import { z } from 'zod';
import { type CatalogAdapter, readRetailerJson, RetailerError, type SearchOptions } from './types';

export interface WalmartConfig {
  consumerId: string;
  keyVersion: number;
  /** PKCS#8 or PKCS#1 PEM. */
  privateKey: string;
  apiBase?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export const WALMART_API_BASE =
  'https://developer.api.walmart.com/api-proxy/service/affil/product/v2';
export const WALMART_CART_URL = 'https://affil.walmart.com/cart/addToCart';
const DEFAULT_TIMEOUT_MS = 10_000;
/** /items takes at most 20 ids per call, so one search never needs a second lookup. */
const MAX_ITEMS_PER_LOOKUP = 20;
const DEFAULT_LIMIT = 12;
const MIN_TERM_LENGTH = 3;
/** Matches the Kroger store list length. */
const DEFAULT_STORE_LIMIT = 5;

const WalmartItem = z.object({
  itemId: z.number().int(),
  name: z.string(),
  salePrice: z.number().optional(),
  upc: z.string().optional(),
  brandName: z.string().optional(),
  size: z.string().optional(),
  stock: z.string().optional(),
  categoryPath: z.string().optional(),
  mediumImage: z.string().optional(),
  thumbnailImage: z.string().optional(),
});
export type WalmartItem = z.infer<typeof WalmartItem>;
const ItemsResponse = z.object({ items: z.array(WalmartItem).default([]) });

const WalmartStoreRow = z.object({
  no: z.number().int(),
  name: z.string(),
  streetAddress: z.string().optional(),
  city: z.string().optional(),
  stateProvCode: z.string().optional(),
  zip: z.string().optional(),
});
const StoresResponse = z.array(WalmartStoreRow);
export interface WalmartStore {
  locationId: string;
  name: string;
  address: { addressLine1?: string; city?: string; state?: string; zipCode?: string };
}

const WALMART_STOCK: Record<string, StockLevel> = {
  available: 'in',
  'limited supply': 'low',
  'last few items': 'low',
  'not available': 'out',
};

const toCents = (n: number | undefined) =>
  typeof n === 'number' && n > 0 ? Math.round(n * 100) : null;

export function mapWalmartItem(item: WalmartItem): RetailProduct {
  const stock = item.stock?.toLowerCase();
  return {
    retailer: 'walmart',
    productId: String(item.itemId),
    upc: item.upc ?? null,
    description: item.name,
    brand: item.brandName ?? null,
    sizeText: item.size ?? null,
    priceCents: toCents(item.salePrice),
    promoPriceCents: null,
    stock: stock ? (WALMART_STOCK[stock] ?? null) : null,
    categories: (item.categoryPath ?? '').split('/').filter((c) => c && c !== 'Home Page'),
    imageUrl: item.mediumImage ?? item.thumbnailImage ?? null,
  };
}

/**
 * Link that adds every line to the shopper's own Walmart cart when opened: items=id|qty,id|qty.
 * Built by hand because Walmart's tested form uses raw "|" and ",", not their percent-encoded forms.
 */
export function walmartCartUrl(lines: Array<{ itemId: string; quantity: number }>): string | null {
  const items = lines.filter(
    (l) => /^\d+$/.test(l.itemId) && Number.isInteger(l.quantity) && l.quantity > 0,
  );
  if (!items.length) return null;
  return `${WALMART_CART_URL}?items=${items.map((l) => `${l.itemId}|${l.quantity}`).join(',')}`;
}

/** The string Walmart I/O signs: consumer id, timestamp and key version, each followed by a newline. */
export function walmartSigningInput(
  consumerId: string,
  timestampMs: number,
  keyVersion: number,
): string {
  return `${consumerId}\n${timestampMs}\n${keyVersion}\n`;
}

export function walmartAuthHeaders(
  cfg: { consumerId: string; keyVersion: number },
  key: KeyObject,
  timestampMs: number,
): Record<string, string> {
  const signer = createSign('RSA-SHA256');
  signer.update(walmartSigningInput(cfg.consumerId, timestampMs, cfg.keyVersion));
  return {
    'WM_CONSUMER.ID': cfg.consumerId,
    'WM_CONSUMER.INTIMESTAMP': String(timestampMs),
    'WM_SEC.KEY_VERSION': String(cfg.keyVersion),
    'WM_SEC.AUTH_SIGNATURE': signer.sign(key, 'base64'),
  };
}

/**
 * Walmart Affiliates catalog. /search ignores the store, so results are re-priced through
 * /items with storeId, which returns that store's price and stock and drops items it doesn't carry.
 */
export class WalmartCatalog implements CatalogAdapter {
  readonly id = 'walmart' as const;
  private readonly base: string;
  private readonly key: KeyObject;
  private readonly timeoutMs: number;
  private readonly f: typeof fetch;

  constructor(private readonly cfg: WalmartConfig) {
    this.base = (cfg.apiBase ?? WALMART_API_BASE).replace(/\/$/, '');
    this.key = createPrivateKey(cfg.privateKey);
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.f = cfg.fetch ?? fetch;
  }

  private async get<T>(
    path: string,
    params: Record<string, string>,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  ): Promise<T> {
    const u = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const headers = {
      ...walmartAuthHeaders(this.cfg, this.key, Date.now()),
      accept: 'application/json',
    };
    let res: Response;
    try {
      res = await this.f(u, { headers, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      if (e instanceof Error && e.name === 'TimeoutError')
        throw new RetailerError('walmart', 504, `GET ${path} timed out`);
      throw e;
    }
    if (!res.ok) throw new RetailerError('walmart', res.status, `GET ${path} failed`);
    return readRetailerJson('walmart', res, schema, `GET ${path}`);
  }

  async search(term: string, opts: SearchOptions): Promise<RetailProduct[]> {
    const query = term.replace(/\s+/g, ' ').trim();
    if (query.length < MIN_TERM_LENGTH) return [];
    const limit = Math.min(opts.limit ?? DEFAULT_LIMIT, MAX_ITEMS_PER_LOOKUP);
    const found = await this.get('/search', { query, numItems: String(limit) }, ItemsResponse);
    const ids = found.items.map((i) => i.itemId);
    if (!ids.length) return [];
    return this.lookup(ids, opts.locationId);
  }

  /** Store price and stock for up to 20 items, in the order given. Items the store doesn't carry are left out. */
  async lookup(itemIds: number[], storeId: string): Promise<RetailProduct[]> {
    const ids = itemIds.slice(0, MAX_ITEMS_PER_LOOKUP);
    const res = await this.get('/items', { ids: ids.join(','), storeId }, ItemsResponse);
    const byId = new Map(res.items.map((i) => [i.itemId, i]));
    return ids.flatMap((id) => {
      const item = byId.get(id);
      return item ? [mapWalmartItem(item)] : [];
    });
  }

  /** Nearest first, as Walmart returns them. */
  async stores(zipCode: string, limit = DEFAULT_STORE_LIMIT): Promise<WalmartStore[]> {
    if (!/^\d{5}$/.test(zipCode)) throw new RetailerError('walmart', 400, 'zip must be 5 digits');
    const rows = await this.get('/stores', { zip: zipCode }, StoresResponse);
    return rows.slice(0, limit).map((s) => ({
      locationId: String(s.no),
      name: s.name,
      address: {
        addressLine1: s.streetAddress,
        city: s.city,
        state: s.stateProvCode,
        zipCode: s.zip,
      },
    }));
  }
}
