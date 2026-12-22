import { describe, it, expect, vi } from 'vitest';
import { createAdaptiveSellerFetch } from '../src/seller-poll.js';
import type { Listing } from '../src/ebay/seller.js';

function listing(itemId: string, sellerId: string): Listing {
  return {
    itemId,
    sellerId,
    title: 't',
    imageUrl: null,
    itemWebUrl: 'https://www.ebay.com/itm/1',
    priceUsd: 1,
    currency: 'USD',
    bidCount: 0,
    endsAt: null,
    buyingOptions: ['AUCTION'],
    isAuction: true,
  };
}

describe('createAdaptiveSellerFetch', () => {
  it('polls every active seller on each call', async () => {
    const fetchOne = vi.fn(async (s: string) => [listing(`${s}-1`, s)]);
    const fetch = createAdaptiveSellerFetch({ sellerIds: ['mine', 'ryan'], fetchOne });

    await fetch();
    await fetch();

    // Both sellers had listings, so both are polled both times: 4 calls.
    expect(fetchOne).toHaveBeenCalledTimes(4);
  });

  it('skips a seller that returned zero listings until the idle window lapses', async () => {
    let t = 1_000_000;
    const fetchOne = vi.fn(async (s: string) => (s === 'ryan' ? [] : [listing('m1', 'mine')]));
    const fetch = createAdaptiveSellerFetch({
      sellerIds: ['mine', 'ryan'],
      fetchOne,
      idleTtlMs: 10_000,
      now: () => t,
    });

    // First call fetches both; ryan comes back empty → goes to sleep.
    await fetch();
    expect(fetchOne).toHaveBeenCalledWith('ryan');
    expect(fetchOne).toHaveBeenCalledTimes(2);

    // Within the idle window: ryan is skipped, only mine is polled.
    t += 5_000;
    const out = await fetch();
    expect(fetchOne).toHaveBeenCalledTimes(3); // +1 (mine only)
    expect(out).toEqual([listing('m1', 'mine')]); // ryan contributes nothing

    // Past the idle window: ryan is checked again.
    t += 6_000;
    await fetch();
    expect(fetchOne).toHaveBeenCalledTimes(5); // +2 (mine + ryan)
  });

  it('wakes a seller back up to the fast cadence once they have listings again', async () => {
    let t = 0;
    let ryanHasItems = false;
    const fetchOne = vi.fn(async (s: string) => {
      if (s === 'ryan') return ryanHasItems ? [listing('r1', 'ryan')] : [];
      return [listing('m1', 'mine')];
    });
    const fetch = createAdaptiveSellerFetch({
      sellerIds: ['mine', 'ryan'],
      fetchOne,
      idleTtlMs: 10_000,
      now: () => t,
    });

    await fetch(); // ryan empty → asleep
    t += 11_000;
    ryanHasItems = true;
    await fetch(); // window lapsed, ryan checked, now has items → awake

    fetchOne.mockClear();
    t += 1_000;
    await fetch(); // ryan should be polled again immediately (not asleep)
    expect(fetchOne).toHaveBeenCalledWith('ryan');
  });
});

