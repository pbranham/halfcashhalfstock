import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { respondWith } from './helpers.js';
import { fetchBidHistory } from '../src/ebay/bid-history.js';

// A pool holding one stored bid for any item.
const pool = {
  query: vi.fn(async () => ({
    rows: [{ bidder: 'a', bid_time: new Date('2026-05-07T12:00:00Z'), bid_amount_usd: '10.50' }],
  })),
} as unknown as Pool;

// The history read for an auction eBay says has two bids, so the one stored
// bid is not enough and the Trading API is asked. Item ids differ per test:
// API answers are cached per item.
const read = (itemId: string) => fetchBidHistory(itemId, 2, 'dev', 'token', pool);

const STORED = { bidCount: 1, currentPrice: 10.5, lastBidTime: '2026-05-07T12:00:00.000Z' };

describe('fetchBidHistory falls back to stored bids', () => {
  it('when the Trading API call fails', async () => {
    const api = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    expect(await read('v1|901|0')).toMatchObject(STORED);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('when the Trading API returns no bids', async () => {
    const api = respondWith('<GetAllBiddersResponse></GetAllBiddersResponse>');
    expect(await read('v1|902|0')).toMatchObject(STORED);
    expect(api).toHaveBeenCalledTimes(1);
  });
});
