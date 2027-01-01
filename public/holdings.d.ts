interface Split {
  cashUsd: number;
  stockUsd: number;
  shares: number;
}
interface SharesOfTicker {
  ticker: string;
  shares: number;
}
interface Pnl {
  costBasis: number;
  worthNow: number | null;
  pnl: number | null;
  pnlPct: number | null;
}
interface ActiveItem {
  valuationTicker: string;
  priceUsd: number | null;
  bidCount: number | null;
  split: Split | null;
}
interface EndedItem {
  itemId: string;
  title: string;
  imageUrl: string | null;
  sellerId: string;
  endedAt: string;
  valuationTicker: string;
  finalPriceUsd: number | null;
  finalBidCount: number | null;
  split: Split | null;
  endTimePriceUsd: number | null;
  endTimeSplit: Split | null;
}
interface Position {
  ticker: string;
  endedAt: string;
  shares: number;
  costBasis: number;
}
interface Lot extends Pnl {
  dayMs: number;
  shares: number;
  avgPrice: number | null;
  items: { itemId: string; imageUrl: string | null; title: string }[];
}
type PriceForTicker = (ticker: string) => number;

export function aggregateActiveTotals(items: ActiveItem[]): {
  listingsCount: number;
  pricedCount: number;
  bidsCount: number;
  bidUsd: number;
  cashUsd: number;
  sharesByTicker: SharesOfTicker[];
};
export function aggregateEndedTotals(items: EndedItem[]): {
  listingsCount: number;
  bidsCount: number;
  bidUsd: number;
  live: { cashUsd: number; sharesByTicker: SharesOfTicker[] };
  atEnd: { cashUsd: number; sharesByTicker: SharesOfTicker[] };
  pricedAtEndCount: number;
};
export function aggregateBrokerage(
  endedItems: EndedItem[],
  priceForTicker: PriceForTicker,
  tickerOrder?: string[],
): {
  positions: Position[];
  excludedCount: number;
  byTicker: (Pnl & { ticker: string; count: number; shares: number; sellers: string[]; lots: Lot[] })[];
  total: Pnl;
};
export function buildPerformanceSeries(
  positions: Position[],
  history: Record<string, { t: number; o: number; h: number; l: number; c: number }[]> | null,
  priceForTicker: PriceForTicker,
  nowMs: number,
): {
  tickers: string[];
  points: {
    t: number;
    value: number;
    cost: number;
    byTicker: Record<string, number>;
    candle: { o: number; h: number; l: number; c: number } | null;
    isLot: boolean;
    now?: true;
  }[];
} | null;
