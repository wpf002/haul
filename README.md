# Haul

Paste a recipe. Haul works out what you actually need to buy, finds it at your store, and fills your cart. You check out.

- **Kroger** (and its banners: Ralphs, King Soopers, Fry's, Harris Teeter, Fred Meyer, etc.): real products, real prices, written straight to your Kroger cart through Kroger's public Cart API.
- **Instacart**: a shopping list page through the Instacart Developer Platform. The shopper picks any participating store and adds to their own cart.
- **Amazon, Target, Shipt**: not supported. No approved cart API, and browser automation breaks their terms and puts accounts at risk.

Haul never checks out, never touches payment, and never adds anything the shopper didn't see and confirm.

## Try It (No Keys, No Database)

```bash
corepack enable && pnpm install
pnpm demo                         # api :4000 (in-memory), web :3000
```

Open http://localhost:3000. Demo mode uses a sample catalog and sample stores. Nothing reaches Kroger or Instacart, and the header shows a Demo flag. The API refuses `DEMO_MODE=true` when `NODE_ENV=production`.

## Screens

- **Cart**: add up to 5 recipes (link or pasted list), set servings, mark what you have, pick Kroger or Instacart and a store. The review groups lines by aisle and shows each line's match confidence, pack math (`Need 1 cup → Buying 1 × 32 oz`), a pack stepper and swaps. Lines that need a look start flagged, and an ambiguous pick stays unchecked until you choose. The cart bar shows the item count, total and price per serving, plus Pickup or Delivery.
- **Pantry**: staples to skip, ingredients you never buy, store-brand and organic preferences, the default store, and Kroger connect or disconnect.

Haul installs as an app (web manifest, icons). On Android the installed app shows up in the share sheet: share a recipe link or a copied ingredient list and it lands in the cart.

Recipes in progress and the chosen store are kept in the browser. A review waiting on Kroger sign-in survives the OAuth round trip.

## How It Works

```
recipe URL / pasted text
  └─ recipe-parser   JSON-LD → microdata → "Ingredients" heading in page text → LLM extract
                     (only with ANTHROPIC_API_KEY). Quantity, unit, name, notes, optional, sections.
      └─ resolver/needs   pantry staples, "I have this", optional garnish, scaling, merge across recipes
          └─ retailers    Kroger product search at the chosen store
              └─ resolver/score   deterministic ranking: name match, identity-shift penalty,
                                  pack math, stock, preferences, price as tie-breaker
                  └─ (optional) LLM rerank of the top 8, never does math, can't add products
                      └─ review screen → user confirms → PUT /cart/add → redirect to Kroger checkout
```

Three layers stay separate the whole way: what the recipe said, what to buy, and the exact product.

## Repo

```
apps/api            Fastify API: import, baskets, Kroger OAuth (PKCE), cart write, Instacart handoff, Kroger vs Walmart compare
apps/web            Next.js review UI
packages/core       shared zod schemas and types
packages/units      unit table, fractions, retail size parsing, pack planning (pure, tested)
packages/recipe-parser   page + text parsing, SSRF-guarded fetch
packages/retailers  Kroger client, Walmart catalog, Instacart client, fixture + recording catalogs
packages/resolver   needs builder, scorer, reranker, basket resolution, store comparison
packages/db         Prisma schema (Postgres)
eval/               labeled recipes + the accuracy harness
scripts/bootstrap.sh     infra bootstrap
```

## Setup

```bash
corepack enable
./scripts/bootstrap.sh .          # folders, configs, .env, pnpm install (safe to re-run)
docker compose up -d db           # local Postgres
# fill .env: TOKEN_ENCRYPTION_KEY, SESSION_SECRET, KROGER_*, INSTACART_API_KEY
pnpm db:generate && pnpm db:migrate
pnpm dev                          # api :4000, web :3000
```

`ANTHROPIC_API_KEY` is optional. It turns on the LLM recipe extractor for pages with no structured data and the rerank of close calls.

Kroger app: register at developer.kroger.com, enable Product and Cart, set the redirect URI to `KROGER_REDIRECT_URI`.
Instacart: create a development key in the Instacart Developer Platform dashboard.
Walmart (optional, turns on `POST /compare` and `GET /walmart/stores`): a Walmart I/O Affiliates consumer ID with an uploaded RSA public key. Set `WALMART_CONSUMER_ID`, `WALMART_KEY_VERSION` and `WALMART_PRIVATE_KEY` (the private key's PEM contents; `\n` escapes work). Keep the key files in `.keys/`, which is gitignored.

## Checks

```bash
pnpm typecheck
pnpm test
pnpm eval                 # offline, sample catalog, 5 labeled recipes
pnpm eval -- --live       # real Kroger search, responses cached in eval/runs/ (gitignored)
pnpm eval -- --live --rerank
```

The eval is the gate. Target is 85% of lines acceptable without edits on 50 real recipes at a real store. Add a recipe to `eval/recipes/`, label it in `eval/labels/` (copy `_template.json`).

## Rules This Code Enforces

- Cart writes only accept UPCs that were on that user's review screen for that line.
- Draft baskets (which hold retailer product data) are deleted right after the cart write, and swept after 24h.
- No purchase or cart history is stored. Only user-entered pantry preferences and a count-only consent log.
- OAuth tokens are AES-256-GCM encrypted with the user id as associated data. PKCE on the Kroger flow; state is single-use and bound to the session.
- Recipe fetches block private, loopback, link-local and CGNAT addresses, re-check every redirect, and cap size and time.
- Allergen, infant and alcohol lines are always marked for review.

## Deploy (Railway)

Two services from this repo plus a Postgres plugin.

Build and start commands are set as `RAILPACK_BUILD_CMD` / `RAILPACK_START_CMD` service variables. Deploy with `railway up --service api` and `railway up --service web`.

- **api**: build `pnpm turbo run build --filter=@haul/api`, start `pnpm --filter @haul/db exec prisma migrate deploy && node apps/api/dist/server.js`
- **web**: build `pnpm turbo run build --filter=@haul/web`, start `pnpm --filter @haul/web start`

The browser only talks to web. Web proxies `/api/*` to `API_ORIGIN` (the api's public URL), because `*.up.railway.app` subdomains count as separate sites and would drop the session cookie. So on web set `NEXT_PUBLIC_API_URL=/api` and `API_ORIGIN`. On api, point `WEB_ORIGIN` at web, and `API_PUBLIC_URL` and `KROGER_REDIRECT_URI` at `<web>/api/...`. Register that redirect URI in the Kroger developer portal. `NODE_ENV=production` turns on secure cookies.

Point web's `API_ORIGIN` at the api's private address `http://${{api.RAILWAY_PRIVATE_DOMAIN}}:8080`, not its public URL. 8080 is the port Railway gives the api; match it if you set `PORT`. The api takes the client IP for rate limits from `X-Forwarded-For`, trusting only private and Railway-internal hops (`TRUST_PROXY`, default `loopback,uniquelocal,100.64.0.0/10`). Through the public URL every request would look like it came from web.

Daily caps on retailer calls, all in memory and reset at midnight UTC: `KROGER_DAILY_SEARCHES` (8000), `WALMART_DAILY_SEARCHES` (2000; each is two API calls), `STORE_LOOKUPS_DAILY` (1500 per retailer) and `CLIENT_DAILY_BASKETS` (100 per client IP). LLM calls are capped the same way once `ANTHROPIC_API_KEY` is set: `LLM_DAILY_RERANKS` (3000), `LLM_DAILY_PAGE_READS` (300) and `CLIENT_DAILY_PAGE_READS` (20 per client IP).

## Status (v1.0)

| Piece | State |
|---|---|
| Parser, units, needs, scorer | Built, tested |
| Recipe import fallback (page text, LLM) | Built. LLM step needs `ANTHROPIC_API_KEY` |
| Kroger OAuth, search, cart | Built, tested against mocked responses. Needs a live run with your developer app |
| Instacart handoff | Built, tested against mocked responses. Needs a dev key |
| Walmart catalog and Kroger vs Walmart compare | API built, live-tested with signed calls. Prices come from `/items` with `storeId`; `/search` ignores the store. Cart link `affil.walmart.com/cart/addToCart?items=id\|qty,...` adds every item. Web: Shop At > Compare |
| Cart and review UI | Built: multi-recipe, aisles, swaps, pack math, totals, light and dark, mobile |
| Pantry UI | Built |
| Demo mode | Built. `pnpm demo` |
| Installable app, Android share target | Built. iOS share sheet needs a native share extension |
| Eval set | 5 labeled recipes, 47/47 lines offline. Target is 50 recipes on a live store |
