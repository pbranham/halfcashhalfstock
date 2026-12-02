# Operations reference

## Deployments

Production and dev URLs are recorded by the owner (not verifiable from the
repo — check the host's dashboard for which branch each service deploys). CI
(`.github/workflows`) runs lint, typecheck, test, build on pushes to `main` and
on PRs. Setup, env vars, and the Docker steps: `README.md`.

## Moving to a new host or database

1. Provision the new Postgres first. Take a fresh dump from the old one:
   `pg_dump --no-owner --no-privileges --format=custom -f hchs.dump "$OLD_URL"`
   (use a `pg_dump` at least as new as the source server).
2. Restore **as the application's own database user**, not a superuser:
   `pg_restore --no-owner --no-privileges -d "$NEW_URL" hchs.dump`. A superuser
   restore with `--no-owner` leaves the tables owned by that superuser; the app
   then logs `permission denied for table _migrations`, drops to no-database
   mode, and silently stops polling.
3. Compare per-table row counts old vs new (`SELECT count(*)` on `listings`,
   `bids`, `ohlc_data`, `feedback`, ...); they must match at the dump moment.
4. Start the new instance with the same env vars and `APP_ENVIRONMENT=prod`.
   Set the seller list explicitly (`EBAY_SELLER_IDS=boilerpaulie,ryan_5050`, the
   default) and do not carry over the legacy single `EBAY_SELLER_ID`: with only
   one seller configured the app stays healthy but never sees the other seller's
   auctions. Check `/api/health` (`db: ok`, `listingPoll: ok`), that the startup
   `listening` log line lists every seller in `sellerIds`, that
   `/api/snapshot` returns the same items as the old host, and that
   `listings.last_seen_at` advances every ~30s. `/api/health` alone does not
   prove the right sellers are polled.
5. Only then stop the old `prod` instance. Two `prod` instances sharing one
   budget double eBay calls (about 2,880/day each against ~5,000/day), so keep
   the overlap to minutes, and re-run steps 1-3 if the old one kept writing.

## Operational health

- **`GET /api/health`** (unauthenticated, no data exposure): `{status:
  ok|degraded|error, checks, asOf}`. Checks: `db` (live `SELECT 1`;
  failure → status `error` + HTTP 503), `liveData` (the DbBackedCache
  stale-fallback flag), `listingPoll` / `feedbackSweep` heartbeats
  (`not-running` is NORMAL outside prod; `stalled` = ran before then
  went silent past its cadence — 150s for the 30s poll, ~2h for the
  hourly sweep), and `tradingAuth` (below). Point uptime monitors here
  rather than `/healthz` (bare liveness).
- **Trading token expiry detection**: eBay user tokens die silently
  (~18 months) — the API answers `Ack=Failure` on every call.
  `reconcile-finals.ts` keeps a module-level consecutive-failure streak
  (any healthy response resets it); at 5 it warn-logs once and
  `/api/health` reports `tradingAuth: suspect`. Heartbeat getters live
  in their modules (`getListingPollHeartbeat`, `getFeedbackSweepHeartbeat`,
  `getTradingAuthFailureStreak`).
