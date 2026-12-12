import { type CatalogAdapter, RetailerError } from '@haul/retailers';

/**
 * Counters that reset at midnight UTC. In memory: fine for one replica, and a restart only
 * hands back what's left of the day, it never raises the cap past one day's worth per process.
 */
export class DailyBudget {
  private day = '';
  private readonly used = new Map<string, number>();
  constructor(
    readonly limit: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Spend one unit for `key`. False once the day's limit is reached. */
  take(key = 'all'): boolean {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.used.clear();
    }
    const n = this.used.get(key) ?? 0;
    if (n >= this.limit) return false;
    this.used.set(key, n + 1);
    return true;
  }
}

/** Thrown when a retailer's daily search budget is spent. Maps to 503, never to a retailer call. */
export class BudgetSpentError extends RetailerError {
  constructor(retailer: string) {
    super(retailer, 429, 'daily search budget spent');
  }
}

/**
 * Wraps a catalog so every search spends from a shared daily budget. Kroger and Walmart cap
 * calls per app per day; without this, anonymous traffic could use up the quota (or get the
 * keys suspended) and take the app down for everyone.
 */
export function budgeted(catalog: CatalogAdapter, budget: DailyBudget): CatalogAdapter {
  return {
    id: catalog.id,
    search: async (term, opts) => {
      if (!budget.take()) throw new BudgetSpentError(catalog.id);
      return catalog.search(term, opts);
    },
  };
}
