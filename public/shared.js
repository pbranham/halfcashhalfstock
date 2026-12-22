// Helpers every page (dashboard, item audit, admin) shares. One home each —
// pages import what they need instead of keeping their own copies.

import {
  fitNumberHtml,
  formatCompact,
  formatNumberFull,
  formatSharesCompact,
  formatSharesFull,
  formatUsdCompact,
  setFitNumber,
} from '/number-format.js';

// localStorage key holding the admin bearer token (set on /admin, read by
// the item page's admin tools).
export const ADMIN_TOKEN_KEY = 'hchs.admin.token';

// Build an element: `props.class` sets className; link/image/aria-* props
// go through setAttribute; anything else is assigned as a property. String
// children become text nodes; null/undefined children are skipped.
export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'href' || k === 'target' || k === 'rel' || k === 'src' || k === 'alt' || k === 'loading' || k === 'title' || k.startsWith('aria-')) {
      node.setAttribute(k, v);
    } else {
      node[k] = v;
    }
  }
  for (const c of children) {
    if (c == null) continue;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

// Escape text for interpolation into innerHTML.
export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// A persisted choice from a fixed set: the stored value when it's one of
// `allowed`, otherwise `fallback`.
export function loadChoice(key, allowed, fallback) {
  const stored = localStorage.getItem(key);
  return allowed.includes(stored) ? stored : fallback;
}

// Persist `value` under `key` when it's one of `allowed`.
export function saveChoice(key, allowed, value) {
  if (allowed.includes(value)) localStorage.setItem(key, value);
}

// Upgrade an eBay image URL to a larger render (see upgradeEbayImageUrl on
// the server). Applied at render so even listings persisted with a small
// thumbnail URL (e.g. ended rows fetched before the server-side upgrade
// landed) display crisply. Non-eBay URLs pass through unchanged.
export function hiResImg(url, size = 1600) {
  if (!url || !/(^|\.)ebayimg\.com\//.test(url)) return url;
  return url.replace(/\/s-l\d+(\.\w+)/i, `/s-l${size}$1`);
}

// The eBay listing page for an item id (Browse `v1|<numeric>|0` or numeric).
export function ebayItemUrl(itemId) {
  if (!itemId) return 'https://www.ebay.com/';
  const parts = String(itemId).split('|');
  const legacyNumber = parts.length >= 2 && parts[1] ? parts[1] : itemId;
  return `https://www.ebay.com/itm/${encodeURIComponent(legacyNumber)}`;
}

// For ended auctions, append eBay's no-redirect parameter (nordt=true) so the
// original ended listing is shown instead of redirecting to "similar items".
// eBay only redirects ended listings that are linked to a catalog/product page
// (e.g. mass-market goods); nordt=true suppresses that. orig_cvip=true is kept
// as a harmless legacy hint.
export function endedEbayUrl(itemWebUrl, itemId) {
  const base = itemWebUrl || ebayItemUrl(itemId);
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}nordt=true&orig_cvip=true`;
}

// "1 bid" / "3 bids": the count with the word, pluralised with an "s".
export function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// POST one admin maintenance action (`body.action`) to the single admin
// endpoint with the bearer token. Returns the fetch Response.
export function postAdminAction(token, body) {
  return fetch('/api/admin/cleanup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

// Durations in milliseconds (one home: constants.js, also read by the server).
export { MINUTE_MS, HOUR_MS, DAY_MS } from '/constants.js';

// US dollars in the visitor's locale — the one money formatter every page uses.
const usdFormat = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });
export function formatUsd(n) {
  return usdFormat.format(n);
}
// Same, but `dash` (default "—") when there is no amount.
export function formatUsdOrDash(n, dash = '—') {
  return n === null || n === undefined ? dash : formatUsd(n);
}

// A date as the short "May 14" form (viewer's locale).
export function shortDate(when) {
  return new Date(when).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// Big-number display (compact K/M/B, axis scaling, fit-to-space): one home,
// number-format.js. Re-exported so pages import it alongside the other helpers.
export {
  formatCompact,
  formatUsdCompact,
  formatSharesFull,
  formatSharesCompact,
  formatNumberFull,
  formatAxisTicks,
  setFitNumber,
  fitNumbers,
  autoFitNumbers,
} from '/number-format.js';

// A dollar amount as an element that shows in full and drops to compact
// ($100,000,000.00 → $100M, full value on hover/tap) only when it won't fit.
export function usdNode(n, tag = 'span') {
  const node = document.createElement(tag);
  return setFitNumber(node, formatUsd(n), formatUsdCompact(n));
}
export function usdNodeOrDash(n, dash = '—') {
  return n === null || n === undefined ? document.createTextNode(dash) : usdNode(n);
}

// Share quantities (always four decimal places in full: 458,505.2728 → 458.51K).
export function sharesNode(n, tag = 'span') {
  const node = document.createElement(tag);
  return setFitNumber(node, formatSharesFull(n), formatSharesCompact(n));
}

// Plain counts (listings, bids): 1,234,567 → 1.23M, same fit/hover/tap rule.
export function intNode(n, tag = 'span') {
  const node = document.createElement(tag);
  return setFitNumber(node, formatNumberFull(n), formatCompact(n));
}

// The same as an HTML string (for innerHTML templates), and its dash-for-null twin.
export function usdFitHtml(n) {
  return fitNumberHtml(formatUsd(n), formatUsdCompact(n));
}
export function usdFitHtmlOrDash(n, dash = '—') {
  return n === null || n === undefined ? dash : usdFitHtml(n);
}
export function intFitHtml(n) {
  return fitNumberHtml(formatNumberFull(n), formatCompact(n));
}
export function intFitHtmlOrDash(n, dash = '—') {
  return n === null || n === undefined ? dash : intFitHtml(n);
}
