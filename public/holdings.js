// The dashboard's money maths: totals over a set of auctions, and "The Other
// Half" positions, lots, profit and value over time. Pure (no DOM, no imports),
// so app.js draws it and the tests call it directly.

// Sum per-item splits into a cash half + a per-ticker shares breakdown.
// `getSplit(item)` returns the relevant pre-computed HalfSplit (live or
// at-end). Cash/stock dollars are additive (USD); shares are grouped by
// item.valuationTicker because you can't add $EBAY shares to $GME shares. In
// normal mode every item shares one ticker, so sharesByTicker has one entry.
function sumSplitsByTicker(items, getSplit) {
  const byTicker = new Map();
  let cashUsd = 0;
  for (const i of items) {
    const s = getSplit(i);
    if (!s) continue;
    cashUsd += s.cashUsd;
    const t = i.valuationTicker;
    byTicker.set(t, (byTicker.get(t) ?? 0) + s.shares);
  }
  const sharesByTicker = [...byTicker.entries()].map(([ticker, shares]) => ({ ticker, shares }));
  return { cashUsd, sharesByTicker };
}

// Recompute totals from a filtered subset so the on-page numbers reflect the
// active seller filter. Mirrors the server-side composeSnapshot math:
// no-bid items are excluded from the dollar totals (their priceUsd is just
// the starting price, which shouldn't count until someone bids).
export function aggregateActiveTotals(items) {
  const priced = items.filter(
    (i) =>
      i.priceUsd !== null && i.priceUsd !== undefined && (i.bidCount ?? 0) > 0,
  );
  const bidUsd = priced.reduce((sum, i) => sum + i.priceUsd, 0);
  const { cashUsd, sharesByTicker } = sumSplitsByTicker(priced, (i) => i.split);
  return {
    listingsCount: items.length,
    pricedCount: priced.length,
    bidsCount: items.reduce((sum, i) => sum + (i.bidCount ?? 0), 0),
    bidUsd,
    cashUsd,
    sharesByTicker,
  };
}

export function aggregateEndedTotals(items) {
  // No-bid auctions (finalBidCount === 0) didn't actually clear at any real
  // price, so they shouldn't roll into the ended totals.
  const hasBid = (i) => (i.finalBidCount ?? 0) > 0;

  // Live: every USD-priced item with at least one bid contributes at the
  // current stock price (its seller's stock in "By seller" mode).
  const priced = items.filter((i) => i.split !== null && i.split !== undefined && hasBid(i));
  const bidUsd = priced.reduce((sum, i) => sum + i.finalPriceUsd, 0);
  const live = sumSplitsByTicker(priced, (i) => i.split);

  // At end: each item's pre-computed endTimeSplit. Items missing OHLC history
  // (or with no bid) drop out of this aggregate.
  const pricedAtEnd = items.filter(
    (i) => i.endTimeSplit !== null && i.endTimeSplit !== undefined && hasBid(i),
  );
  const atEnd = sumSplitsByTicker(pricedAtEnd, (i) => i.endTimeSplit);

  return {
    listingsCount: items.length,
    bidsCount: items.reduce((sum, i) => sum + (i.finalBidCount ?? 0), 0),
    bidUsd,
    live,
    atEnd,
    pricedAtEndCount: pricedAtEnd.length,
  };
}

// --- The Other Half ---
// The site's core hypothetical, resolved: if every winning buyer had really
// paid half in stock at the close-of-auction price, here's how that other
// half is doing today. Pure transform of data already on the snapshot — each
// sold item's endTimeSplit (shares + stock-half dollars at its end-time
// close) marked to the live price. One POSITION per stock, made of LOTS
// grouped by the day auctions ended (tax-lot style), each lot funded by the
// auction items whose thumbnails sit beneath it.
// `priceForTicker(ticker)` returns the live price for a stock. In normal mode
// every position resolves the same price; in "By seller" mode each marks to
// its own stock. Cost basis / worth / P&L roll up in USD (additive across
// stocks); shares stay grouped by ticker.
// Attach costBasis / worthNow / pnl / pnlPct to a base object. worthNow null
// (price feed down) makes pnl/pnlPct null too.
function withPnl(base, costBasis, worthNow) {
  const pnl = worthNow !== null ? worthNow - costBasis : null;
  return {
    ...base,
    costBasis,
    worthNow,
    pnl,
    pnlPct: worthNow !== null && costBasis > 0 ? (pnl / costBasis) * 100 : null,
  };
}

