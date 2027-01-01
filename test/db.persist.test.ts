import { describe, expect, it, vi } from 'vitest';
import { sqlOf } from './helpers.js';
import type { Pool } from 'pg';
import {
  backfillBidsImportedStamps,
  getClosingPriceAt,
  insertBids,
  persistSnapshot,
  readBidsForItem,
  readDailyOhlc,
  reconcileItemBids,
  upsertFeedback,
  upsertItemDetails,
  upsertListing,
} from '../src/db/persist.js';
import type { Listing } from '../src/ebay/seller.js';
import type { BidRecord } from '../src/ebay/trading.js';

type MockPool = {
  query: ReturnType<typeof vi.fn>;
};

function makePool(): MockPool {
  return { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) };
}

const LISTING: Listing = {
  itemId: 'v1|111|0',
  sellerId: 'ryan_5050',
  title: 'Cohen Plush',
  imageUrl: 'https://i.ebayimg.com/x.jpg',
  itemWebUrl: 'https://www.ebay.com/itm/111',
  priceUsd: 12.34,
  currency: 'USD',
  bidCount: 3,
  endsAt: '2026-05-15T00:00:00Z',
  buyingOptions: ['AUCTION'],
  isAuction: true,
};

describe('null bytes in eBay text', () => {
  const NUL = String.fromCharCode(0);

  it('are dropped from the title, description and gallery (Postgres rejects them)', async () => {
    const pool = makePool();
    await upsertListing(pool as unknown as Pool, { ...LISTING, title: `Cohen${NUL} Plush` });
    await upsertItemDetails(pool as unknown as Pool, {
      itemId: LISTING.itemId,
      additionalImages: [`https://i.ebayimg.com/${NUL}y.jpg`],
      descriptionHtml: `<p>literal \\u0000 stays${NUL}</p>`,
    });
    const [listing, details] = pool.query.mock.calls.map(([, params]) => params as unknown[]);
    expect(listing?.[2]).toBe('Cohen Plush');
    expect(details).toEqual([
      LISTING.itemId,
      '["https://i.ebayimg.com/y.jpg"]',
      '<p>literal \\u0000 stays</p>',
    ]);
  });

  it('are dropped from feedback, so one comment cannot fail the whole batch', async () => {
    const pool = makePool();
    const row = { itemId: LISTING.itemId, commentingUser: 'a', commentType: 'Positive', commentTime: '2026-05-15T00:00:00Z' };
    await upsertFeedback(pool as unknown as Pool, [
      { ...row, commentText: `Great${NUL} seller` },
      { ...row, commentText: null },
    ]);
    const params = pool.query.mock.calls[0]?.[1] as unknown[];
    expect([params[3], params[8]]).toEqual(['Great seller', null]);
  });
});

describe('upsertListing', () => {
  it('issues a single INSERT ... ON CONFLICT statement with all listing fields', async () => {
    const pool = makePool();
    await upsertListing(pool as unknown as Pool, LISTING);
    expect(pool.query).toHaveBeenCalledOnce();
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO listings/);
    expect(sql).toMatch(/seller_id/);
    expect(sql).toMatch(/ON CONFLICT \(item_id\) DO UPDATE/);
    expect(params).toEqual([
      'v1|111|0',
      'ryan_5050',
      'Cohen Plush',
      'https://i.ebayimg.com/x.jpg',
      'https://www.ebay.com/itm/111',
      true,
      '2026-05-15T00:00:00Z',
      12.34,
      3,
      'USD',
    ]);
  });
});

