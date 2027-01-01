import { describe, it, expect, vi } from 'vitest';
import { silentLogger, sqlOf } from './helpers.js';
import type { Pool } from 'pg';
import { TickerQueue } from '../src/ticker-queue.js';
import type { YahooProvider } from '../src/prices/yahoo.js';
import type { PriceProvider } from '../src/prices/types.js';

function makeQueue(
  opts: {
    requestWindowMs?: number;
    query?: ReturnType<typeof vi.fn>;
    getQuote?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const pool = { query: opts.query ?? vi.fn().mockResolvedValue({ rows: [] }) } as unknown as Pool;
  const priceProvider = { getQuote: opts.getQuote ?? vi.fn() } as unknown as PriceProvider;
  const yahoo = { getHistoricalCandles: vi.fn().mockResolvedValue([]) } as unknown as YahooProvider;
  const queue = new TickerQueue({
    db: pool,
    yahoo,
    priceProvider,
    log: silentLogger(),
    alwaysActiveTickers: ['EBAY', 'GME'],
    requestWindowMs: opts.requestWindowMs ?? 30 * 60 * 1000,
  });
  return queue;
}

describe('TickerQueue poll scoping', () => {
  it('polls only the always-active set until a custom ticker is requested', () => {
    const queue = makeQueue();
    expect(queue.getStatus().activelyPolling).toEqual(['EBAY', 'GME']);

    queue.markRequested('AAPL');
    expect(queue.getStatus().activelyPolling).toEqual(['AAPL', 'EBAY', 'GME']);
  });

  it('never tracks always-active tickers as custom requests', () => {
    const queue = makeQueue();
    queue.markRequested('EBAY');
    // Still just the always-active set; EBAY isn't double-counted or special.
    expect(queue.getStatus().activelyPolling).toEqual(['EBAY', 'GME']);
  });

  it('drops a custom ticker from the poll set once the request window lapses', () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      const queue = makeQueue({ requestWindowMs: 10_000 });
      queue.markRequested('TSLA');
      expect(queue.getStatus().activelyPolling).toContain('TSLA');

      // Advance past the window — TSLA should be pruned, EBAY/GME remain.
      now.mockReturnValue(1_000_000 + 10_001);
      expect(queue.getStatus().activelyPolling).toEqual(['EBAY', 'GME']);
    } finally {
      now.mockRestore();
    }
  });
});

describe('TickerQueue live writes', () => {
  it('stores a quote only when its timestamp has moved', async () => {
    vi.useFakeTimers();
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    let asOf = '2026-05-08T20:00:00.000Z';
    const getQuote = vi.fn(async () => ({ price: 50, asOf, source: 'finnhub' }));
    const queue = makeQueue({ query, getQuote });
    const writes = () => sqlOf(query).filter((s) => /INSERT INTO ohlc_data/.test(s)).length;
    try {
      await queue.start();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(getQuote.mock.calls.length).toBeGreaterThan(2);
      expect(writes()).toBe(2); // one per always-active ticker

      asOf = '2026-05-11T13:30:00.000Z';
      await vi.advanceTimersByTimeAsync(30_000);
      expect(writes()).toBe(4);
    } finally {
      queue.stop();
      vi.useRealTimers();
    }
  });
});