// Builds the brokerage view-model. `priceForTicker(ticker)` gives a stock's
// live price; `tickerOrder` (e.g. the snapshot's stock symbols) fixes the row
// order of the per-stock table so it stays stable regardless of the sort pill.
// Positions preserve INPUT order, so callers sort `endedItems` (by the page's
// Sort pill) first. USD figures (cost/worth/P&L) roll up both per-stock and as
// a composite total; shares stay per-stock (you can't add $EBAY to $GME
// shares).
export function aggregateBrokerage(endedItems, priceForTicker, tickerOrder = []) {
  const sold = endedItems.filter((i) => (i.finalBidCount ?? 0) > 0);
  const positions = sold
    .filter((i) => i.endTimeSplit && Number.isFinite(i.endTimeSplit.shares))
    .map((i) => {
      const ticker = i.valuationTicker;
      const livePrice = priceForTicker(ticker);
      const shares = i.endTimeSplit.shares;
      const costBasis = i.endTimeSplit.stockUsd;
      const worthNow = livePrice > 0 ? shares * livePrice : null;
      return {
        itemId: i.itemId,
        title: i.title,
        imageUrl: i.imageUrl,
        endedAt: i.endedAt,
        ticker,
        sellerId: i.sellerId,
        shares,
        closePrice: i.endTimePriceUsd,
        costBasis,
        worthNow,
        pnl: worthNow !== null ? worthNow - costBasis : null,
      };
    });

  // Per-stock rollup. A missing live price counts as 0 worth so one down
  // stock doesn't blank the row (matches the composite total below).
  const groups = new Map();
  for (const p of positions) {
    let g = groups.get(p.ticker);
    if (!g) {
      g = { ticker: p.ticker, shares: 0, costBasis: 0, worthNow: 0, anyWorth: false, count: 0 };
      groups.set(p.ticker, g);
    }
    g.shares += p.shares;
    g.costBasis += p.costBasis;
    g.count += 1;
    if (p.worthNow !== null) {
      g.worthNow += p.worthNow;
      g.anyWorth = true;
    }
  }
  const rank = (t) => {
    const i = tickerOrder.indexOf(t);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const byTicker = [...groups.values()]
    .sort((a, b) => rank(a.ticker) - rank(b.ticker))
    .map((g) => {
      const ps = positions.filter((p) => p.ticker === g.ticker);
      const sellers = [...new Set(ps.map((p) => p.sellerId).filter(Boolean))];
      return withPnl(
        { ticker: g.ticker, count: g.count, shares: g.shares, sellers, lots: buildLots(ps) },
        g.costBasis,
        g.anyWorth ? g.worthNow : null,
      );
    });

  const costBasis = positions.reduce((sum, p) => sum + p.costBasis, 0);
  const anyWorth = positions.some((p) => p.worthNow !== null);
  const worthNow = anyWorth ? positions.reduce((sum, p) => sum + (p.worthNow ?? 0), 0) : null;

  return {
    positions,
    excludedCount: sold.length - positions.length,
    byTicker,
    total: withPnl({}, costBasis, worthNow),
  };
}

// Group a stock's positions into LOTS by the local day the auction ended
// (tax-lot style). Each lot sums shares/cost/worth across that day's items and
// keeps their {itemId, imageUrl, title} for the thumbnail strip. Most-recent
// day first, so the position reads newest → oldest.
function buildLots(positions) {
  const byDay = new Map();
  for (const p of positions) {
    const d = new Date(p.endedAt);
    const dayMs = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    let lot = byDay.get(dayMs);
    if (!lot) {
      lot = { dayMs, shares: 0, costBasis: 0, worthNow: 0, anyWorth: false, items: [] };
      byDay.set(dayMs, lot);
    }
    lot.shares += p.shares;
    lot.costBasis += p.costBasis;
    if (p.worthNow !== null) {
      lot.worthNow += p.worthNow;
      lot.anyWorth = true;
    }
    lot.items.push({ itemId: p.itemId, imageUrl: p.imageUrl, title: p.title });
  }
  return [...byDay.values()]
    .sort((a, b) => b.dayMs - a.dayMs)
    .map((lot) =>
      withPnl(
        {
          dayMs: lot.dayMs,
          shares: lot.shares,
          avgPrice: lot.shares > 0 ? lot.costBasis / lot.shares : null,
          items: lot.items,
        },
        lot.costBasis,
        lot.anyWorth ? lot.worthNow : null,
      ),
    );
}

// Reconstruct the portfolio over time. For each day since the earliest lot:
// per-stock value (active shares × that stock's close), the total, cost basis,
// and a composite portfolio OHLC candle (shares-weighted combine of the
// stocks' daily bars — high/low are approximations since the stocks' intraday
// extremes don't co-occur). A final live point (no candle) ties the last value
// to "worth today". Returns null when there isn't enough history (≥2 points).
export function buildPerformanceSeries(positions, history, priceForTicker, nowMs) {
  if (!history) return null;
  const lots = positions
    .filter((p) => Array.isArray(history[p.ticker]) && history[p.ticker].length > 0)
    .map((p) => ({ t: Date.parse(p.endedAt), ticker: p.ticker, shares: p.shares, cost: p.costBasis }))
    .filter((a) => Number.isFinite(a.t))
    .sort((a, b) => a.t - b.t);
  if (lots.length === 0) return null;
  const firstT = lots[0].t;
  const tickers = [...new Set(lots.map((a) => a.ticker))];
  const grid = [...new Set(tickers.flatMap((tk) => history[tk].map((c) => c.t)))]
    .filter((t) => t >= firstT)
    .sort((a, b) => a - b);

  // Pointer sweep: bar[tk] = the most recent daily bar at or before `t`.
  const ptr = {};
  const bar = {};
  for (const tk of tickers) {
    ptr[tk] = 0;
    bar[tk] = null;
  }
  const advanceTo = (t) => {
    for (const tk of tickers) {
      const arr = history[tk];
      while (ptr[tk] < arr.length && arr[ptr[tk]].t <= t) {
        bar[tk] = arr[ptr[tk]];
        ptr[tk] += 1;
      }
    }
  };

  // What the lots ending at or before `t` add up to: total cost, and shares +
  // cost per ticker.
  const heldAt = (t) => {
    const shares = {};
    const costByTicker = {};
    let cost = 0;
    for (const a of lots) {
      if (a.t > t) break; // sorted; nothing later contributes yet
      cost += a.cost;
      shares[a.ticker] = (shares[a.ticker] ?? 0) + a.shares;
      costByTicker[a.ticker] = (costByTicker[a.ticker] ?? 0) + a.cost;
    }
    return { shares, costByTicker, cost };
  };

  const points = [];
  let prevCost = -1;
  for (const t of grid) {
    advanceTo(t);
    const { shares, costByTicker, cost } = heldAt(t);
    const byTicker = {};
    const closeByTicker = {};
    let value = 0;
    let o = 0;
    let h = 0;
    let l = 0;
    let c = 0;
    let ok = true;
    for (const tk of tickers) {
      const sh = shares[tk] ?? 0;
      const b = bar[tk];
      closeByTicker[tk] = b ? b.c : null;
      if (sh === 0) {
        byTicker[tk] = 0;
        continue;
      }
      if (!b) {
        ok = false; // history doesn't reach this day for a held stock yet
        break;
      }
      byTicker[tk] = sh * b.c;
      value += sh * b.c;
      o += sh * b.o;
      h += sh * b.h;
      l += sh * b.l;
      c += sh * b.c;
    }
    if (!ok) continue;
    points.push({
      t,
      value,
      cost,
      byTicker,
      costByTicker,
      closeByTicker,
      candle: { o, h, l, c },
      isLot: prevCost < 0 ? true : cost > prevCost + 1e-9,
    });
    prevCost = cost;
  }

  // Final live point (line/area only; no candle) — matches "worth today".
  const nowBy = {};
  const nowCloseBy = {};
  const { shares: nowShares, costByTicker: nowCostBy, cost: nowCost } = heldAt(Infinity);
  let nowValue = 0;
  let nowOk = true;
  for (const tk of tickers) {
    const sh = nowShares[tk] ?? 0;
    const lp = priceForTicker(tk);
    if (sh > 0 && !(lp > 0)) {
      nowOk = false;
      break;
    }
    nowBy[tk] = sh * (lp > 0 ? lp : 0);
    nowCloseBy[tk] = lp > 0 ? lp : null;
    nowValue += nowBy[tk];
  }
  if (nowOk && (points.length === 0 || nowMs > points[points.length - 1].t)) {
    points.push({
      t: nowMs,
      value: nowValue,
      cost: nowCost,
      byTicker: nowBy,
      costByTicker: nowCostBy,
      closeByTicker: nowCloseBy,
      candle: null,
      isLot: false,
      now: true,
    });
  }

  return points.length >= 2 ? { points, tickers } : null;
}