describe('insertBids', () => {
  it('returns 0 and skips the query when bids is empty', async () => {
    const pool = makePool();
    const inserted = await insertBids(pool as unknown as Pool, 'v1|1|0', []);
    expect(inserted).toBe(0);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('filters out bids with empty bid_time or non-finite amount', async () => {
    const pool = makePool();
    const bids: BidRecord[] = [
      { bidder: 'a', bidTime: '', bidAmount: 10 },
      { bidder: 'b', bidTime: '2026-05-07T12:00:00Z', bidAmount: Number.NaN },
      { bidder: 'c', bidTime: '2026-05-07T12:01:00Z', bidAmount: -5 },
      { bidder: 'd', bidTime: '2026-05-07T12:02:00Z', bidAmount: 25 },
    ];
    pool.query.mockResolvedValueOnce({ rows: [], rowCount: 1 });

    await insertBids(pool as unknown as Pool, 'v1|1|0', bids);

    expect(pool.query).toHaveBeenCalledOnce();
    const [, params] = pool.query.mock.calls[0];
    // Only the last bid (d) should pass the filter; 4 params per bid.
    expect(params).toEqual(['v1|1|0', 'd', '2026-05-07T12:02:00Z', 25]);
  });

  it('replaces empty bidder with the unknown sentinel', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const bids: BidRecord[] = [{ bidder: '', bidTime: '2026-05-07T12:00:00Z', bidAmount: 50 }];

    await insertBids(pool as unknown as Pool, 'v1|1|0', bids);

    const [, params] = pool.query.mock.calls[0];
    expect(params[1]).toBe('unknown');
  });

  it('issues bulk INSERT with ON CONFLICT DO NOTHING for multiple bids', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce({ rows: [], rowCount: 2 });
    const bids: BidRecord[] = [
      { bidder: 'a', bidTime: '2026-05-07T12:00:00Z', bidAmount: 10 },
      { bidder: 'b', bidTime: '2026-05-07T12:01:00Z', bidAmount: 12 },
    ];

    const inserted = await insertBids(pool as unknown as Pool, 'v1|1|0', bids);

    expect(inserted).toBe(2);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO bids/);
    expect(sql).toMatch(/ON CONFLICT \(item_id, bid_time, bidder\) DO NOTHING/);
    // 2 bids x 4 params each = 8 params
    expect(params).toHaveLength(8);
  });
});

