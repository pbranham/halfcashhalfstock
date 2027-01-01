import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { respondWith } from './helpers.js';
import { fetchBidHistory } from '../src/ebay/bid-history.js';

const EBAY_XML = `<GetAllBiddersResponse><HighestBid>30.00</HighestBid><BidArray>
  <Offer><TimeBid>2026-05-07T12:00:00.000Z</TimeBid><MaxBid>30.00</MaxBid><User><UserID>fromEbay</UserID></User></Offer>
</BidArray></GetAllBiddersResponse>`;

const pool = (query: () => Promise<unknown>) => ({ query: vi.fn(query) }) as unknown as Pool;
const saved = pool(async () => ({
  rows: [
    { bidder: 'first', bid_time: '2026-05-07T10:00:00Z', bid_amount_usd: '10.00' },
    { bidder: 'second', bid_time: '2026-05-07T11:00:00Z', bid_amount_usd: '20.50' },
    { bidder: 'late but lower', bid_time: '2026-05-07T11:30:00Z', bid_amount_usd: '15.00' },
  ],
}));
// the price is the highest bid, not the latest
const savedResult = { bidCount: 3, currentPrice: 20.5, lastBidTime: '2026-05-07T11:30:00.000Z', lastBidAmount: 15 };

// Answers are cached per item, so each case asks about its own item.
let item = 1000;
const ask = (bidCount: number, db: Pool | null) => fetchBidHistory(String(item++), bidCount, 'dev', 'token', db);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('fetchBidHistory', () => {
  it('spends no eBay call when every bid is already saved', async () => {
    const fetchSpy = respondWith(EBAY_XML);
    expect(await ask(3, saved)).toMatchObject(savedResult);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['bids are missing from the database', saved],
    ['the database has none', pool(async () => ({ rows: [] }))],
    ['the database fails', pool(() => Promise.reject(new Error('down')))],
    ['there is no database', null],
  ])('asks eBay when %s', async (_name, db) => {
    respondWith(EBAY_XML);
    expect(await ask(4, db)).toMatchObject({ currentPrice: 30, lastBidAmount: 30 });
  });

  it.each([
    ['fails', () => vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'))],
    ['lists no bids', () => respondWith('<GetAllBiddersResponse><BidArray/></GetAllBiddersResponse>')],
  ])('falls back to the saved bids when eBay %s', async (_name, mockEbay) => {
    mockEbay();
    expect(await ask(4, saved)).toMatchObject(savedResult);
  });

  it('is null when nobody knows', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    expect(await ask(3, null)).toBeNull();
  });
});
