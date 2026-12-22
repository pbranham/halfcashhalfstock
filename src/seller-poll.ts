import { isEbayRateLimitError } from './ebay/client.js';
import type { Listing } from './ebay/seller.js';
import { MINUTE_MS } from './time.js';

export interface AdaptiveSellerFetchOptions {
  sellerIds: readonly string[];
  // Fetch one seller's active listings. Expected to be cached upstream (the
  // server wraps the per-seller Browse call in the listing cache), so this
  // helper only decides *whether* to call it, not how to cache the result.
  fetchOne: (sellerId: string) => Promise<Listing[]>;
  // How long a seller that returned zero active listings is left "asleep" —
  // skipped on every poll, contributing no listings — before we check again.
  // Default 30 min. Sellers with at least one listing are always polled at
  // the normal (fast) cadence.
  idleTtlMs?: number;
  now?: () => number;
  // Sellers that should be polled less often after eBay returns a rate-limit
  // response (429, or 403/503 with rate-limit wording). Other sellers keep
  // the normal cadence, which is never shortened here. Default: nobody.
  deferOnRateLimit?: readonly string[];
  // How long a deferred seller is skipped after a rate-limit event. Default
  // 15 min. Must be >= the caller's poll interval; this helper never polls
  // a seller more often than the caller already does.
  rateLimitDeferTtlMs?: number;
  // Fallback window used when a rate-limited response has no Retry-After.
  // Also the skip window for the seller that actually received the 429.
  rateLimitTtlMs?: number;
}

// Build a fetchListings() that adapts per-seller polling frequency to whether
// the seller currently has any active listings. A seller with live auctions
// is polled every call (the caller's fast cadence); a seller that comes back
// empty (e.g. Ryan, whose auctions have all ended) is skipped for idleTtlMs
// so we don't spend an eBay Browse call every 30s confirming "still nothing".
// This keeps us well under eBay's free daily quota without delaying data for
// sellers who are actually active.
//
// When any fetch returns a rate-limit error, sellers listed in
// deferOnRateLimit are skipped for rateLimitDeferTtlMs (last good listings
// are reused so their auctions don't vanish). The seller that hit the limit
// is also skipped until Retry-After (or rateLimitTtlMs) elapses. Everyone
// else continues at the normal cadence. Poll frequency is never increased.
export function createAdaptiveSellerFetch(
  opts: AdaptiveSellerFetchOptions,
): () => Promise<Listing[]> {
  const idleTtlMs = opts.idleTtlMs ?? 30 * MINUTE_MS;
  const deferTtlMs = opts.rateLimitDeferTtlMs ?? 15 * MINUTE_MS;
  const rateLimitTtlMs = opts.rateLimitTtlMs ?? 60_000;
  const now = opts.now ?? (() => Date.now());
  const deferSet = new Set(opts.deferOnRateLimit ?? []);
  // sellerId -> timestamp until which the seller is treated as asleep.
  const idleUntil = new Map<string, number>();
  // sellerId -> timestamp until which this seller is skipped after a 429
  // (either they hit it, or they are on the defer list).
  const skipUntil = new Map<string, number>();
  const lastGood = new Map<string, Listing[]>();

  const applyRateLimit = (sourceSellerId: string, retryAfterMs: number | undefined, t: number) => {
    const sourceUntil = t + (retryAfterMs ?? rateLimitTtlMs);
    skipUntil.set(sourceSellerId, Math.max(skipUntil.get(sourceSellerId) ?? 0, sourceUntil));
    const deferUntil = t + deferTtlMs;
    for (const sellerId of deferSet) {
      skipUntil.set(sellerId, Math.max(skipUntil.get(sellerId) ?? 0, deferUntil));
    }
  };

  return async () => {
    const t = now();
    const perSeller = await Promise.all(
      opts.sellerIds.map(async (sellerId) => {
        if (t < (idleUntil.get(sellerId) ?? 0)) return [] as Listing[];
        if (t < (skipUntil.get(sellerId) ?? 0)) return lastGood.get(sellerId) ?? [];
        try {
          const items = await opts.fetchOne(sellerId);
          if (items.length === 0) {
            idleUntil.set(sellerId, t + idleTtlMs);
            lastGood.delete(sellerId);
          } else {
            idleUntil.delete(sellerId);
            lastGood.set(sellerId, items);
          }
          return items;
        } catch (err) {
          if (!isEbayRateLimitError(err)) throw err;
          applyRateLimit(sellerId, err.retryAfterMs, t);
          return lastGood.get(sellerId) ?? [];
        }
      }),
    );
    return perSeller.flat();
  };
}
