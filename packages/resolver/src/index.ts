import type { BasketLine, PantryProfile, ShoppingNeed } from '@haul/core';
import type { CatalogAdapter } from '@haul/retailers';
import type { Reranker } from './rerank';
import { rankCandidates, type Scored, toBasketLine, unresolvedLine } from './score';

export * from './needs';
export * from './score';
export * from './rerank';
export * from './aisle';
export * from './compare';

export interface ResolveOptions {
  locationId: string;
  pantry: PantryProfile;
  reranker?: Reranker | null;
  concurrency?: number;
  candidatesPerNeed?: number;
}

/** Search term tweaks so the catalog sees what a shopper would type. */
export function searchTerm(need: ShoppingNeed): string {
  return need.name
    .replace(/\b(boneless|skinless|fresh|large|small|medium|organic)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || need.name;
}

/** Longest term we search for. Retailers reject or ignore longer queries (Kroger caps at 8 words). */
export const MAX_TERM_WORDS = 8;
/** Searches per need, at most. Each one counts against the retailer's daily API quota. */
export const MAX_SEARCHES_PER_NEED = 4;

/**
 * The term, then the term with leading words dropped: "dried brown lentils", "brown lentils", "lentils".
 * Keeps the last MAX_TERM_WORDS words (the noun sits at the end) and at most MAX_SEARCHES_PER_NEED
 * terms (the full one and the shortest endings), so one ingredient name can't turn into hundreds of retailer calls.
 */
export function fallbackTerms(term: string): string[] {
  const words = term.split(' ').filter(Boolean).slice(-MAX_TERM_WORDS);
  const all = words.map((_, i) => words.slice(i).join(' '));
  // Long names keep the full term and the shortest endings, where the noun is.
  return all.length > MAX_SEARCHES_PER_NEED ? [all[0]!, ...all.slice(-(MAX_SEARCHES_PER_NEED - 1))] : all;
}

export const OUT_OF_STOCK_REASON = 'out of stock at this store';

/**
 * Catalog search that retries with a shorter term only when the full one finds nothing.
 * A term that finds the item out of stock stops the search: "tahini sauce" out of stock
 * must not fall through to "sauce". Out-of-stock products are dropped from the result.
 */
async function searchWithFallback(need: ShoppingNeed, catalog: CatalogAdapter, opts: ResolveOptions) {
  const query = { locationId: opts.locationId, limit: opts.candidatesPerNeed ?? 12 };
  for (const term of fallbackTerms(searchTerm(need))) {
    const products = await catalog.search(term, query);
    if (!products.length) continue;
    const available = products.filter((p) => p.stock !== 'out');
    return { products: available, allOut: !available.length };
  }
  return { products: [], allOut: false };
}

async function resolveOne(need: ShoppingNeed, catalog: CatalogAdapter, opts: ResolveOptions): Promise<BasketLine> {
  const { products, allOut } = await searchWithFallback(need, catalog, opts);
  if (allOut) return unresolvedLine(need, OUT_OF_STOCK_REASON);
  let ranked: Scored[] = rankCandidates(need, products, opts.pantry);
  let line = toBasketLine(need, ranked);

  if (opts.reranker && line.confidence !== 'high' && ranked.length > 1) {
    const rr = await opts.reranker.rerank(need, ranked).catch(() => null);
    if (rr) {
      const pos = new Map(rr.order.map((id, i) => [id, i]));
      // Model order first, then the rest in deterministic order. Scores stay deterministic.
      ranked = [...ranked].sort((a, b) => (pos.get(a.product.productId) ?? 99) - (pos.get(b.product.productId) ?? 99));
      line = { ...toBasketLine(need, ranked), confidence: line.confidence === 'ambiguous' ? 'check' : line.confidence };
      line.reason = `${line.reason}; ${rr.reason}`;
    }
  }
  return line;
}

/** Needs -> proposed basket. Never writes to a cart. */
export async function resolveBasket(needs: ShoppingNeed[], catalog: CatalogAdapter, opts: ResolveOptions): Promise<BasketLine[]> {
  const out: BasketLine[] = new Array(needs.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(opts.concurrency ?? 4, needs.length) }, async () => {
    while (next < needs.length) {
      const i = next++;
      out[i] = await resolveOne(needs[i]!, catalog, opts);
    }
  });
  await Promise.all(workers);
  return out;
}
