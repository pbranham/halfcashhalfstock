// The one place big numbers get formatted for display. Pure functions plus a
// small DOM "fit" helper; no imports, so the server tests load it directly.
//
// Rule: show the full value when it fits; when space is tight, show a compact
// form (1.2K / 100M / 3.4B / 458.51K shares) and keep the full value on
// `title` (tooltip) and behind a tap. A number is never truncated or allowed
// to overflow. Money, share quantities, and plain counts all use this helper.

const usdFull = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });
const intFull = new Intl.NumberFormat('en-US');
const sharesFull = new Intl.NumberFormat('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 });

// Compact formatter for `digits` fraction digits (cached; Intl construction is slow).
const compactCache = new Map();
function compactFormat(currency, digits) {
  const key = `${currency ? 'usd' : 'num'}:${digits}`;
  let f = compactCache.get(key);
  if (!f) {
    f = new Intl.NumberFormat('en-US', {
      notation: 'compact',
      compactDisplay: 'short',
      minimumFractionDigits: 0,
      maximumFractionDigits: digits,
      ...(currency ? { style: 'currency', currency: 'USD' } : {}),
    });
    compactCache.set(key, f);
  }
  return f;
}

// Below this magnitude the full form is always short enough to keep as-is.
const COMPACT_FROM = 1000;

// Full value: $100,000,000.00 / 1,234,567 / 458,505.2728 shares.
export function formatUsdFull(n) {
  return usdFull.format(n);
}
export function formatNumberFull(n, formatter = intFull) {
  return formatter.format(n);
}
export function formatSharesFull(n) {
  return sharesFull.format(n);
}

// Compact value: $100M / $1.23K / 12.5B / 458.51K. Values under 1,000 stay
// as the ordinary full form so $12.34 never becomes "$12" and 14.7438
// shares keep all four decimal places. `fullFormat` overrides the under-1,000
// renderer (share quantities use the 4-decimal formatter).
export function formatCompact(n, { currency = false, digits = 2, forceCompact = false, fullFormat } = {}) {
  if (!Number.isFinite(n)) return String(n);
  if (!forceCompact && Math.abs(n) < COMPACT_FROM) {
    if (fullFormat) return fullFormat.format(n);
    return currency ? usdFull.format(n) : intFull.format(n);
  }
  return compactFormat(currency, digits).format(n);
}
export const formatUsdCompact = (n, digits = 2) => formatCompact(n, { currency: true, digits });
export const formatSharesCompact = (n, digits = 2) => formatCompact(n, { digits, fullFormat: sharesFull });

// Axis labels with automatic scaling: pick the fewest fraction digits that
// show every tick exactly ($0, $50M, $100M — not $50.00M), so a $100,000,000
// axis stays a few characters wide. Small ranges keep ordinary currency.
export function formatAxisTicks(values, { currency = true } = {}) {
  const finite = values.filter(Number.isFinite);
  const peak = finite.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  if (peak < COMPACT_FROM * 10) {
    return values.map((v) => (currency ? usdFull.format(v) : intFull.format(v)));
  }
  // Smallest precision that loses nothing: one more digit would print the same.
  const at = (digits) => values.map((v) => formatCompact(v, { currency, digits, forceCompact: true }));
  for (let digits = 0; digits < 3; digits++) {
    const labels = at(digits);
    if (labels.every((l, i) => l === at(digits + 1)[i])) return labels;
  }
  return values.map((v) => formatCompact(v, { currency, digits: 3, forceCompact: true }));
}

// --- fit-to-space DOM helper -------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// The same fit-num markup as an HTML string, for pages that build innerHTML.
export function fitNumberHtml(full, compact) {
  return `<span class="fit-num" data-full="${esc(full)}" data-compact="${esc(compact)}" data-state="full">${esc(full)}</span>`;
}

// Mark `node` as a number that may need compacting. `full` / `compact` are the
// two renderings; `full` is shown until `fitNumbers` finds it does not fit.
export function setFitNumber(node, full, compact) {
  node.classList.add('fit-num');
  node.dataset.full = full;
  node.dataset.compact = compact;
  node.dataset.state = 'full';
  node.textContent = full;
  node.removeAttribute('title');
  return node;
}

// Show `state` ('full' | 'compact') on a fit-num node. Compact keeps the full
// value on the tooltip / aria-label; no-op when already there.
function applyState(node, state) {
  if (node.dataset.state === state) return;
  node.dataset.state = state;
  node.textContent = state === 'compact' ? node.dataset.compact : node.dataset.full;
  if (state === 'compact') {
    node.title = node.dataset.full;
    node.setAttribute('aria-label', node.dataset.full);
  } else {
    node.removeAttribute('title');
    node.removeAttribute('aria-label');
  }
}

// The visible box a number must stay inside: its nearest clipping ancestor
// (a scrolling/hidden table wrapper, a card) or the viewport.
function clipRight(node) {
  for (let p = node.parentElement; p && p !== document.body; p = p.parentElement) {
    const ox = getComputedStyle(p).overflowX;
    if (ox !== 'visible') return p.getBoundingClientRect().right;
  }
  return document.documentElement.clientWidth;
}

// Decide full vs compact for every .fit-num under `root`: full when it fits on
// one line inside its own box and its clipping container, compact when it
// would overflow either. A node the user tapped open (`data-pinned`) stays
// full and may wrap instead. Three phases (reset, measure, apply) so one
// compacted number cannot change what the others measure.
export function fitNumbers(root = document) {
  const nodes = [...root.querySelectorAll('.fit-num')].filter((n) => n.dataset.compact !== n.dataset.full);
  for (const node of nodes) applyState(node, 'full');
  const tight = nodes.filter(
    (node) =>
      !node.dataset.pinned &&
      (node.scrollWidth > node.clientWidth + 1 || node.getBoundingClientRect().right > clipRight(node) + 1),
  );
  for (const node of tight) applyState(node, 'compact');
}

// Keep numbers fitted as content changes and the window resizes, and let a tap
// toggle compact numbers open to their full value. Call once per page.
export function autoFitNumbers(root = document.body) {
  let queued = false;
  const run = () => {
    queued = false;
    fitNumbers(root);
  };
  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(run);
  };
  new MutationObserver(schedule).observe(root, { childList: true, subtree: true });
  new ResizeObserver(schedule).observe(root);
  window.addEventListener('resize', schedule);
  root.addEventListener('click', (e) => {
    const node = e.target.closest?.('.fit-num');
    if (!node || node.dataset.compact === node.dataset.full) return;
    if (node.dataset.state === 'compact') {
      node.dataset.pinned = '1';
      applyState(node, 'full');
    } else if (node.dataset.pinned) {
      delete node.dataset.pinned;
      schedule();
    }
  });
  schedule();
}
