import type { BasketLine, RetailProduct } from '@haul/core';
import { lineCostCents } from './score';

type Retailer = RetailProduct['retailer'];

export interface StoreBasket {
  retailer: Retailer;
  locationId: string;
  lines: BasketLine[];
}

export interface StoreTotal {
  retailer: Retailer;
  locationId: string;
  /** Sum over the lines every store could price, so the totals cover the same items. */
  totalCents: number;
  /** Need keys this store had no priced pick for. */
  missing: string[];
}

export interface BasketComparison {
  stores: StoreTotal[];
  /** Need keys priced at every store and counted in each total. */
  compared: string[];
  /** Null when nothing could be compared or the totals tie. */
  cheaper: Retailer | null;
  savingsCents: number;
}

function lineCost(line: BasketLine): number | null {
  return line.pick ? lineCostCents(line.pick, line.packs) : null;
}

/** Prices the same needs at each store and totals only the lines all of them could price. */
export function compareBaskets(baskets: StoreBasket[]): BasketComparison {
  const costs = baskets.map((b) => new Map(b.lines.map((l) => [l.need.key, lineCost(l)])));
  const keys = baskets[0]?.lines.map((l) => l.need.key) ?? [];
  const compared = keys.filter((key) => costs.every((c) => typeof c.get(key) === 'number'));

  const stores = baskets.map((b, i) => ({
    retailer: b.retailer,
    locationId: b.locationId,
    totalCents: compared.reduce((sum, key) => sum + (costs[i]!.get(key) ?? 0), 0),
    missing: b.lines
      .filter((l) => typeof costs[i]!.get(l.need.key) !== 'number')
      .map((l) => l.need.key),
  }));

  const ranked = [...stores].sort((a, b) => a.totalCents - b.totalCents);
  const [low, next] = ranked;
  const decided =
    compared.length > 0 &&
    low !== undefined &&
    next !== undefined &&
    low.totalCents < next.totalCents;
  return {
    stores,
    compared,
    cheaper: decided ? low.retailer : null,
    savingsCents: decided ? next.totalCents - low.totalCents : 0,
  };
}
