import type { Pool } from 'pg';
import { errorMessage, type Logger } from './log.js';
import type { YahooProvider } from './prices/yahoo.js';
import { PriceProviderError, type PriceProvider, type PriceQuote } from './prices/types.js';
import { storeOhlcData, bulkInsertOhlcData, purgeOldOhlcData } from './db/persist.js';
import { HOUR_MS, MINUTE_MS, isoOrNull } from './time.js';

export type ValidationResult =
  | { valid: true; symbol: string; price: number }
  | { valid: false; symbol: string; error: 'invalid_ticker' | 'fetch_failed' | 'timeout' };

export interface TickerQueueOptions {
  db: Pool;
  yahoo: YahooProvider;
  priceProvider: PriceProvider;
  log: Logger;
  alwaysActiveTickers?: string[];
  passiveIntervalMs?: number;
  activeIntervalMs?: number;
  maxWaitMs?: number;
  negativeCacheTtlMs?: number;
  // How long after a ticker was last requested (viewed) we keep passive-
  // polling it. Always-active tickers (EBAY, GME) ignore this and poll
  // forever; custom tickers fall out of the poll once nobody's looked at
  // them for this long, so a ticker someone typed days ago stops burning
  // the provider rate limit. Default 30 min.
  requestWindowMs?: number;
}

interface PendingResolver {
  resolve: (r: ValidationResult) => void;
  timeoutHandle: NodeJS.Timeout;
}

export class TickerQueue {
  readonly #db: Pool;
  readonly #yahoo: YahooProvider;
  readonly #priceProvider: PriceProvider;
  readonly #log: Logger;
  readonly #alwaysActive: Set<string>;
  readonly #passiveIntervalMs: number;
  readonly #activeIntervalMs: number;
  readonly #maxWaitMs: number;
  readonly #negativeCacheTtlMs: number;
  readonly #requestWindowMs: number;

  readonly #activeQueue = new Set<string>();
  readonly #negativeCache = new Map<string, number>();
  readonly #pendingResolvers = new Map<string, PendingResolver[]>();
  readonly #knownTickers = new Set<string>();
  // When each non-always-active ticker was last requested (viewed). Drives
  // which custom tickers the passive poll still refreshes.
  readonly #requestedAt = new Map<string, number>();
  readonly #lastQuoteAsOf = new Map<string, string>();

  #passiveTimer: NodeJS.Timeout | null = null;
  #activeTimer: NodeJS.Timeout | null = null;
  #stopping = false;
  #lastBackfillAt: Date | null = null;
  #backfillStatus: 'pending' | 'success' | 'partial' | 'failed' = 'pending';

