# halfcashhalfstock

Live monitor for eBay auctions from [Ryan Cohen](https://www.ebay.com/usr/ryan_5050),
[boilerpaulie](https://www.ebay.com/usr/boilerpaulie), and [GameStop](https://www.ebay.com/usr/gamestop),
expressed as the **half cash + half stock** equivalent at the live market
price — a nod to GameStop's proposed cash-and-stock bid for eBay.

For each active listing, the dashboard shows:

- The current bid `B`
- **Cash half**: `B / 2`
- **Stock half**: `(B / 2) / spotPrice` shares of the selected ticker

Plus portfolio-wide totals. Users can flip between EBAY and GME with a button,
or type any ticker (including class shares like `BRK.A` and Finnhub crypto pairs
like `BINANCE:BTCUSDT`).

## Stack

- Node.js 20+ / TypeScript / Express
- eBay [Browse API](https://developer.ebay.com/api-docs/buy/browse/overview.html)
  (OAuth client_credentials) for active listings; eBay Trading API
  (optional) for per-bid timestamps, parsed with `fast-xml-parser`
- Stock quotes from Finnhub (sole live-quote provider); Yahoo Finance is used only for historical daily candles
- Postgres (optional) for cross-instance request dedup, bid history, and
  OHLC candle storage
- Background `TickerQueue` service that polls EBAY, GME and recently viewed
  tickers, and validates new ones on demand
- Vanilla static frontend, no bundler, polls every 30 s
- PWA install support (`manifest.webmanifest`, SVG and PNG icons, `hchs` short name)

## Quickstart (local)

```bash
git clone https://github.com/pbranham/halfcashhalfstock.git
cd halfcashhalfstock
npm install
cp .env.example .env
# uncomment and fill in EBAY_APP_ID, EBAY_CERT_ID, FINNHUB_API_KEY (recommended)
npm run dev
# open http://localhost:3000
```

The server runs without Postgres — bid history and OHLC features just stay
disabled. To enable them, set `DATABASE_URL` to a Postgres connection string
and migrations run automatically on startup.

## Required keys

### eBay Browse API (free)

1. Sign up at <https://developer.ebay.com/> (free).
2. Once approved, open the Application Keys page and create a **Production**
   keyset. Copy the App ID and Cert ID into `.env`:
   - `EBAY_APP_ID` → App ID (Client ID)
   - `EBAY_CERT_ID` → Cert ID (Client Secret)
3. Default scope `https://api.ebay.com/oauth/api_scope` is included with every
   keyset; no extra approval needed for Browse search.

The default rate limit on the Browse API is generous (thousands of calls per
day); the in-process cache pulls every 30 s regardless of how many browsers
are open.

### eBay Trading API (optional, enables per-bid timestamps)

Set `EBAY_DEV_ID` (from the same Production keyset page) and an Auth'n'Auth
user token (`EBAY_USER_TOKEN`, or `EBAY_USER_TOKEN_FILE` pointing at a JSON
file). When present, the snapshot includes the timestamp of the most recent
bid on each auction and a `lastBid` summary across all auctions, ended
auctions get their final price/bid count reconciled automatically via
GetItem, and buyer feedback is captured hourly via GetFeedback.

Two eBay-imposed time limits worth knowing:

- **User tokens expire after ~18 months**, silently — the API keeps
  answering, just with `Ack=Failure` on every call. `/api/health` flags a
  suspect token after 5 consecutive failures (`tradingAuth: suspect`);
  mint a fresh token from the developer portal when it does.
- **Ended items leave eBay's ~90-day window**: GetItem and the public
  bid-history page both stop working for older items. Everything this app
  captures (finals, bid timelines, feedback) is persisted in Postgres
  before that window closes and survives it.

### Finnhub (recommended, free)

1. Sign up at <https://finnhub.io/register>.
2. Copy the API key into `.env` as `FINNHUB_API_KEY`.

Finnhub is the only live-quote provider (free tier: 60 calls/min, US stocks
plus crypto/forex via prefixed symbols). If `FINNHUB_API_KEY` is unset the
server still boots, but every quote fails and the dashboard shows the stale
banner; Yahoo's unofficial quote endpoint was removed (it now requires a
crumb token). Yahoo is still used for historical daily candles.

### Postgres (optional but recommended)

When `DATABASE_URL` is set, the server enables:

- **Cross-instance dedup** via `cache_entries` — multiple replicas
  share the same upstream API responses
- **Bid history persistence** in `listings` and `bids` — the dashboard's
  "most recent bid" is sourced from here
- **OHLC candle storage** in `ohlc_data` — 14d of 15-minute candles plus
  forward 1-minute candles for any ticker the dashboard touches

Migrations run at startup (see [Data persistence](#data-persistence)).
Any managed Postgres works: set `DATABASE_URL` to its connection string (add
`?sslmode=require` when the provider needs TLS).

## Configuration

| Variable                  | Required | Default       | Notes                                                              |
| ------------------------- | -------- | ------------- | ------------------------------------------------------------------ |
| `EBAY_APP_ID`             | yes\*    | —             | eBay OAuth `client_id`                                             |
| `EBAY_CERT_ID`            | yes\*    | —             | eBay OAuth `client_secret`                                         |
| `EBAY_DEV_ID`             | no       | —             | Required for Trading API (per-bid timestamps)                      |
| `EBAY_USER_TOKEN`         | no       | —             | Auth'n'Auth user token; alternative to file                        |
| `EBAY_USER_TOKEN_FILE`    | no       | `.cache/ebay-auth-token.json` | Token file (JSON or bare text); takes precedence over `EBAY_USER_TOKEN` |
| `EBAY_SELLER_IDS`         | no       | `boilerpaulie,ryan_5050,gamestop` | Comma-separated seller usernames to track. Legacy `EBAY_SELLER_ID` (single value) is accepted as a fallback. |
| `EBAY_SELLER_TICKERS`     | no       | `boilerpaulie:GME,ryan_5050:EBAY,gamestop:EBAY` | `seller:TICKER,...` pairing for "By seller" valuation; sellers absent from the map use `STOCK_SYMBOL` |
| `EBAY_RATE_LIMIT_DEFER_SELLERS` | no | `boilerpaulie,ryan_5050` | Sellers polled less often after an eBay rate-limit response. `none` defers nobody. |
| `EBAY_RATE_LIMIT_DEFER_MS` | no | `900000` (15 min) | How long deferred sellers are skipped after a rate-limit response. |
| `EBAY_MARKETPLACE_ID`     | no       | `EBAY_US`     | eBay marketplace                                                   |
| `FINNHUB_API_KEY`         | no       | —             | Live stock quotes (sole provider); without it quotes fail          |
| `STOCK_SYMBOL`            | no       | `EBAY`        | Default ticker for the stock half of the math                      |
| `DATABASE_URL`            | no       | —             | Postgres connection string; enables persistence + OHLC + queue     |
| `PORT`                    | no       | `3000`        |                                                                    |
| `LOG_LEVEL`               | no       | `info`        | `debug` \| `info` \| `warn` \| `error`                             |
| `NODE_ENV`                | no       | `development` | `development` \| `test` \| `production`                            |
| `ENABLE_DEBUG_ENDPOINTS`  | no       | `false`       | When `true`, exposes `/api/debug/ohlc-stats` (dev/staging only)    |
| `ADMIN_TOKEN`             | no       | —             | Gates `/admin` and `/api/admin/*` (>= 8 chars)                     |
| `APP_ENVIRONMENT`         | no       | —             | Tags `request_stats` rows (`prod` / `dev`). Only `prod` runs the background listing poll and feedback sweep (dev and prod share one DB). |
| `LOGO_DEV_TOKEN`          | no       | —             | logo.dev publishable API key. When set, the dashboard renders the ticker logo as the shares "unit"; otherwise falls back to spelled-out "shares". |

\* Without eBay credentials the server still boots and serves the static UI;
`/api/snapshot` returns a 503 with a clear log line until both keys are set.

## API endpoints

| Method | Path                       | Description                                                                  |
| ------ | -------------------------- | ---------------------------------------------------------------------------- |
| GET    | `/`                        | Static frontend (`public/index.html`)                                        |
| GET    | `/healthz`                 | Liveness probe; always 200 once the server is listening                      |
| GET    | `/api/snapshot`            | JSON snapshot. Query: `symbol` (1–20 chars, regex `^[A-Z][A-Z0-9.\-:]{0,19}$`); falls back to `STOCK_SYMBOL` if absent or invalid. Unknown symbols are validated through the TickerQueue (synchronous, up to ~4s). Answers 400 `invalid_ticker` for a symbol with no price, 503 `fetch_failed` / `timeout` when the price provider can't be reached. |
| GET    | `/api/health`              | Health JSON (`ok`/`degraded`/`error`; 503 on DB failure); see `docs/operations.md` |
| GET    | `/api/item`                | Per-item audit data (bids, feedback, gallery). Query: `id`. Requires Postgres. |
| GET    | `/api/ohlc-history`        | Retained daily OHLC for the performance chart. Query: `tickers`, `days`. |
| GET    | `/api/ticker-logo`         | Server-side logo.dev proxy (keeps `LOGO_DEV_TOKEN` off the client); cached 24h in memory and in the browser. Query: `symbol`. |
| GET/POST | `/api/admin/*`           | Admin stats + maintenance (`ADMIN_TOKEN`); all actions are `POST /api/admin/cleanup`. |
| GET    | `/api/history`             | Bid history for one item. Query: `itemId`. Requires Postgres.                 |
| GET    | `/api/ohlc`                | OHLC candles for a ticker. Query: `ticker`, `days` (1–30, default 7). Requires Postgres. |
| GET    | `/api/debug/ohlc-stats`    | Per-ticker per-interval candle counts + queue status. Requires `ENABLE_DEBUG_ENDPOINTS=true`. |

Admin actions not described elsewhere (`docs/ebay-data.md`, `docs/dashboard.md`), all sent as
`POST /api/admin/cleanup {action, ...}`: `count_removed_bids`, `restore_all_bids` (clear
`bids.removed_at`), `restore_listings` (clear `listings.ended_at`), `list_stuck_listings`,
`force_mark_ended` (`itemId`), `delete_environment` / `rename_environment` (`request_stats`
environment labels), `delete_before` (deletes `request_stats` / `session_stats` / `seen_ips`
rows older than a date, passed in `environment`).

Every `/api/*` route except `/api/health` counts against one shared limit of
60 requests/min/IP.

### Snapshot payload shape

```jsonc
{
  "stock": { "symbol": "EBAY", "price": 86.42, "currency": "USD", "asOf": "...", "source": "finnhub" },
  "stocks": [ /* every quote used; one per stock in "By seller" mode */ ],
  "valuationMode": "single", // or "mixed"
  "items": [ /* per-listing objects with bid, half-cash, half-stock fields */ ],
  "endedItems": [ /* ended auctions, with live and end-time splits */ ],
  "totals": { "listingsCount": 12, "pricedCount": 12, "bidsCount": 47, "bidUsd": 1234.56, "split": { "cashUsd": 617.28, "stockUsd": 617.28, "shares": 7.1432 } },
  "lastBid": { "itemId": "...", "bidTime": "...", "bidAmountUsd": 100 }, // present when Trading API is configured
  "endedTotals": { /* like totals, plus splitAtEnd and pricedAtEndCount */ },
  "generatedAt": "2026-05-09T...",
  "degraded": false, // true while serving stale cached data
  "tickerLogoUrl": null // set when LOGO_DEV_TOKEN is configured
}
```

## Live data flow (`TickerQueue`)

When Postgres is configured, `src/ticker-queue.ts` runs two coordinated loops
on top of the Finnhub price provider. Together they decouple
data ingestion from user activity and bound API quota use regardless of how
many users submit custom tickers.

```
                    ┌──────────────────────────────┐
                    │      TickerQueue (in-proc)   │
                    │                              │
   user submits     │  ┌────────────────────────┐  │
   custom ticker ─▶ │  │  active queue (Set)    │  │
                    │  │  drains every ~2.5s    │  │
                    │  │  → batched validate    │  │
                    │  └──────────┬─────────────┘  │
                    │             │                │
                    │             ▼                │
                    │  ┌────────────────────────┐  │
                    │  │  known tickers (Set)   │──┼──▶ live 1m writes
                    │  │  EBAY + GME always +   │  │    (deduped by quote.asOf)
                    │  │  recent customs (30m)  │  │
                    │  │  passive every ~30s    │  │
                    │  └────────────────────────┘  │
                    │                              │
                    │  ┌────────────────────────┐  │
                    │  │  negative cache (Map)  │  │
                    │  │  invalid tickers       │  │
                    │  │  1hr TTL               │  │
                    │  └────────────────────────┘  │
                    └──────────────┬───────────────┘
                                   │
                                   ▼
                             price provider
                                (Finnhub)
```

**Behaviors that matter:**

- `/api/snapshot?symbol=X` for unknown `X` blocks up to 4s waiting for the
  next active drain. Valid → 200 + snapshot. Invalid → 400. The 4s wait is
  what makes the UX feel "the system is checking" instead of laggy.
- Live writes are deduped on `quote.asOf` — when the upstream timestamp
  hasn't advanced (markets closed, weekend, holiday) no new 1m candle is
  written. Crypto pairs keep ticking 24/7.
- Always-active tickers (EBAY, GME) get a one-time 14d/15m backfill at
  startup, with a skip-if-fresh check to avoid re-fetching on every restart.
- Custom tickers do **not** get historical backfill — they accumulate 1m
  candles forward from first sighting. Keeps the DB bounded.
- Quote calls: one per polled ticker per passive round (EBAY, GME and any
  custom ticker viewed in the last 30 min), plus one per newly submitted
  ticker. Finnhub's free tier allows 60 calls/min.

## PWA install

The frontend ships a web app manifest, SVG and PNG icons (including
`public/apple-touch-icon.png` for iOS), and the iOS-specific meta tags needed
to install to a phone home screen.

- **Android Chrome**: ⋮ menu → Install app (or "Add to Home screen").
  Home-screen label: **hchs**.
- **iOS Safari**: Share → Add to Home Screen. Label: **hchs**.

## Scripts

| Command             | Description                                  |
| ------------------- | -------------------------------------------- |
| `npm run dev`       | Hot-reload dev server via `tsx`              |
| `npm run build`     | Compile TypeScript to `dist/`                |
| `npm start`         | Run the compiled server                      |
| `npm test`          | Vitest unit and integration tests            |
| `npm run lint`      | ESLint (flat config)                         |
| `npm run typecheck` | `tsc --noEmit` over `src/`                   |

Before committing, `bash scripts/ci-local.sh` runs the same install, lint,
typecheck, test and build steps as CI.

## Deploy

Where production runs: [`docs/operations.md`](docs/operations.md#deployments).

### Docker

```bash
docker build -t halfcashhalfstock .
docker run --rm -p 3000:3000 --env-file .env halfcashhalfstock
```

### Hosted (always-on container + Postgres)

The server runs its background loops (30s listing poll, hourly feedback sweep,
ticker queue, request-stats flush) inside the process, so it needs a host that
keeps one container running: not a sleeping/scale-to-zero tier and not a
request-driven function host. Build from the `Dockerfile`, expose port `3000`,
point the health check at `/healthz`, and give it a Postgres via `DATABASE_URL`.
Set the env vars from [Configuration](#configuration); mark exactly one
instance `APP_ENVIRONMENT=prod` (see that row). Moving to a different host or
database: [`docs/operations.md`](docs/operations.md#moving-to-a-new-host-or-database).

### Anywhere else

The Dockerfile is portable to any container host or your own VPS — all the same
`docker run` invocation.

## Architecture

```
                            Browser UI (vanilla JS, PWA)
                            polls /api/snapshot every 30s
                                       │
                                       ▼
                            ┌──────────────────────┐
                            │  Express + Helmet    │
                            │  /api/snapshot       │
                            │  /api/history        │
                            │  /api/ohlc           │
                            │  /api/debug/...      │
                            └──┬─────────┬─────────┘
                               │         │
                  ┌────────────┘         └────────────┐
                  │                                   │
                  ▼                                   ▼
         eBay Browse + Trading APIs           TickerQueue + price providers
         (OAuth, TTL/DB cached)                (Finnhub)
                  │                                   │
                  └─────────────┬─────────────────────┘
                                ▼
                       ┌──────────────────┐
                       │    Postgres      │
                       │ ──────────────── │
                       │  listings        │
                       │  bids            │
                       │  cache_entries   │
                       │  ohlc_data       │
                       │  feedback, ...   │
                       └──────────────────┘
```

Module map and cross-cutting patterns (caching, single-flight, stale
fallback): [`docs/architecture.md`](docs/architecture.md).

## Data persistence

Schema migrations live under `migrations/` and run at startup in lexical order.

| Table             | Purpose                                                               |
| ----------------- | --------------------------------------------------------------------- |
| `listings`        | Current state per item, upserted on every snapshot poll               |
| `bids`            | Individual bids (Trading API or pasted bid history), unique on `(item, time, bidder)` |
| `cache_entries`   | JSONB payloads keyed by cache_key with `expires_at` for cross-replica dedup |
| `ohlc_data`       | OHLC candles, PK includes `interval` ('15m', '1m', '1d'); 1d rows are never purged |
| `listing_snapshots` | Deduped per-listing price/bid history |
| `feedback`        | Buyer feedback captured hourly (unique on item/commenter/time) |
| `request_stats`, `session_stats`, `seen_ips` | Privacy-respecting request metrics |

**Retention policy** (enforced by `purgeOldOhlcData` on TickerQueue startup):

- 15m candles older than 14 days → deleted
- 1m candles older than 5 days → deleted
- A custom ticker leaves the passive poll 30 min after it was last viewed; once
  its 1m data is older than 5 days it is validated afresh on next use

## Security posture

- Secrets only live in env vars and never leave the server.
- Helmet sets a strict CSP (`default-src 'self'`; `manifest-src 'self'` for
  PWA install; `img-src` allows `*.ebayimg.com` for thumbnails; no inline
  scripts/styles).
- Ticker symbols and seller IDs are regex-validated before being interpolated
  into upstream filter syntax or URL paths.
- `/api/debug/ohlc-stats` is gated behind `ENABLE_DEBUG_ENDPOINTS=true` so
  production deploys don't accidentally expose internals.
- With `NODE_ENV=production`, errors return a generic 503 and details only
  appear in structured logs; otherwise the response includes the error message.
- Docker image runs as the unprivileged `node` user.

## Disclaimer

Not affiliated with Ryan Cohen, GameStop, eBay, Finnhub, or Yahoo. Auction
data is provided by the public eBay Browse API; stock data is provided by
Finnhub or Yahoo Finance. Numbers are for entertainment, not investment
advice.

## License

[MIT](LICENSE)
