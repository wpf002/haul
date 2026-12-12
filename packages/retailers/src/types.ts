import type { RetailProduct, ShoppingNeed } from '@haul/core';

export interface SearchOptions {
  locationId: string;
  limit?: number;
}

/** A retailer that exposes a product catalog. */
export interface CatalogAdapter {
  readonly id: RetailProduct['retailer'];
  search(term: string, opts: SearchOptions): Promise<RetailProduct[]>;
}

export interface CartLine {
  upc: string;
  quantity: number;
}

/** A retailer that can write to the shopper's own cart (Kroger). */
export interface CartAdapter {
  readonly id: RetailProduct['retailer'];
  addToCart(accessToken: string, lines: CartLine[], modality: 'PICKUP' | 'DELIVERY'): Promise<void>;
  checkoutUrl(): string;
}

/** A retailer we can only hand a list to (Instacart). The user picks the store and adds. */
export interface HandoffAdapter {
  readonly id: string;
  createList(input: { title: string; needs: ShoppingNeed[]; upcs?: Record<string, string[]> }): Promise<{ url: string }>;
}

export class RetailerError extends Error {
  constructor(
    readonly retailer: string,
    readonly status: number,
    message: string,
  ) {
    super(`${retailer}: ${message}`);
  }
}

/**
 * Read and validate a retailer's JSON response. A body that isn't JSON or doesn't match the
 * schema is the retailer's fault (an API change), so it becomes a RetailerError (502), never a
 * validation error that the API would report as the caller's bad request.
 */
export async function readRetailerJson<T>(
  retailer: string,
  res: Response,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
  what: string,
): Promise<T> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new RetailerError(retailer, 502, `${what} returned a non-JSON body`);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new RetailerError(retailer, 502, `${what} returned an unexpected response`);
  return parsed.data;
}