  constructor(options: TickerQueueOptions) {
    this.#db = options.db;
    this.#yahoo = options.yahoo;
    this.#priceProvider = options.priceProvider;
    this.#log = options.log.child({ component: 'ticker-queue' });
    this.#alwaysActive = new Set(options.alwaysActiveTickers ?? ['EBAY', 'GME']);
    this.#passiveIntervalMs = options.passiveIntervalMs ?? 30_000;
    this.#activeIntervalMs = options.activeIntervalMs ?? 2_500;
    this.#maxWaitMs = options.maxWaitMs ?? 4_000;
    this.#negativeCacheTtlMs = options.negativeCacheTtlMs ?? HOUR_MS;
    this.#requestWindowMs = options.requestWindowMs ?? 30 * MINUTE_MS;

    for (const t of this.#alwaysActive) this.#knownTickers.add(t);
  }

  async start(): Promise<void> {
    await this.refreshKnownTickers();

    void this.initialBackfill();

    void this.runPassivePoll();
    this.#passiveTimer = setInterval(() => {
      void this.runPassivePoll();
    }, this.#passiveIntervalMs);
    this.#activeTimer = setInterval(() => {
      void this.runActiveDrain();
    }, this.#activeIntervalMs);
    this.#log.info('ticker queue started', {
      alwaysActive: Array.from(this.#alwaysActive),
      passiveMs: this.#passiveIntervalMs,
      activeMs: this.#activeIntervalMs,
    });
  }

  getStatus(): {
    lastBackfillAt: string | null;
    backfillStatus: string;
    knownTickers: string[];
    activelyPolling: string[];
  } {
    return {
      lastBackfillAt: isoOrNull(this.#lastBackfillAt),
      backfillStatus: this.#backfillStatus,
      knownTickers: Array.from(this.#knownTickers).sort(),
      // The set the passive poll actually refreshes right now: always-active
      // plus custom tickers viewed within the request window.
      activelyPolling: this.activePollSet().sort(),
    };
  }

  private async initialBackfill(): Promise<void> {
    let failures = 0;
    let successes = 0;
    let skipped = 0;
    for (const ticker of this.#alwaysActive) {
      const result = await this.triggerBackfill(ticker);
      if (result === 'fresh') skipped += 1;
      else if (result === 'ok') successes += 1;
      else failures += 1;
    }
    try {
      const purged = await purgeOldOhlcData(this.#db);
      if (purged > 0) this.#log.info('purged old ohlc data', { count: purged });
    } catch (err) {
      const message = errorMessage(err);
      this.#log.warn('purge failed', { error: message });
    }

    this.#lastBackfillAt = new Date();
    if (failures === 0) {
      this.#backfillStatus = 'success';
    } else if (successes === 0 && skipped === 0) {
      this.#backfillStatus = 'failed';
    } else {
      this.#backfillStatus = 'partial';
    }
    this.#log.info('initial backfill complete', {
      successes,
      failures,
      skipped,
      status: this.#backfillStatus,
    });
  }

  stop(): void {
    this.#stopping = true;
    if (this.#passiveTimer) clearInterval(this.#passiveTimer);
    if (this.#activeTimer) clearInterval(this.#activeTimer);
    this.#passiveTimer = null;
    this.#activeTimer = null;
    for (const [, resolvers] of this.#pendingResolvers) {
      for (const r of resolvers) {
        clearTimeout(r.timeoutHandle);
      }
    }
    this.#pendingResolvers.clear();
  }

  isKnown(symbol: string): boolean {
    return this.#knownTickers.has(symbol);
  }

  // Record that a ticker was just requested (e.g. selected on the dashboard).
  // Always-active tickers are polled regardless, so we don't track them.
  // Call this for every viewed symbol, even known ones — isKnown short-
  // circuits validation, so this is the only signal that keeps a known
  // custom ticker warm in the passive poll.
  markRequested(symbol: string): void {
    if (this.#alwaysActive.has(symbol) || this.isBlacklisted(symbol)) return;
    this.#requestedAt.set(symbol, Date.now());
  }

  // Tickers the passive poll should refresh: the always-active set plus any
  // custom ticker requested within the request window. Prunes stale entries
  // as a side effect so the map can't grow unbounded.
  private activePollSet(): string[] {
    const now = Date.now();
    const set = new Set(this.#alwaysActive);
    for (const [ticker, at] of this.#requestedAt) {
      if (now - at <= this.#requestWindowMs) set.add(ticker);
      else this.#requestedAt.delete(ticker);
    }
    return Array.from(set);
  }

  isBlacklisted(symbol: string): boolean {
    const expiry = this.#negativeCache.get(symbol);
    if (!expiry) return false;
    if (expiry < Date.now()) {
      this.#negativeCache.delete(symbol);
      return false;
    }
    return true;
  }

  async submitForValidation(symbol: string): Promise<ValidationResult> {
    if (this.isBlacklisted(symbol)) {
      return { valid: false, symbol, error: 'invalid_ticker' };
    }
    this.markRequested(symbol);
    if (this.isKnown(symbol)) {
      return { valid: true, symbol, price: 0 };
    }

    this.#activeQueue.add(symbol);

    return new Promise<ValidationResult>((resolve) => {
      const timeoutHandle = setTimeout(() => {
        const list = this.#pendingResolvers.get(symbol);
        if (list) {
          const idx = list.findIndex((r) => r.resolve === resolve);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.#pendingResolvers.delete(symbol);
        }
        resolve({ valid: false, symbol, error: 'timeout' });
      }, this.#maxWaitMs);

      const resolvers = this.#pendingResolvers.get(symbol) ?? [];
      resolvers.push({ resolve, timeoutHandle });
      this.#pendingResolvers.set(symbol, resolvers);
    });
  }

  private resolveAll(symbol: string, result: ValidationResult): void {
    const resolvers = this.#pendingResolvers.get(symbol);
    if (!resolvers) return;
    for (const r of resolvers) {
      clearTimeout(r.timeoutHandle);
      r.resolve(result);
    }
    this.#pendingResolvers.delete(symbol);
  }

  private async refreshKnownTickers(): Promise<void> {
    try {
      const res = await this.#db.query<{ ticker: string }>(
        `SELECT DISTINCT ticker FROM ohlc_data
         WHERE interval = '1m' AND period_start > NOW() - INTERVAL '5 days'`,
      );
      this.#knownTickers.clear();
      for (const t of this.#alwaysActive) this.#knownTickers.add(t);
      for (const row of res.rows) this.#knownTickers.add(row.ticker);
    } catch (err) {
      const message = errorMessage(err);
      this.#log.error('failed to refresh known tickers', { error: message });
    }
  }

  // Quotes for `tickers`; `unknown` holds those the provider has no price for.
  // A ticker in neither could not be priced just now (provider down, rate limit).
  private async fetchQuotes(
    tickers: string[],
  ): Promise<{ quotes: Map<string, PriceQuote>; unknown: Set<string> }> {
    const quotes = new Map<string, PriceQuote>();
    const unknown = new Set<string>();
    const results = await Promise.all(
      tickers.map(async (t) => {
        try {
          return [t, await this.#priceProvider.getQuote(t)] as const;
        } catch (err) {
          if (err instanceof PriceProviderError && err.unknownSymbol) unknown.add(t);
          return [t, null] as const;
        }
      }),
    );
    for (const [t, quote] of results) {
      if (quote && quote.price > 0) quotes.set(t, quote);
    }
    return { quotes, unknown };
  }

  private async runActiveDrain(): Promise<void> {
    if (this.#stopping || this.#activeQueue.size === 0) return;

    const tickers = Array.from(this.#activeQueue);
    this.#activeQueue.clear();

    const { quotes, unknown } = await this.fetchQuotes(tickers);

    for (const ticker of tickers) {
      const quote = quotes.get(ticker);
      if (quote) {
        this.#knownTickers.add(ticker);
        this.resolveAll(ticker, { valid: true, symbol: ticker, price: quote.price });
        try {
          await this.persistLiveQuote(ticker, quote);
        } catch (err) {
          // The next passive poll stores it.
          this.#log.warn('storing a new ticker failed', { ticker, error: errorMessage(err) });
        }
      } else if (!unknown.has(ticker)) {
        this.resolveAll(ticker, { valid: false, symbol: ticker, error: 'fetch_failed' });
      } else {
        this.#negativeCache.set(ticker, Date.now() + this.#negativeCacheTtlMs);
        this.#requestedAt.delete(ticker);
        this.resolveAll(ticker, { valid: false, symbol: ticker, error: 'invalid_ticker' });
      }
    }
  }

  private async runPassivePoll(): Promise<void> {
    if (this.#stopping) return;
    // refreshKnownTickers keeps the isKnown() validation cache warm, but the
    // POLL set is scoped to always-active + recently-requested tickers so we
    // don't hammer the provider for every ticker ever typed (the prior
    // behaviour, which never aged out because polling itself refreshed the
    // 5-day OHLC window the known-set query keyed on).
    await this.refreshKnownTickers();
    const tickers = this.activePollSet();
    if (tickers.length === 0) return;

    const { quotes } = await this.fetchQuotes(tickers);

    let stored = 0;
    let skipped = 0;
    for (const [ticker, quote] of quotes) {
      try {
        const wrote = await this.persistLiveQuote(ticker, quote);
        if (wrote) stored += 1;
        else skipped += 1;
      } catch (err) {
        const message = errorMessage(err);
        this.#log.debug('passive store failed', { ticker, error: message });
      }
    }
    if (stored > 0 || skipped > 0) {
      this.#log.debug('passive poll', { stored, skipped, requested: tickers.length });
    }
  }

  private async persistLiveQuote(ticker: string, quote: PriceQuote): Promise<boolean> {
    const lastAsOf = this.#lastQuoteAsOf.get(ticker);
    if (lastAsOf === quote.asOf) return false;

    const periodStart = new Date();
    periodStart.setSeconds(0, 0);
    await storeOhlcData(
      this.#db,
      ticker,
      periodStart,
      { close: quote.price },
      quote.source,
      '1m',
    );
    this.#lastQuoteAsOf.set(ticker, quote.asOf);
    return true;
  }

  private async triggerBackfill(ticker: string): Promise<'fresh' | 'ok' | 'fail'> {
    try {
      const has15m = await this.#db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM ohlc_data
         WHERE ticker = $1 AND interval = '15m' AND period_start > NOW() - INTERVAL '14 days'`,
        [ticker],
      );
      if (Number(has15m.rows[0]?.count ?? 0) > 100) return 'fresh';

      const candles = await this.#yahoo.getHistoricalCandles(ticker, '15m', '14d');
      if (candles.length === 0) return 'fail';

      const inserted = await bulkInsertOhlcData(this.#db, ticker, candles, 'yahoo', '15m');
      this.#log.info('backfilled ticker', { ticker, candles: candles.length, inserted });
      return 'ok';
    } catch (err) {
      const message = errorMessage(err);
      this.#log.warn('ticker backfill failed', { ticker, error: message });
      return 'fail';
    }
  }
}
