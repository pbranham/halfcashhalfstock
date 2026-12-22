import { describe, expect, it } from 'vitest';
import {
  fitNumberHtml,
  formatAxisTicks,
  formatCompact,
  formatSharesCompact,
  formatSharesFull,
  formatUsdCompact,
} from '../public/number-format.js';

describe('formatCompact', () => {
  it('compacts big dollar amounts to K/M/B', () => {
    expect(formatUsdCompact(100_000_000)).toBe('$100M');
    expect(formatUsdCompact(1_234_567)).toBe('$1.23M');
    expect(formatUsdCompact(2_500_000_000)).toBe('$2.5B');
    expect(formatUsdCompact(12_500)).toBe('$12.5K');
  });

  it('compacts share counts and keeps small values exact', () => {
    expect(formatCompact(3_400_000_000)).toBe('3.4B');
    expect(formatCompact(999)).toBe('999');
    expect(formatUsdCompact(12.34)).toBe('$12.34');
    expect(formatUsdCompact(-100_000_000)).toBe('-$100M');
  });

  it('formats share quantities to four decimals, compacting only at 1,000+', () => {
    expect(formatSharesFull(458_505.2728)).toBe('458,505.2728');
    expect(formatSharesCompact(458_505.2728)).toBe('458.51K');
    expect(formatSharesCompact(1_200_000)).toBe('1.2M');
    expect(formatSharesFull(14.7438)).toBe('14.7438');
    expect(formatSharesCompact(14.7438)).toBe('14.7438');
    expect(formatSharesCompact(999.1234)).toBe('999.1234');
  });

  it('never throws on non-finite input', () => {
    expect(formatCompact(Number.NaN)).toBe('NaN');
  });
});

describe('formatAxisTicks', () => {
  it('scales big axes down to a few characters', () => {
    expect(formatAxisTicks([0, 50_000_000, 100_000_000])).toEqual(['$0', '$50M', '$100M']);
  });

  it('adds just enough precision to keep ticks distinct', () => {
    const labels = formatAxisTicks([1_000_000, 1_250_000, 1_500_000]);
    expect(new Set(labels).size).toBe(3);
    expect(labels[1]).toBe('$1.25M');
  });

  it('keeps ordinary currency for small ranges', () => {
    expect(formatAxisTicks([5, 7.5, 10])).toEqual(['$5.00', '$7.50', '$10.00']);
  });

  it('supports non-currency axes', () => {
    expect(formatAxisTicks([0, 5_000_000, 10_000_000], { currency: false })).toEqual(['0', '5M', '10M']);
  });
});

describe('fitNumberHtml', () => {
  it('carries both renderings and escapes them', () => {
    const html = fitNumberHtml('$100,000,000.00', '$100M');
    expect(html).toContain('data-full="$100,000,000.00"');
    expect(html).toContain('data-compact="$100M"');
    expect(html).toContain('class="fit-num"');
    expect(fitNumberHtml('<b>', 'x')).not.toContain('<b>');
  });
});

// The pages must route big numbers through the shared helper (reverting a
// page to ad-hoc formatting would bring back overflow on narrow screens).
describe('pages use the shared number helper', async () => {
  const { readFile } = await import('node:fs/promises');
  const read = (f: string) => readFile(new URL(`../public/${f}`, import.meta.url), 'utf8');

  it('dashboard fits numbers and scales its chart axis', async () => {
    const app = await read('app.js');
    expect(app).toContain('autoFitNumbers()');
    expect(app).toContain('formatAxisTicks(');
    expect(app).toContain('usdNode(');
    expect(app).toContain('sharesNode(');
    expect(app).toContain('intNode(');
    // Share quantities must not go back to the old per-site formatters
    // (4-sig-digit rounding, or full 4dp with no K/M/B compact form).
    expect(app).not.toContain('sharesCompact');
    expect(app).not.toMatch(/new Intl\.NumberFormat\('en-US', \{ minimumFractionDigits: 4/);
  });

  it('item history fits numbers and scales its chart axis', async () => {
    const item = await read('item.js');
    expect(item).toContain('autoFitNumbers()');
    expect(item).toContain('formatAxisTicks(yTickValues)');
    expect(item).toContain('usdFitHtmlOrDash(');
    expect(item).toContain('intFitHtmlOrDash(');
  });

  it('narrow screens keep a two-column stat grid so numbers can compact', async () => {
    const css = await read('style.css');
    const itemCss = await read('item.css');
    expect(css).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
    expect(itemCss).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
    expect(css).toContain('.fit-num-with-unit .fit-num[data-state=\'compact\']');
  });
});