describe('reconcileItemBids', () => {
  const STORED_PRICE = '250.00';

  // A database holding the listing at STORED_PRICE (unless it has none).
  function makeTxPool({ stored = true } = {}) {
    const client = {
      query: vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
        if (/^UPDATE listings/.test(sql) && stored) {
          const kept = /COALESCE\(\$2, current_price_usd\)/.test(sql) ? STORED_PRICE : null;
          return Promise.resolve({ rows: [{ current_price_usd: params?.[1] ?? kept }], rowCount: 1 });
        }
        if (/^DELETE/.test(sql)) return Promise.resolve({ rows: [], rowCount: 8 });
        if (/^INSERT/.test(sql)) return Promise.resolve({ rows: [], rowCount: 12 });
        return Promise.resolve({ rows: [], rowCount: 0 });
      }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn().mockResolvedValue(client) };
    return { pool, client };
  }

  const BIDS: BidRecord[] = [
    { bidder: '5***t', bidTime: '2026-05-08T16:00:00.000Z', bidAmount: 4800 },
    { bidder: 'a***b', bidTime: '2026-05-09T21:20:00.000Z', bidAmount: 5100 },
    { bidder: '5***t', bidTime: '2026-05-09T21:23:01.000Z', bidAmount: 5200 },
  ];

  it('replaces bids inside a transaction and updates the listing', async () => {
    const { pool, client } = makeTxPool();
    await reconcileItemBids(pool as unknown as Pool, 'v1|336|0', BIDS);

    const sqls = sqlOf(client.query);
    expect(sqls[0]).toBe('BEGIN');
    expect(sqls.some((s) => /^DELETE FROM bids/.test(s))).toBe(true);
    expect(sqls.some((s) => /^INSERT INTO bids/.test(s))).toBe(true);
    // The import stamp is the only durable signal that a complete viewbids
    // timeline exists for this item — the chart's source label keys off it.
    expect(sqls.some((s) => /UPDATE listings/.test(s) && /bids_imported_at = NOW\(\)/.test(s))).toBe(true);
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('returns the max bid as finalPriceUsd and the row counts', async () => {
    const { pool } = makeTxPool();
    const result = await reconcileItemBids(pool as unknown as Pool, 'v1|336|0', BIDS);
    expect(result).toEqual({
      deleted: 8,
      inserted: 12,
      retractedInserted: 0,
      finalPriceUsd: 5200,
      bidCount: 3,
    });
  });

  it('also inserts retracted bids with removed_at populated', async () => {
    const { pool, client } = makeTxPool();
    const RETRACTED = [
      {
        bidder: 'x***n',
        bidTime: '2026-05-07T17:17:00.000Z',
        bidAmount: 1234,
        removedAt: '2026-05-07T17:25:14.000Z',
      },
    ];
    const result = await reconcileItemBids(pool as unknown as Pool, 'v1|336|0', BIDS, RETRACTED);
    // Two INSERT INTO bids statements: one for active bids, one for retracted.
    const insertCalls = client.query.mock.calls.filter(([sql]) =>
      /^INSERT INTO bids/.test(sql as string),
    );
    expect(insertCalls.length).toBe(2);
    // The retracted INSERT writes the removed_at column.
    const retractedInsert = insertCalls.find(([sql]) =>
      /removed_at/.test(sql as string),
    );
    expect(retractedInsert).toBeDefined();
    expect(result.retractedInserted).toBe(12); // mock returns rowCount: 12 for INSERTs
  });

  it('refuses to delete when given zero valid bids', async () => {
    const { pool } = makeTxPool();
    await expect(
      reconcileItemBids(pool as unknown as Pool, 'v1|336|0', []),
    ).rejects.toThrow(/zero valid rows/);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('accepts zero bids when knownZeroBids is set, using starting bid as price', async () => {
    const { pool, client } = makeTxPool();
    const result = await reconcileItemBids(pool as unknown as Pool, 'v1|336|0', [], [], {
      knownZeroBids: true,
      zeroBidsPriceUsd: 109.42,
    });
    expect(result.bidCount).toBe(0);
    expect(result.finalPriceUsd).toBe(109.42);
    expect(result.inserted).toBe(0);
    // Should only run BEGIN, DELETE, UPDATE listings, COMMIT — no INSERT INTO bids.
    const sqls = sqlOf(client.query);
    expect(sqls.some((s) => /^INSERT INTO bids/.test(s))).toBe(false);
    expect(sqls.some((s) => /UPDATE listings/.test(s))).toBe(true);
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
  });

  it('keeps the stored price when a zero-bid page has no starting bid', async () => {
    const { pool } = makeTxPool();
    const result = await reconcileItemBids(pool as unknown as Pool, 'v1|336|0', [], [], {
      knownZeroBids: true,
      zeroBidsPriceUsd: null,
    });
    expect(result.finalPriceUsd).toBe(Number(STORED_PRICE));
  });

  it('stores nothing for an item that has no listing', async () => {
    const { pool, client } = makeTxPool({ stored: false });
    await expect(reconcileItemBids(pool as unknown as Pool, 'v1|404|0', BIDS)).rejects.toThrow(/no stored listing/);
    expect(sqlOf(client.query).at(-1)).toBe('ROLLBACK');
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('rolls back when a query fails mid-transaction', async () => {
    const { pool, client } = makeTxPool();
    client.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN') return Promise.resolve({ rows: [], rowCount: 0 });
      if (/^DELETE/.test(sql)) return Promise.reject(new Error('db down'));
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    await expect(
      reconcileItemBids(pool as unknown as Pool, 'v1|336|0', BIDS),
    ).rejects.toThrow('db down');
    const sqls = sqlOf(client.query);
    expect(sqls).toContain('ROLLBACK');
    expect(client.release).toHaveBeenCalledOnce();
  });
});

describe('persistSnapshot', () => {
  // Persist LISTING with one bid (plus any `more` rows) into a pool whose
  // every query succeeds.
  async function persistWithOneBid(more: Parameters<typeof persistSnapshot>[1] = []) {
    const pool = makePool();
    pool.query.mockResolvedValue({ rows: [], rowCount: 1 });
    const result = await persistSnapshot(pool as unknown as Pool, [
      { listing: LISTING, bids: [{ bidder: 'a', bidTime: '2026-05-07T12:00:00Z', bidAmount: 10 }] },
      ...more,
    ]);
    return { pool, result };
  }

  it('upserts every listing, snapshots changes, and reconciles bids', async () => {
    const { pool, result } = await persistWithOneBid([{ listing: { ...LISTING, itemId: 'v1|222|0' }, bids: null }]);

    expect(result.listings).toBe(2);
    expect(result.bids).toBe(1);
    expect(result.removedBids).toBe(0);
    const sqls = sqlOf(pool.query);
    expect(sqls.some((s) => /INSERT INTO listings/.test(s))).toBe(true);
    expect(sqls.some((s) => /INSERT INTO listing_snapshots/.test(s))).toBe(true);
    expect(sqls.some((s) => /INSERT INTO bids/.test(s))).toBe(true);
  });

  it('skips a listing with no item id instead of failing the batch', async () => {
    const { pool, result } = await persistWithOneBid([
      { listing: { ...LISTING, itemId: undefined as unknown as string }, bids: null },
    ]);

    expect(result.listings).toBe(1);
    expect(sqlOf(pool.query).filter((s) => /INSERT INTO listings/.test(s))).toHaveLength(1);
  });

  it('does NOT mark bids as removed (reconciliation disabled)', async () => {
    // GetAllBidders only returns each bidder's highest bid, not every bid,
    // so reconciliation produced false-positive removals. Until we have
    // reliable retraction detection, persistSnapshot only appends.
    const { pool, result } = await persistWithOneBid();

    expect(result.removedBids).toBe(0);
    const sqls = sqlOf(pool.query);
    expect(sqls.some((s) => /UPDATE bids SET removed_at/.test(s))).toBe(false);
  });
});

describe('readBidsForItem', () => {
  it('returns bids ordered by bid_time with removed_at and first_seen_at', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce({
      rows: [
        {
          bidder: 'a',
          bid_time: new Date('2026-05-07T12:00:00.000Z'),
          bid_amount_usd: '10.50',
          first_seen_at: new Date('2026-05-07T12:01:00.000Z'),
          removed_at: null,
        },
        {
          bidder: 'b',
          bid_time: new Date('2026-05-07T12:05:00.000Z'),
          bid_amount_usd: '12.00',
          first_seen_at: new Date('2026-05-07T12:06:00.000Z'),
          removed_at: new Date('2026-05-08T09:00:00.000Z'),
        },
      ],
      rowCount: 2,
    });

    const bids = await readBidsForItem(pool as unknown as Pool, 'v1|111|0');

    expect(bids).toEqual([
      {
        bidder: 'a',
        bidTime: '2026-05-07T12:00:00.000Z',
        bidAmountUsd: 10.5,
        firstSeenAt: '2026-05-07T12:01:00.000Z',
        removedAt: null,
      },
      {
        bidder: 'b',
        bidTime: '2026-05-07T12:05:00.000Z',
        bidAmountUsd: 12,
        firstSeenAt: '2026-05-07T12:06:00.000Z',
        removedAt: '2026-05-08T09:00:00.000Z',
      },
    ]);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/SELECT bidder, bid_time, bid_amount_usd, first_seen_at, removed_at/);
    expect(sql).toMatch(/ORDER BY bid_time ASC/);
    expect(params).toEqual(['v1|111|0']);
  });
});

describe('getClosingPriceAt', () => {
  it('returns the close from the most-recent-at-or-before period for the ticker', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce({ rows: [{ close: '57.42' }], rowCount: 1 });
    const when = new Date('2026-05-13T15:30:00Z');
    const price = await getClosingPriceAt(pool as unknown as Pool, 'EBAY', when);
    expect(price).toBe(57.42);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/FROM ohlc_data/);
    expect(sql).toMatch(/period_start <= \$2/);
    expect(sql).toMatch(/ORDER BY period_start DESC/);
    // Tie-breaker: 1m beats 15m beats 1d.
    expect(sql).toMatch(/CASE interval WHEN '1m' THEN 1 WHEN '15m' THEN 2 WHEN '1d' THEN 3/);
    expect(params).toEqual(['EBAY', when]);
  });

  it('returns null when no row exists at or before `when`', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const price = await getClosingPriceAt(pool as unknown as Pool, 'EBAY', new Date());
    expect(price).toBeNull();
  });

  it('returns null when the stored close is non-finite (defensive)', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce({ rows: [{ close: 'not-a-number' }], rowCount: 1 });
    const price = await getClosingPriceAt(pool as unknown as Pool, 'EBAY', new Date());
    expect(price).toBeNull();
  });
});