describe('rate-limit backoff', () => {
  it('defers configured sellers after a rate-limit response but keeps polling others', async () => {
    const { EbayApiError } = await import('../src/ebay/client.js');
    let t = 1_000_000;
    const fetchOne = vi.fn(async (s: string) => {
      const gamestopCalls = fetchOne.mock.calls.filter((c) => c[0] === 'gamestop').length;
      if (s === 'gamestop' && gamestopCalls === 2) {
        throw new EbayApiError(429, 'eBay 429 on /search');
      }
      return [listing(`${s}-1`, s)];
    });

    const fetch = createAdaptiveSellerFetch({
      sellerIds: ['boilerpaulie', 'ryan_5050', 'gamestop'],
      deferOnRateLimit: ['boilerpaulie', 'ryan_5050'],
      rateLimitDeferTtlMs: 10_000,
      rateLimitTtlMs: 1_000,
      fetchOne,
      now: () => t,
    });

    const first = await fetch();
    expect(first.map((i) => i.sellerId).sort()).toEqual(['boilerpaulie', 'gamestop', 'ryan_5050']);
    expect(fetchOne).toHaveBeenCalledTimes(3);

    t += 1_000;
    const second = await fetch();
    // gamestop's second call 429s; last good listings still appear for every
    // seller so auctions don't vanish, including the one that hit the 429.
    expect(second.map((i) => i.sellerId).sort()).toEqual([
      'boilerpaulie',
      'gamestop',
      'ryan_5050',
    ]);
    expect(fetchOne.mock.calls.map((c) => c[0])).toEqual([
      'boilerpaulie',
      'ryan_5050',
      'gamestop',
      'boilerpaulie',
      'ryan_5050',
      'gamestop',
    ]);

    fetchOne.mockClear();
    t += 1_000;
    const third = await fetch();
    // Still inside the 10s defer window: only gamestop is polled (its own
    // skip was 1s and has lapsed). Paul and Ryan are not fetched.
    expect(fetchOne.mock.calls.map((c) => c[0])).toEqual(['gamestop']);
    expect(third.map((i) => i.sellerId).sort()).toEqual(['boilerpaulie', 'gamestop', 'ryan_5050']);

    fetchOne.mockClear();
    t += 10_000;
    await fetch();
    expect(fetchOne.mock.calls.map((c) => c[0]).sort()).toEqual([
      'boilerpaulie',
      'gamestop',
      'ryan_5050',
    ]);
  });

  it('does not defer a seller that is outside the configured defer list', async () => {
    const { EbayApiError } = await import('../src/ebay/client.js');
    let t = 0;
    let shouldLimit = false;
    const fetchOne = vi.fn(async (s: string) => {
      if (s === 'priority' && shouldLimit) throw new EbayApiError(429, 'eBay 429');
      return [listing(`${s}-1`, s)];
    });
    const fetch = createAdaptiveSellerFetch({
      sellerIds: ['priority', 'other'],
      deferOnRateLimit: ['other'],
      rateLimitDeferTtlMs: 10_000,
      rateLimitTtlMs: 1_000,
      fetchOne,
      now: () => t,
    });
    await fetch();
    shouldLimit = true;
    t += 1;
    await fetch(); // other is deferred; priority skipped until rateLimitTtlMs
    shouldLimit = false;
    fetchOne.mockClear();
    t += 1_000;
    await fetch();
    expect(fetchOne.mock.calls.map((c) => c[0])).toEqual(['priority']);
  });

  it('honours Retry-After on the seller that was rate-limited', async () => {
    const { EbayApiError } = await import('../src/ebay/client.js');
    let t = 0;
    const fetchOne = vi.fn(async (s: string) => {
      if (s === 'hot' && fetchOne.mock.calls.filter((c) => c[0] === 'hot').length === 1) {
        throw new EbayApiError(429, 'eBay 429', undefined, 5_000);
      }
      return [listing(`${s}-1`, s)];
    });
    const fetch = createAdaptiveSellerFetch({
      sellerIds: ['hot'],
      deferOnRateLimit: [],
      rateLimitTtlMs: 60_000,
      fetchOne,
      now: () => t,
    });
    await fetch(); // 429 with retryAfter 5s
    fetchOne.mockClear();
    t += 4_000;
    await fetch();
    expect(fetchOne).not.toHaveBeenCalled();
    t += 2_000;
    await fetch();
    expect(fetchOne).toHaveBeenCalledWith('hot');
  });

  it('does not treat a non-rate-limit error as a reason to defer', async () => {
    const { EbayApiError } = await import('../src/ebay/client.js');
    const fetchOne = vi.fn(async (s: string) => {
      if (s === 'hot') throw new EbayApiError(500, 'eBay 500');
      return [listing(`${s}-1`, s)];
    });
    const fetch = createAdaptiveSellerFetch({
      sellerIds: ['hot', 'other'],
      deferOnRateLimit: ['other'],
      fetchOne,
    });
    await expect(fetch()).rejects.toThrow(/eBay 500/);
    // Promise.all may have called both, but the next successful design
    // requirement is that a 500 is not swallowed as a rate limit.
  });
});
