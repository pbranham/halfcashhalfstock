// The item page's price history: what the auction's visible price was over
// time, reconstructed from bids and listing snapshots. Pure (no DOM, no
// imports), so item.js draws it and the tests call it directly.

// eBay's bid-increment table (USD). Returns the increment applied when
// raising a current bid to outbid a proxy at the given amount.
// See https://www.ebay.com/help/buying/bidding/automatic-bidding
const EBAY_BID_INCREMENTS = [
  [0, 0.05],
  [0.99, 0.25],
  [4.99, 0.50],
  [24.99, 1.00],
  [99.99, 2.50],
  [249.99, 5.00],
  [499.99, 10.00],
  [999.99, 25.00],
  [2499.99, 50.00],
  [4999.99, 100.00],
];
export function ebayBidIncrement(amount) {
  let increment = 0.05;
  for (const [threshold, inc] of EBAY_BID_INCREMENTS) {
    if (amount > threshold) increment = inc;
  }
  return increment;
}

// Reconstruct the auction's visible current price over time from the active
// max-bids in the database. The price displayed on eBay's listing page at
// any moment is determined by the SECOND-highest max bid plus one
// increment, capped at the highest max — NOT the highest max itself
// (which is held in reserve by the proxy bidding system).
//
// Worked example: leader has hidden max $39. Someone bids $11. Visible
// jumps to $11.50 ($11 + 50¢ increment), not to $39. eBay's bid-history
// page emits a "proxy bid" row at that $11.50 amount for the leader; we
// derive the same number ourselves so we don't need to store those rows.
//
// Retracted bids: at the retraction timestamp we remove that bid from the
// pool and recompute. If the retracted bidder was the leader, the visible
// price typically drops to the new second-highest + increment.
// The auction's starting price (floor) — the price a sole bidder wins at,
// before any competition reveals itself. Only two kinds of snapshot can
// honestly anchor it: one observed with zero bids, or one observed before
// the first bid was placed (the price cannot have moved yet). Anything
// later reflects bidding, and for items we only started tracking after
// they ended (pasted historicals), the earliest snapshot IS the final
// price — using it as the floor was the bug this guard fixes. Returns
// null when no honest anchor exists; callers must treat that as
// "starting price unknown", never substitute another number.
export function deriveStartingPrice(snapshots, firstBidTime = null) {
  if (!snapshots || snapshots.length === 0) return null;
  const firstBidMs = firstBidTime ? new Date(firstBidTime).getTime() : NaN;
  const candidates = snapshots.filter((s) => {
    if (Number(s.currentBidCount) === 0) return true;
    const t = new Date(s.observedAt).getTime();
    return Number.isFinite(firstBidMs) && t < firstBidMs;
  });
  if (candidates.length === 0) return null;
  candidates.sort(
    (a, b) => new Date(a.observedAt).getTime() - new Date(b.observedAt).getTime(),
  );
  const p = Number(candidates[0].currentPriceUsd);
  return Number.isFinite(p) && p > 0 ? p : null;
}