describe('readDailyOhlc', () => {
  it('groups 1d bars per ticker as { t, o, h, l, c }, ascending', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce({
      rows: [
        { ticker: 'EBAY', period_start: new Date('2026-05-12T20:00:00Z'), open: '109.0', high: '111.0', low: '108.5', close: '110.20' },
        { ticker: 'GME', period_start: new Date('2026-05-13T20:00:00Z'), open: '21.0', high: '22.1', low: '20.9', close: '21.77' },
      ],
      rowCount: 2,
    });
    const since = new Date('2026-05-01T00:00:00Z');
    const out = await readDailyOhlc(pool as unknown as Pool, ['EBAY', 'GME'], since);
    expect(out.EBAY).toEqual([{ t: Date.parse('2026-05-12T20:00:00Z'), o: 109, h: 111, l: 108.5, c: 110.2 }]);
    expect(out.GME).toEqual([{ t: Date.parse('2026-05-13T20:00:00Z'), o: 21, h: 22.1, l: 20.9, c: 21.77 }]);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/interval = '1d'/);
    expect(params).toEqual([['EBAY', 'GME'], since]);
  });

  it('falls back o/h/l to close when missing, and skips non-finite close', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce({
      rows: [
        { ticker: 'EBAY', period_start: new Date('2026-05-13T20:00:00Z'), open: null, high: null, low: null, close: '108.61' },
        { ticker: 'EBAY', period_start: new Date('2026-05-14T20:00:00Z'), open: '1', high: '1', low: '1', close: 'NaN' },
      ],
      rowCount: 2,
    });
    const out = await readDailyOhlc(pool as unknown as Pool, ['EBAY', 'GME'], new Date());
    expect(out.EBAY).toEqual([{ t: Date.parse('2026-05-13T20:00:00Z'), o: 108.61, h: 108.61, l: 108.61, c: 108.61 }]);
    expect(out.GME).toEqual([]);
  });

  it('short-circuits to {} without querying when no tickers given', async () => {
    const pool = makePool();
    const out = await readDailyOhlc(pool as unknown as Pool, [], new Date());
    expect(out).toEqual({});
    expect(pool.query).not.toHaveBeenCalled();
  });
});

