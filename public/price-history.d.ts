export interface HistoryBid {
  bidder: string;
  bidTime: string;
  bidAmountUsd: number;
  removedAt?: string | null;
}
export interface HistorySnapshot {
  observedAt: string;
  currentPriceUsd: number;
  currentBidCount: number;
}
export function ebayBidIncrement(amount: number): number;
export function deriveStartingPrice(snapshots: HistorySnapshot[] | null, firstBidTime?: string | null): number | null;
export function buildChartPointsFromBids(
  bids: HistoryBid[],
  listing: { currentPriceUsd: number; currentBidCount: number } | null,
  startingPrice?: number | null,
): {
  points: { t: number; price: number; count: number }[];
  maxDots: { t: number; price: number; retracted: boolean }[];
  retractionMarkers: { placedAt: number; retractedAt: number; maxAmount: number }[];
};
