import { RetailerError, type CatalogAdapter } from '@haul/retailers';
import { describe, expect, it } from 'vitest';
import { BudgetSpentError, budgeted, DailyBudget } from './budget';

describe('DailyBudget', () => {
  it('stops at the limit and resets the next UTC day', () => {
    let now = Date.parse('2026-12-11T10:00:00Z');
    const b = new DailyBudget(2, () => now);
    expect([b.take('a'), b.take('a'), b.take('a')]).toEqual([true, true, false]);
    expect(b.take('b')).toBe(true);
    now = Date.parse('2026-12-12T00:00:01Z');
    expect(b.take('a')).toBe(true);
  });
});

describe('budgeted catalog', () => {
  it('stops calling the retailer once the budget is spent', async () => {
    let calls = 0;
    const inner: CatalogAdapter = { id: 'kroger', search: async () => (calls++, []) };
    const cat = budgeted(inner, new DailyBudget(3));
    for (let i = 0; i < 3; i++) await cat.search('milk', { locationId: '1' });
    const err = await cat.search('milk', { locationId: '1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetSpentError);
    expect(err).toBeInstanceOf(RetailerError);
    expect(calls).toBe(3);
  });
});
