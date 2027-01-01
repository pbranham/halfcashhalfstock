import { describe, it, expect, vi } from 'vitest';
import { QUOTE, silentLogger, sqlOf } from './helpers.js';
import type { Pool } from 'pg';
import { TickerQueue } from '../src/ticker-queue.js';
import type { YahooProvider } from '../src/prices/yahoo.js';
import { FinnhubProvider } from '../src/prices/finnhub.js';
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

describe('TickerQueue validation of a new ticker', () => {
  // Asks a running queue for `symbol`, `times` times in a row.
  async function validate(opts: Parameters<typeof makeQueue>[0], symbol: string, times = 1) {
    vi.useFakeTimers();
    const queue = makeQueue(opts);
    const results = [];
    try {
      await queue.start();
      await vi.advanceTimersByTimeAsync(0); // the startup poll
      for (let i = 0; i < times; i += 1) {
        const pending = queue.submitForValidation(symbol);
        await vi.advanceTimersByTimeAsync(5_000);
        results.push(await pending);
      }
    } finally {
      queue.stop();
      vi.useRealTimers();
    }
    return results;
  }

  // A real Finnhub client whose answers for AAPL are `answers`, in order.
  function finnhubQuotes(answers: (() => Response)[]) {
    const fetchImpl = vi.fn(async (url: URL | RequestInfo) =>
      String(url).includes('AAPL')
        ? (answers.length > 1 ? answers.shift()! : answers[0]!)()
        : Response.json({ c: 50, t: 1 }),
    );
    const finnhub = new FinnhubProvider({ apiKey: 'k', fetchImpl: fetchImpl as typeof fetch });
    return vi.fn((symbol: string) => finnhub.getQuote(symbol));
  }

  it('does not call a ticker invalid because the provider was down', async () => {
    const getQuote = finnhubQuotes([
      () => new Response('limit', { status: 429 }),
      () => Response.json({ c: 200, t: 1 }),
    ]);
    expect(await validate({ getQuote }, 'AAPL', 2)).toEqual([
      { valid: false, symbol: 'AAPL', error: 'fetch_failed' },
      { valid: true, symbol: 'AAPL', price: 200 },
    ]);
  });

  it('remembers a ticker the provider has no price for', async () => {
    const getQuote = finnhubQuotes([() => Response.json({ c: 0, t: 0 })]);
    const invalid = { valid: false, symbol: 'AAPL', error: 'invalid_ticker' };
    expect(await validate({ getQuote }, 'AAPL', 8)).toEqual(Array(8).fill(invalid));
    expect(getQuote.mock.calls.filter(([symbol]) => symbol === 'AAPL')).toHaveLength(1);
  });

  it('accepts a priced ticker when storing the price fails, and stores it on the next poll', async () => {
    let down = true;
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (/INSERT INTO ohlc_data/.test(sql) && params?.includes('AAPL') && down) {
        down = false;
        throw new Error('connection lost');
      }
      return { rows: [], rowCount: 0 };
    });
    const getQuote = vi.fn(async () => QUOTE);
    const [result] = await validate({ query, getQuote }, 'AAPL', 8);
    expect(result).toEqual({ valid: true, symbol: 'AAPL', price: QUOTE.price });
    const stores = query.mock.calls.filter(([sql, p]) => /INSERT INTO ohlc_data/.test(sql) && p?.includes('AAPL'));
    expect(stores).toHaveLength(2);
  });
});
