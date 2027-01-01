import { describe, expect, it } from 'vitest';
import {
  aggregateActiveTotals,
  aggregateBrokerage,
  aggregateEndedTotals,
  buildPerformanceSeries,
} from '../public/holdings.js';
import { splitHalfCashHalfStock } from '../src/math.js';

// Live prices: $EBAY closed at $50 in every fixture and is now $60; $GME closed
// at $25 and is now $20.
const LIVE: Record<string, number> = { EBAY: 60, GME: 20 };
const live = (ticker: string): number => LIVE[ticker] ?? 0;

// An auction won at `price`, paid half in `ticker` at its close that day.
function sold(itemId: string, ticker: 'EBAY' | 'GME', price: number, day: string, finalBidCount = 3) {
  const close = ticker === 'EBAY' ? 50 : 25;
  return {
    itemId,
    title: `Item ${itemId}`,
    imageUrl: null,
    sellerId: `seller-of-${ticker}`,
    endedAt: `${day}T18:00:00`,
    valuationTicker: ticker,
    finalPriceUsd: price,
    finalBidCount,
    split: splitHalfCashHalfStock(price, live(ticker)),
    endTimePriceUsd: close,
    endTimeSplit: splitHalfCashHalfStock(price, close),
  };
}

const A = sold('a', 'EBAY', 100, '2026-05-07'); // 1 share, $50 cost
const B = sold('b', 'EBAY', 300, '2026-05-07'); // 3 shares, $150 cost
const C = sold('c', 'EBAY', 200, '2026-05-09'); // 2 shares, $100 cost
const G = sold('g', 'GME', 100, '2026-05-08'); // 2 shares, $50 cost
const UNSOLD = sold('u', 'EBAY', 999, '2026-05-08', 0);
const NO_CLOSE = { ...sold('n', 'EBAY', 80, '2026-05-08'), endTimePriceUsd: null, endTimeSplit: null };

describe('totals', () => {
  it('count only auctions with a bid, and keep the two stocks apart', () => {
    const item = (valuationTicker: string, priceUsd: number | null, bidCount: number) => ({
      valuationTicker,
      priceUsd,
      bidCount,
      split: priceUsd === null ? null : splitHalfCashHalfStock(priceUsd, live(valuationTicker)),
    });
    expect(
      aggregateActiveTotals([item('EBAY', 120, 2), item('GME', 40, 1), item('EBAY', 500, 0), item('GME', null, 1)]),
    ).toEqual({
      listingsCount: 4,
      pricedCount: 2,
      bidsCount: 4,
      bidUsd: 160,
      cashUsd: 80,
      sharesByTicker: [
        { ticker: 'EBAY', shares: 1 },
        { ticker: 'GME', shares: 1 },
      ],
    });
  });

  it('value ended auctions at the live price and at the price when they ended', () => {
    const t = aggregateEndedTotals([A, G, UNSOLD, NO_CLOSE]);
    expect(t).toMatchObject({ listingsCount: 4, bidsCount: 9, bidUsd: 280, pricedAtEndCount: 2 });
    expect(t.live.cashUsd).toBe(140);
    expect(t.live.sharesByTicker).toEqual([
      { ticker: 'EBAY', shares: 50 / 60 + 40 / 60 },
      { ticker: 'GME', shares: 2.5 },
    ]);
    expect(t.atEnd).toEqual({
      cashUsd: 100,
      sharesByTicker: [
        { ticker: 'EBAY', shares: 1 },
        { ticker: 'GME', shares: 2 },
      ],
    });
  });
});

describe('The Other Half', () => {
  const all = aggregateBrokerage([A, G, B, UNSOLD, C, NO_CLOSE], live, ['GME', 'EBAY']);

  it('marks each stock to its own live price and adds up the profit', () => {
    expect(all.byTicker).toMatchObject([
      { ticker: 'GME', count: 1, shares: 2, costBasis: 50, worthNow: 40, pnl: -10, pnlPct: -20 },
      { ticker: 'EBAY', count: 3, shares: 6, costBasis: 300, worthNow: 360, pnl: 60, pnlPct: 20 },
    ]);
    expect(all.total).toEqual({ costBasis: 350, worthNow: 400, pnl: 50, pnlPct: (50 / 350) * 100 });
  });

  it('leaves out unsold auctions, and counts sold ones with no closing price', () => {
    expect(all.positions).toHaveLength(4);
    expect(all.excludedCount).toBe(1);
  });

  it('groups a stock into one lot per day, newest first', () => {
    const lots = all.byTicker[1]!.lots;
    expect(lots.map((l) => l.items.map((i) => i.itemId))).toEqual([['c'], ['a', 'b']]);
    expect(lots[1]).toMatchObject({ shares: 4, avgPrice: 50, costBasis: 200, worthNow: 240, pnl: 40, pnlPct: 20 });
  });

  it('shows no profit at all when there is no live price', () => {
    const { total, byTicker } = aggregateBrokerage([A], () => 0);
    for (const row of [total, byTicker[0]!, byTicker[0]!.lots[0]!]) {
      expect(row).toMatchObject({ costBasis: 50, worthNow: null, pnl: null, pnlPct: null });
    }
  });
});

describe('value over time', () => {
  const { positions, total } = aggregateBrokerage([C, A, G], live);
  const t = (day: number): number => new Date(`2026-05-${String(day).padStart(2, '0')}T20:00:00`).getTime();
  const bar = (day: number, c: number) => ({ t: t(day), o: c - 1, h: c + 2, l: c - 2, c });
  const EBAY = [bar(6, 40), bar(7, 50), bar(8, 52), bar(9, 55)];
  const GME = [bar(8, 25), bar(9, 24)];

  it('adds each lot on the day it ended and ends at the live value', () => {
    const { points } = buildPerformanceSeries(positions, { EBAY, GME }, live, t(10))!;
    expect(points.map((p) => [p.value, p.cost])).toEqual([
      [50, 50], // 1 EBAY
      [52 + 2 * 25, 100], // + 2 GME
      [3 * 55 + 2 * 24, 200], // + 2 EBAY
      [total.worthNow, total.costBasis],
    ]);
    expect(points.map((p) => p.isLot)).toEqual([true, true, true, false]);
    expect(points[1]!.candle).toEqual({ o: 51 + 2 * 24, h: 54 + 2 * 27, l: 50 + 2 * 23, c: 102 });
    expect(points[3]).toMatchObject({ now: true, candle: null, byTicker: { EBAY: 180, GME: 40 } });
  });

  it('skips days when a held stock has no price yet, instead of valuing it at zero', () => {
    const { points } = buildPerformanceSeries(positions, { EBAY, GME: GME.slice(1) }, live, t(10))!;
    expect(points.map((p) => p.value)).toEqual([50, 213, 220]);
  });

  it('has no live point without a live price, and no chart without history', () => {
    const noLive = buildPerformanceSeries(positions, { EBAY, GME }, () => 0, t(10))!;
    expect(noLive.points.map((p) => p.now)).toEqual([undefined, undefined, undefined]);
    expect(buildPerformanceSeries(positions, null, live, t(10))).toBeNull();
    expect(buildPerformanceSeries(positions, { EBAY: [], GME: [] }, live, t(10))).toBeNull();
  });
});
