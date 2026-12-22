import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  hasEbayCredentials,
  hasEbayTradingCredentials,
  loadConfig,
  mixedValuationTickers,
  resolveEbayTradingUserToken,
  resolveSellerTicker,
} from '../src/config.js';

// Run `fn` with a temp token file holding `json`; the file is removed after.
function withTokenFile(json: unknown, fn: (tokenFile: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), 'hchs-config-'));
  try {
    const tokenFile = path.join(dir, 'token.json');
    writeFileSync(tokenFile, JSON.stringify(json), 'utf8');
    fn(tokenFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('loadConfig', () => {
  it('applies defaults when only minimal env is provided', () => {
    const cfg = loadConfig({});
    expect(cfg.sellerIds).toEqual(['boilerpaulie', 'ryan_5050', 'gamestop']);
    expect(cfg.rateLimitDeferSellerIds).toEqual(['boilerpaulie', 'ryan_5050']);
    expect(cfg.EBAY_RATE_LIMIT_DEFER_MS).toBe(15 * 60 * 1000);
    expect(cfg.EBAY_MARKETPLACE_ID).toBe('EBAY_US');
    expect(cfg.STOCK_SYMBOL).toBe('EBAY');
    expect(cfg.PORT).toBe(3000);
    expect(cfg.LOG_LEVEL).toBe('info');
  });

  it('parses EBAY_SELLER_IDS as a comma-separated list with whitespace tolerance', () => {
    const cfg = loadConfig({ EBAY_SELLER_IDS: 'alice, bob ,carol' });
    expect(cfg.sellerIds).toEqual(['alice', 'bob', 'carol']);
  });

  it('de-duplicates seller ids while preserving order', () => {
    const cfg = loadConfig({ EBAY_SELLER_IDS: 'a,b,a,c,b' });
    expect(cfg.sellerIds).toEqual(['a', 'b', 'c']);
  });

  it('falls back to legacy EBAY_SELLER_ID when EBAY_SELLER_IDS is unset', () => {
    const cfg = loadConfig({ EBAY_SELLER_ID: 'only_old' });
    expect(cfg.sellerIds).toEqual(['only_old']);
  });

  it('prefers EBAY_SELLER_IDS over the legacy EBAY_SELLER_ID when both are set', () => {
    const cfg = loadConfig({ EBAY_SELLER_IDS: 'a,b', EBAY_SELLER_ID: 'legacy' });
    expect(cfg.sellerIds).toEqual(['a', 'b']);
  });

  it('rejects invalid seller ids', () => {
    expect(() => loadConfig({ EBAY_SELLER_IDS: 'ok,not ok' })).toThrow(/Invalid seller id/);
    expect(() => loadConfig({ EBAY_SELLER_IDS: 'bad;chars' })).toThrow(/Invalid seller id/);
  });

  it('rejects an empty seller list', () => {
    expect(() => loadConfig({ EBAY_SELLER_IDS: ', , ' })).toThrow(/empty list/);
  });

  it('defaults the seller→ticker pairing (boilerpaulie→GME, ryan_5050 and gamestop→EBAY)', () => {
    const cfg = loadConfig({});
    expect(resolveSellerTicker(cfg, 'boilerpaulie')).toBe('GME');
    expect(resolveSellerTicker(cfg, 'ryan_5050')).toBe('EBAY');
    expect(resolveSellerTicker(cfg, 'gamestop')).toBe('EBAY');
    // Unknown seller falls back to the site default stock.
    expect(resolveSellerTicker(cfg, 'someone_else')).toBe('EBAY');
  });

  it('parses EBAY_RATE_LIMIT_DEFER_SELLERS and treats none as an empty list', () => {
    expect(loadConfig({ EBAY_RATE_LIMIT_DEFER_SELLERS: 'alice, bob' }).rateLimitDeferSellerIds).toEqual([
      'alice',
      'bob',
    ]);
    expect(loadConfig({ EBAY_RATE_LIMIT_DEFER_SELLERS: 'none' }).rateLimitDeferSellerIds).toEqual([]);
    expect(() => loadConfig({ EBAY_RATE_LIMIT_DEFER_SELLERS: 'bad;id' })).toThrow(
      /Invalid seller id in EBAY_RATE_LIMIT_DEFER_SELLERS/,
    );
  });

  it('lists distinct mixed-valuation tickers, default stock first', () => {
    expect(mixedValuationTickers(loadConfig({}))).toEqual(['EBAY', 'GME']);
  });

  it('parses and validates EBAY_SELLER_TICKERS overrides', () => {
    const cfg = loadConfig({ EBAY_SELLER_TICKERS: 'alice:tsla, bob:NVDA' });
    expect(resolveSellerTicker(cfg, 'alice')).toBe('TSLA');
    expect(resolveSellerTicker(cfg, 'bob')).toBe('NVDA');
    expect(() => loadConfig({ EBAY_SELLER_TICKERS: 'alice:not a ticker' })).toThrow(
      /Invalid entry in EBAY_SELLER_TICKERS/,
    );
  });

  it('coerces PORT from string to number', () => {
    const cfg = loadConfig({ PORT: '8080' });
    expect(cfg.PORT).toBe(8080);
  });

  it('rejects invalid PORT', () => {
    expect(() => loadConfig({ PORT: '0' })).toThrow(/PORT/);
  });

  it('rejects invalid LOG_LEVEL', () => {
    expect(() => loadConfig({ LOG_LEVEL: 'verbose' })).toThrow(/LOG_LEVEL/);
  });

  it('hasEbayCredentials reports both keys present', () => {
    const cfg = loadConfig({ EBAY_APP_ID: 'a', EBAY_CERT_ID: 'b' });
    expect(hasEbayCredentials(cfg)).toBe(true);
  });

  it('hasEbayCredentials returns false when either key is missing', () => {
    expect(hasEbayCredentials(loadConfig({ EBAY_APP_ID: 'a' }))).toBe(false);
    expect(hasEbayCredentials(loadConfig({}))).toBe(false);
  });

  it('hasEbayTradingCredentials reports both Trading-API keys present', () => {
    const cfg = loadConfig({ EBAY_DEV_ID: 'd', EBAY_USER_TOKEN: 't' });
    expect(hasEbayTradingCredentials(cfg)).toBe(true);
  });

  it('hasEbayTradingCredentials reports token-file based Trading credentials as present', () => {
    withTokenFile({ token: 'from-file-token' }, (tokenFile) => {
      const cfg = loadConfig({ EBAY_DEV_ID: 'd', EBAY_USER_TOKEN_FILE: tokenFile });
      expect(hasEbayTradingCredentials(cfg)).toBe(true);
      expect(resolveEbayTradingUserToken(cfg)).toBe('from-file-token');
    });
  });

  it('resolveEbayTradingUserToken prefers token file over env token', () => {
    withTokenFile({ eBayAuthToken: 'file-wins' }, (tokenFile) => {
      const cfg = loadConfig({
        EBAY_DEV_ID: 'd',
        EBAY_USER_TOKEN: 'env-fallback',
        EBAY_USER_TOKEN_FILE: tokenFile,
      });
      expect(resolveEbayTradingUserToken(cfg)).toBe('file-wins');
    });
  });

  it('resolveEbayTradingUserToken falls back to EBAY_USER_TOKEN when token file is missing', () => {
    const cfg = loadConfig({
      EBAY_DEV_ID: 'd',
      EBAY_USER_TOKEN: 'env-fallback',
      EBAY_USER_TOKEN_FILE: '/tmp/definitely-missing-hchs-token-file.json',
    });
    expect(resolveEbayTradingUserToken(cfg)).toBe('env-fallback');
  });

  it('hasEbayTradingCredentials returns false when either Trading-API key is missing', () => {
    expect(
      hasEbayTradingCredentials(
        loadConfig({
          EBAY_DEV_ID: 'd',
          EBAY_USER_TOKEN_FILE: '/tmp/definitely-missing-hchs-token-file.json',
        }),
      ),
    ).toBe(false);
    expect(hasEbayTradingCredentials(loadConfig({ EBAY_USER_TOKEN: 't' }))).toBe(false);
    expect(hasEbayTradingCredentials(loadConfig({}))).toBe(false);
  });
});
