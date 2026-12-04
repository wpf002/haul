import type { BasketLine, RetailProduct } from '@haul/core';
import { describe, expect, it } from 'vitest';
import { compareBaskets } from './compare';

const product = (
  retailer: RetailProduct['retailer'],
  priceCents: number | null,
  promoPriceCents: number | null = null,
): RetailProduct => ({
  retailer,
  productId: `${retailer}-${priceCents}`,
  upc: null,
  description: 'x',
  brand: null,
  sizeText: null,
  priceCents,
  promoPriceCents,
  stock: 'in',
  categories: [],
  imageUrl: null,
});

const line = (key: string, pick: RetailProduct | null, packs = 1): BasketLine => ({
  need: { key, name: key, amount: null, dimension: 'unknown', sources: [], flags: [] },
  needText: null,
  aisle: 'Other',
  pick,
  packs,
  score: 1,
  confidence: 'high',
  reason: '',
  alternates: [],
  optionPacks: {},
});

describe('compareBaskets', () => {
  it('totals pack-adjusted promo-or-regular prices and names the cheaper store', () => {
    const result = compareBaskets([
      {
        retailer: 'kroger',
        locationId: '01400943',
        lines: [
          line('beef', product('kroger', 549), 2),
          line('tomatoes', product('kroger', 179, 150)),
        ],
      },
      {
        retailer: 'walmart',
        locationId: '2214',
        lines: [
          line('beef', product('walmart', 498), 2),
          line('tomatoes', product('walmart', 168)),
        ],
      },
    ]);
    expect(result.stores.map((s) => s.totalCents)).toEqual([549 * 2 + 150, 498 * 2 + 168]);
    expect(result.cheaper).toBe('walmart');
    expect(result.savingsCents).toBe(1248 - 1164);
    expect(result.compared).toEqual(['beef', 'tomatoes']);
  });

  it('leaves a line out of both totals when either store could not price it', () => {
    const result = compareBaskets([
      {
        retailer: 'kroger',
        locationId: 'k',
        lines: [
          line('beef', product('kroger', 500)),
          line('cumin', product('kroger', 249)),
          line('saffron', null),
        ],
      },
      {
        retailer: 'walmart',
        locationId: 'w',
        lines: [
          line('beef', product('walmart', 450)),
          line('cumin', null),
          line('saffron', product('walmart', null)),
        ],
      },
    ]);
    expect(result.compared).toEqual(['beef']);
    expect(result.stores).toEqual([
      { retailer: 'kroger', locationId: 'k', totalCents: 500, missing: ['saffron'] },
      { retailer: 'walmart', locationId: 'w', totalCents: 450, missing: ['cumin', 'saffron'] },
    ]);
    expect(result.cheaper).toBe('walmart');
  });

  it('names no winner on a tie or when nothing could be compared', () => {
    const tie = compareBaskets([
      { retailer: 'kroger', locationId: 'k', lines: [line('beef', product('kroger', 500))] },
      { retailer: 'walmart', locationId: 'w', lines: [line('beef', product('walmart', 500))] },
    ]);
    expect(tie).toMatchObject({ cheaper: null, savingsCents: 0 });

    const none = compareBaskets([
      { retailer: 'kroger', locationId: 'k', lines: [line('beef', null)] },
      { retailer: 'walmart', locationId: 'w', lines: [line('beef', product('walmart', 500))] },
    ]);
    expect(none).toMatchObject({ cheaper: null, savingsCents: 0, compared: [] });
    expect(none.stores.map((s) => s.totalCents)).toEqual([0, 0]);
  });
});