export function buildChartPointsFromBids(bids, listing, startingPrice = null) {
  if (!bids || bids.length === 0) return { points: [], maxDots: [], retractionMarkers: [] };

  const events = [];
  for (const bid of bids) {
    events.push({
      time: new Date(bid.bidTime).getTime(),
      type: 'place',
      bidder: bid.bidder,
      amount: bid.bidAmountUsd,
      placedAt: bid.bidTime,
    });
    if (bid.removedAt) {
      events.push({
        time: new Date(bid.removedAt).getTime(),
        type: 'remove',
        bidder: bid.bidder,
        amount: bid.bidAmountUsd,
        placedAt: bid.bidTime,
      });
    }
  }
  events.sort((a, b) => a.time - b.time);

  // Track all currently-active max bids grouped by bidder. A single bidder
  // can have multiple active bids if they raised their max multiple times;
  // their "effective max" is the highest active amount among them.
  const bidderBids = new Map();
  const points = [];
  // Max dots: hollow markers stacked at the current leader's placement
  // timestamp, one per distinct defensive proxy level their max was
  // forced to. Visualizes "how hard this max defended" — a tall stack
  // means many escalations against rising competition; a single dot
  // means immediately outbid. This mirrors what eBay's bid-history page
  // shows publicly (every proxy row is timestamped at the original
  // max-placement time). Dots tied to a specifically-retracted placement
  // get tagged so the renderer can fade them.
  const maxDots = [];
  let lastLeader = null;
  let lastLeaderPlacedAt = null;
  let lastVisible = NaN;

  // Index of bids that ended up retracted, keyed by "<bidder>|<bidTimeISO>"
  // so we can tag any defense dot whose owning placement got pulled.
  const retractedPlacementKeys = new Set();
  for (const bid of bids) {
    if (bid.removedAt) retractedPlacementKeys.add(`${bid.bidder}|${bid.bidTime}`);
  }

  for (const event of events) {
    const list = bidderBids.get(event.bidder) ?? [];
    if (event.type === 'place') {
      list.push({ amount: event.amount, placedAt: event.placedAt });
      bidderBids.set(event.bidder, list);
    } else {
      const idx = list.findIndex((b) => b.amount === event.amount && b.placedAt === event.placedAt);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) bidderBids.delete(event.bidder);
      else bidderBids.set(event.bidder, list);
    }

    let activeCount = 0;
    const maxes = [];
    for (const [bidder, items] of bidderBids) {
      activeCount += items.length;
      const top = items.reduce((acc, b) => (b.amount > acc.amount ? b : acc));
      maxes.push({ bidder, amount: top.amount, placedAt: top.placedAt });
    }
    maxes.sort((a, b) => b.amount - a.amount);

    let visiblePrice = 0;
    let leaderPlacedAt = null;
    if (maxes.length === 1) {
      // A sole active bidder is winning at the FLOOR (the starting price),
      // not their hidden max — eBay never reveals the max while it's
      // unchallenged. Never drop below where the price already climbed
      // (covers a retraction leaving one bidder), and never exceed that
      // bidder's own max. When NO honest floor exists (no usable snapshot
      // AND no price established yet), the visible price is simply
      // unknowable — plotting the max would leak it, plotting anything
      // else would be invention. Emit a gap (null) instead; the line
      // starts once a second bidder makes the price observable.
      const sole = maxes[0];
      leaderPlacedAt = sole.placedAt;
      if (Number.isFinite(lastVisible)) {
        visiblePrice = Math.min(Math.max(startingPrice ?? 0, lastVisible), sole.amount);
      } else if (startingPrice !== null) {
        visiblePrice = Math.min(startingPrice, sole.amount);
      } else {
        visiblePrice = null;
      }
    } else if (maxes.length >= 2) {
      const [highest, second] = maxes;
      visiblePrice = Math.min(highest.amount, second.amount + ebayBidIncrement(second.amount));
      leaderPlacedAt = highest.placedAt;
    }

    const leader = maxes[0]?.bidder ?? null;
    if (
      visiblePrice !== null &&
      leader &&
      leaderPlacedAt &&
      (leader !== lastLeader ||
        leaderPlacedAt !== lastLeaderPlacedAt ||
        visiblePrice !== lastVisible)
    ) {
      const retracted = retractedPlacementKeys.has(`${leader}|${leaderPlacedAt}`);
      maxDots.push({ t: new Date(leaderPlacedAt).getTime(), price: visiblePrice, retracted });
    }
    lastLeader = leader;
    lastLeaderPlacedAt = leaderPlacedAt;
    if (visiblePrice !== null) {
      lastVisible = visiblePrice;
      points.push({ t: event.time, price: visiblePrice, count: activeCount });
    }
  }

  // Retraction markers: one per retracted bid. The renderer draws a
  // dashed line at the bid's max amount from placement to retraction,
  // a hollow placement circle on the left, and an × on the right.
  // eBay's retraction table publicly discloses the retracted max
  // amount, so showing it at this level reveals nothing extra.
  const retractionMarkers = bids
    .filter((b) => b.removedAt)
    .map((b) => ({
      placedAt: new Date(b.bidTime).getTime(),
      retractedAt: new Date(b.removedAt).getTime(),
      maxAmount: b.bidAmountUsd,
    }));

  // Bridge to live state: if the listing's current price disagrees with our
  // last reconstructed point (e.g. a fresh bid landed between our last
  // import and now), append a "now" point so the chart catches up.
  if (listing && points.length > 0) {
    const last = points[points.length - 1];
    if (last.price !== listing.currentPriceUsd || last.count !== listing.currentBidCount) {
      points.push({ t: Date.now(), price: listing.currentPriceUsd, count: listing.currentBidCount });
    }
  }
  return { points, maxDots, retractionMarkers };
}