describe('backfillBidsImportedStamps', () => {
  const ROW = { item_id: 'v1|9|0', seller_id: 'ryan_5050', latest: new Date('2026-06-01T00:00:00Z') };

  it('dry run selects qualifying items but never writes', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce({ rows: [ROW], rowCount: 1 });
    const out = await backfillBidsImportedStamps(pool as unknown as Pool, ['boilerpaulie'], false);
    expect(out).toEqual([
      { itemId: 'v1|9|0', sellerId: 'ryan_5050', latestBidAt: '2026-06-01T00:00:00.000Z' },
    ]);
    // Only the SELECT ran — no UPDATE in dry-run mode.
    expect(pool.query).toHaveBeenCalledTimes(1);
    const [sql, params] = pool.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/bids_imported_at IS NULL/);
    // All three paste signals are present in the predicate.
    expect(sql).toMatch(/bidder LIKE '%\*%'/);
    expect(sql).toMatch(/removed_at IS NOT NULL/);
    expect(sql).toMatch(/seller_id = ANY/);
    expect(params).toEqual([['boilerpaulie']]);
  });

  it('apply runs the UPDATE against the same selection', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce({ rows: [ROW], rowCount: 1 });
    pool.query.mockResolvedValueOnce({ rows: [], rowCount: 1 });
    await backfillBidsImportedStamps(pool as unknown as Pool, ['boilerpaulie'], true);
    expect(pool.query).toHaveBeenCalledTimes(2);
    const [updateSql] = pool.query.mock.calls[1] as [string];
    expect(updateSql).toMatch(/UPDATE listings/);
    expect(updateSql).toMatch(/SET bids_imported_at = sub.latest/);
  });

  it('apply with zero qualifying items skips the UPDATE entirely', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const out = await backfillBidsImportedStamps(pool as unknown as Pool, ['boilerpaulie'], true);
    expect(out).toEqual([]);
    expect(pool.query).toHaveBeenCalledTimes(1);
  });
});
