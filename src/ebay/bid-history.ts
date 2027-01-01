import type { Pool } from 'pg';
import { getItemBidHistory, highestBidAmount, type BidRecord, type ItemBidHistory } from './trading.js';
import { TtlCache } from '../cache.js';

const BID_HISTORY_TTL_MS = 30_000;
const tradeCache = new TtlCache<ItemBidHistory>();

export interface CachedBidHistory {
  bidCount: number;
  currentPrice: number;
  bids: BidRecord[];
  lastBidTime: string | null;
  lastBidAmount: number | null;
}

export async function fetchBidHistory(
  itemId: string,
  currentBidCount: number,
  devId: string,
  userToken: string,
  db?: Pool | null,
): Promise<CachedBidHistory | null> {
  const saved = db ? await savedBidHistory(db, itemId) : null;
  let history = saved;
  if (saved?.bidCount !== currentBidCount) {
    const fetched = await tradeCache
      .get(`bid-history-${itemId}`, BID_HISTORY_TTL_MS, () => getItemBidHistory(itemId, devId, userToken))
      .catch(() => null);
    // If the API failed or returned nothing useful, keep whatever bid history
    // we have in the DB so the dashboard's "most recent bid" line and per-item
    // lastBidTime keep working.
    if (fetched && (fetched.bids.length > 0 || !saved)) history = fetched;
  }

  if (!history) return null;

  const lastBid = history.bids.length > 0 ? history.bids[history.bids.length - 1] : null;
  return {
    bidCount: history.bidCount,
    currentPrice: history.currentPrice,
    bids: history.bids,
    lastBidTime: lastBid?.bidTime ?? null,
    lastBidAmount: lastBid?.bidAmount ?? null,
  };
}

async function savedBidHistory(pool: Pool, itemId: string): Promise<ItemBidHistory | null> {
  try {
    const result = await pool.query(
      `SELECT bidder, bid_time, bid_amount_usd FROM bids
       WHERE item_id = $1 AND removed_at IS NULL
       ORDER BY bid_time ASC`,
      [itemId],
    );
    if (result.rows.length === 0) return null;
    const bids: BidRecord[] = result.rows.map((row) => ({
      bidder: row.bidder as string,
      bidTime: new Date(row.bid_time as Date).toISOString(),
      bidAmount: parseFloat(row.bid_amount_usd as string),
    }));
    return { itemId, bidCount: bids.length, currentPrice: highestBidAmount(bids), bids };
  } catch {
    return null;
  }
}
