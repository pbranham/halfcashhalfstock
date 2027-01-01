import { describe, expect, it } from 'vitest';
import { buildChartPointsFromBids, deriveStartingPrice, ebayBidIncrement } from '../public/price-history.js';

// A bid placed at `minute` past noon on the auction day.
const at = (minute: number): string => `2026-05-07T12:${String(minute).padStart(2, '0')}:00.000Z`;

const bid = (bidder: string, minute: number, bidAmountUsd: number, removedMinute?: number) => ({
  bidder,
  bidTime: at(minute),
  bidAmountUsd,
  removedAt: removedMinute === undefined ? null : at(removedMinute),
});

const snapshot = (minute: number, currentPriceUsd: number, currentBidCount: number) => ({
  observedAt: at(minute),
  currentPriceUsd,
  currentBidCount,
});

// The visible price after each bid / retraction event, in time order.
function prices(bids: ReturnType<typeof bid>[], startingPrice: number | null = null): number[] {
  return buildChartPointsFromBids(bids, null, startingPrice).points.map((p) => p.price);
}

describe('ebayBidIncrement', () => {
  it('steps up with the price', () => {
    expect([0.5, 11, 30, 150, 6000].map(ebayBidIncrement)).toEqual([0.05, 0.5, 1, 2.5, 100]);
  });
});

describe('visible auction price', () => {
  it("shows the second-highest max plus one increment, not the leader's hidden max", () => {
    expect(prices([bid('a', 1, 39), bid('b', 2, 11)], 0.99)).toEqual([0.99, 11.5]);
  });

  it("never exceeds the leader's max", () => {
    expect(prices([bid('a', 1, 20), bid('b', 2, 19.75)], 1)).toEqual([1, 20]);
  });

  it('holds a sole bidder at the starting price', () => {
    expect(prices([bid('a', 1, 500)], 0.99)).toEqual([0.99]);
  });

  it('plots nothing for a sole bidder when the starting price is unknown', () => {
    expect(prices([bid('a', 1, 500)])).toEqual([]);
    expect(prices([bid('a', 1, 500), bid('b', 2, 11)])).toEqual([11.5]);
  });

  it('does not drop below the price already reached when a retraction leaves one bidder', () => {
    const bids = [bid('a', 1, 39), bid('b', 2, 11, 3)];
    expect(prices(bids, 0.99)).toEqual([0.99, 11.5, 11.5]);
    expect(buildChartPointsFromBids(bids, null, 0.99).retractionMarkers).toEqual([
      { placedAt: Date.parse(at(2)), retractedAt: Date.parse(at(3)), maxAmount: 11 },
    ]);
  });
});

describe('deriveStartingPrice', () => {
  it('uses the earliest snapshot taken before any bid', () => {
    expect(deriveStartingPrice([snapshot(2, 5, 0), snapshot(1, 0.99, 0)], at(3))).toBe(0.99);
    expect(deriveStartingPrice([snapshot(1, 0.99, 1)], at(3))).toBe(0.99);
  });

  it('is unknown when every snapshot already reflects bidding', () => {
    // An item first tracked after it ended: its one snapshot is the final price.
    expect(deriveStartingPrice([snapshot(30, 355, 17)], at(3))).toBeNull();
    expect(deriveStartingPrice([], at(3))).toBeNull();
  });
});
