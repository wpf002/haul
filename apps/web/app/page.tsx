'use client';

import { CartBar } from './components/CartBar';
import { Compare } from './components/Compare';
import { Composer } from './components/Composer';
import { Done } from './components/Done';
import { Ingredients } from './components/Ingredients';
import { Rail } from './components/Rail';
import { Review } from './components/Review';
import { SAMPLES } from './lib/samples';
import { useCart } from './lib/useCart';
import { useCompare } from './lib/useCompare';

export default function CartPage() {
  const cart = useCart();
  const compare = useCompare(cart);
  const comparing = compare.active && (cart.config?.walmart ?? false);

  if (!cart.hydrated) return <div className="workspace"><div className="skeleton" /><div className="skeleton" /></div>;

  if (cart.sent) return <Done sent={cart.sent} onStartOver={cart.startOver} />;

  if (cart.recipes.length === 0) {
    return (
      <section className="hero">
        <h1>
          Recipe in.
          <br />
          <em>Cart</em> out.
        </h1>
        <Composer onSubmit={cart.addRecipe} busy={cart.busy === 'read'} />
        {cart.error && <p className="error" role="alert">{cart.error}</p>}
        <div className="samples" aria-label="Sample recipes">
          {SAMPLES.map((s) => (
            <button key={s.label} type="button" disabled={cart.busy !== null} onClick={() => void cart.addRecipe(s.text)}>
              {s.label}
            </button>
          ))}
        </div>
      </section>
    );
  }

  return (
    <>
      <div className="workspace">
        <Rail cart={cart} compare={compare} />
        {cart.busy === 'build' || (comparing && compare.busy) ? (
          <div className="main" aria-busy="true">
            {[0, 1, 2, 3].map((i) => <div className="skeleton" key={i} />)}
          </div>
        ) : comparing ? (
          compare.result ? <Compare cart={cart} compare={compare} result={compare.result} /> : <Ingredients cart={cart} />
        ) : cart.review ? (
          <Review cart={cart} review={cart.review} />
        ) : (
          <Ingredients cart={cart} />
        )}
      </div>
      {!comparing && cart.review && <CartBar cart={cart} review={cart.review} />}
    </>
  );
}
