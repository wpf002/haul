'use client';

import { useEffect, useState } from 'react';
import { z } from 'zod';
import { api, type Comparison, Store } from './api';
import { readStored, writeStored } from './storage';
import { recipeInputs, type Cart } from './useCart';

const WALMART_STORE_KEY = 'haul.v1.walmartStore';
const COMPARE_MODE_KEY = 'haul.v1.compareMode';

/** Kroger vs Walmart pricing for the recipes in the cart. Read-only: nothing goes in a cart. */
export function useCompare(cart: Cart) {
  const [active, setActiveState] = useState(false);
  const [walmartStore, setWalmartStoreState] = useState<Store | null>(null);
  const [result, setResult] = useState<Comparison | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setWalmartStoreState(readStored('local', WALMART_STORE_KEY, Store));
    setActiveState(readStored('local', COMPARE_MODE_KEY, z.boolean()) ?? false);
  }, []);

  // Different recipes, pantry picks or stores make the last comparison stale.
  useEffect(() => setResult(null), [cart.recipes, cart.have, cart.locationId, walmartStore]);

  const setActive = (on: boolean) => {
    setActiveState(on);
    writeStored('local', COMPARE_MODE_KEY, on);
  };

  const setWalmartStore = (s: Store) => {
    setWalmartStoreState(s);
    writeStored('local', WALMART_STORE_KEY, s);
  };

  const run = async () => {
    if (!cart.locationId || !walmartStore) return;
    setBusy(true);
    setError(null);
    try {
      setResult(
        await api.compare({
          recipes: recipeInputs(cart.recipes),
          have: [...cart.have],
          krogerLocationId: cart.locationId,
          walmartStoreId: walmartStore.locationId,
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Comparison failed');
    } finally {
      setBusy(false);
    }
  };

  const ready = cart.recipes.length > 0 && cart.locationId !== null && walmartStore !== null;
  return { active, setActive, walmartStore, setWalmartStore, result, busy, error, ready, run };
}

export type Compare = ReturnType<typeof useCompare>;
