'use client';

import type { BasketLine } from '@haul/core';
import type { Comparison } from '../lib/api';
import { money, plural, priceOf, titleCase } from '../lib/format';
import type { Cart } from '../lib/useCart';
import type { Compare as CompareState } from '../lib/useCompare';

type Chain = Comparison['comparison']['stores'][number]['retailer'];

const CHAIN_NAME: Record<Chain, string> = { kroger: 'Kroger', walmart: 'Walmart' };

const lineCost = (line: BasketLine | undefined): number | null => {
  const price = priceOf(line?.pick ?? null);
  return price === null || !line ? null : price * line.packs;
};

function Cell({
  line,
  cost,
  lower,
}: {
  line: BasketLine | undefined;
  cost: number | null;
  lower: boolean;
}) {
  if (!line?.pick || cost === null) return <td className="cmp-cell missing">Not Found</td>;
  return (
    <td className={lower ? 'cmp-cell lower' : 'cmp-cell'}>
      <span className="cmp-product" title={line.pick.description}>
        {line.packs > 1 && <span className="num">{line.packs} × </span>}
        {line.pick.description}
      </span>
      <span className="num cmp-price">
        {money(cost)}
        {lower && <span className="sr-only"> (lower)</span>}
      </span>
    </td>
  );
}

function StoreTotals({
  result,
  storeName,
}: {
  result: Comparison;
  storeName: Record<Chain, string | undefined>;
}) {
  const { stores, cheaper, savingsCents } = result.comparison;
  return (
    <div className="cmp-totals">
      {stores.map((s) => (
        <section
          key={s.retailer}
          className={s.retailer === cheaper ? 'cmp-total cheaper' : 'cmp-total'}
          aria-label={`${CHAIN_NAME[s.retailer]} total`}
        >
          <header>
            <h3>{CHAIN_NAME[s.retailer]}</h3>
            {s.retailer === cheaper && (
              <span className="badge high">Saves {money(savingsCents)}</span>
            )}
          </header>
          <small className="muted">{storeName[s.retailer] ?? `Store ${s.locationId}`}</small>
          <b className="num">{money(s.totalCents)}</b>
          {s.missing.length > 0 && (
            <small className="muted">{plural(s.missing.length, 'item')} not found</small>
          )}
        </section>
      ))}
    </div>
  );
}

function ItemTable({ result }: { result: Comparison }) {
  const counted = new Set(result.comparison.compared);
  const kroger = new Map(result.lines.kroger.map((l) => [l.need.key, l]));
  const walmart = new Map(result.lines.walmart.map((l) => [l.need.key, l]));
  return (
    <table className="cmp-table">
      <thead>
        <tr>
          <th scope="col">Item</th>
          <th scope="col">Kroger</th>
          <th scope="col">Walmart</th>
        </tr>
      </thead>
      <tbody>
        {result.lines.kroger.map(({ need }) => {
          const k = kroger.get(need.key);
          const w = walmart.get(need.key);
          const kCost = lineCost(k);
          const wCost = lineCost(w);
          const both = kCost !== null && wCost !== null;
          const inTotals = counted.has(need.key);
          return (
            <tr
              key={need.key}
              className={inTotals ? undefined : 'off'}
              title={inTotals ? undefined : 'Not in totals'}
            >
              <th scope="row">{titleCase(need.name)}</th>
              <Cell line={k} cost={kCost} lower={both && kCost < wCost} />
              <Cell line={w} cost={wCost} lower={both && wCost < kCost} />
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function Compare({
  cart,
  compare,
  result,
}: {
  cart: Cart;
  compare: CompareState;
  result: Comparison;
}) {
  const { compared, cheaper } = result.comparison;
  const storeName: Record<Chain, string | undefined> = {
    kroger: cart.store?.name,
    walmart: compare.walmartStore?.name,
  };
  const krogerPrimary = cheaper !== 'walmart';

  const shopKroger = () => {
    compare.setActive(false);
    cart.setRetailer('kroger');
    void cart.build('kroger');
  };

  return (
    <div className="main">
      <header className="main-head">
        <div>
          <h2>Compare</h2>
          <p className="sub num">
            {compared.length} of {plural(result.lines.kroger.length, 'item')} at both stores
          </p>
        </div>
        <div className="inline">
          <button
            type="button"
            className={krogerPrimary ? 'btn' : 'btn quiet'}
            onClick={shopKroger}
          >
            Shop Kroger
          </button>
          {result.walmartCartUrl && (
            <a
              className={krogerPrimary ? 'btn quiet' : 'btn'}
              href={result.walmartCartUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open Walmart Cart
            </a>
          )}
        </div>
      </header>
      <StoreTotals result={result} storeName={storeName} />
      <ItemTable result={result} />
    </div>
  );
}
