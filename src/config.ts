import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ITEM_ID_RE, TICKER_RE } from './shared-module.js';
export const DEFAULT_EBAY_USER_TOKEN_FILE = '.cache/ebay-auth-token.json';

const SELLER_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
// The shapes every input is validated against (one home, every route reads it).
// The patterns themselves live in public/constants.js (the browser reads them too).
export { TICKER_RE, ITEM_ID_RE };
// request_stats environment tags ("prod", "dev", ...).
export const ENVIRONMENT_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const DEFAULT_SELLER_IDS = ['boilerpaulie', 'ryan_5050', 'gamestop'] as const;
// Seller → stock pairing for the "By seller" valuation mode. Ryan's auctions
// fund an eBay bid → valued in $EBAY; mine fund a GameStop position → $GME.
// Overridable via EBAY_SELLER_TICKERS ("seller:TICKER,seller:TICKER").
// Sellers absent from the map fall back to STOCK_SYMBOL.
const DEFAULT_SELLER_TICKERS = 'boilerpaulie:GME,ryan_5050:EBAY,gamestop:EBAY';
// Sellers whose polls are deferred when eBay returns a rate-limit response,
// so a seller with a live auction (e.g. GameStop) can keep the normal cadence.
const DEFAULT_RATE_LIMIT_DEFER_SELLERS = 'boilerpaulie,ryan_5050';
const DEFAULT_RATE_LIMIT_DEFER_MS = 15 * 60 * 1000;

// A set env var must hold something once trimmed.
const nonEmpty = () => z.string().trim().min(1);

const Schema = z.object({
  EBAY_APP_ID: nonEmpty().optional(),
  EBAY_CERT_ID: nonEmpty().optional(),
  EBAY_DEV_ID: nonEmpty().optional(),
  EBAY_USER_TOKEN: nonEmpty().optional(),
  EBAY_USER_TOKEN_FILE: nonEmpty().optional(),
  // Comma-separated list of seller usernames to poll. Falls back to the
  // legacy single-value `EBAY_SELLER_ID` env var when unset, then to
  // DEFAULT_SELLER_IDS. Materialised as `sellerIds: string[]` on the
  // resolved Config.
  EBAY_SELLER_IDS: nonEmpty().optional(),
  // Seller → ticker pairing for the "By seller" mixed-valuation mode (see
  // DEFAULT_SELLER_TICKERS). Materialised as `sellerTickers: Record<...>`.
  EBAY_SELLER_TICKERS: nonEmpty().optional(),
  // Sellers to poll less often after an eBay rate-limit response. Unset uses
  // DEFAULT_RATE_LIMIT_DEFER_SELLERS; "none" (or an empty value after trim)
  // defers nobody. Materialised as `rateLimitDeferSellerIds`.
  EBAY_RATE_LIMIT_DEFER_SELLERS: z.string().optional(),
  // How long deferred sellers are skipped after a rate-limit event, in ms.
  EBAY_RATE_LIMIT_DEFER_MS: z.coerce.number().int().min(1).default(DEFAULT_RATE_LIMIT_DEFER_MS),
  EBAY_MARKETPLACE_ID: nonEmpty().default('EBAY_US'),
  FINNHUB_API_KEY: nonEmpty().optional(),
  STOCK_SYMBOL: nonEmpty().default('EBAY'),
  DATABASE_URL: nonEmpty().optional(),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  ENABLE_DEBUG_ENDPOINTS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  APP_ENVIRONMENT: nonEmpty().optional(),
  ADMIN_TOKEN: z.string().trim().min(8).optional(),
  // logo.dev publishable API key used to render the ticker logo as the
  // shares "unit" on the dashboard. Falls back to spelled-out "shares"
  // when unset. Publishable (client-visible) per logo.dev's docs, so
  // serving it on /api/snapshot is fine.
  LOGO_DEV_TOKEN: nonEmpty().optional(),
});

export type Config = z.infer<typeof Schema> & {
  sellerIds: string[];
  // seller id (upper-cased lookups go through resolveSellerTicker) → ticker
  sellerTickers: Record<string, string>;
  rateLimitDeferSellerIds: string[];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${issues.join('\n')}`);
  }
  const sellerIds = parseSellerIds(parsed.data.EBAY_SELLER_IDS, env.EBAY_SELLER_ID);
  const sellerTickers = parseSellerTickers(parsed.data.EBAY_SELLER_TICKERS);
  const rateLimitDeferSellerIds = parseRateLimitDeferSellers(parsed.data.EBAY_RATE_LIMIT_DEFER_SELLERS);
  return { ...parsed.data, sellerIds, sellerTickers, rateLimitDeferSellerIds };
}

function parseSellerTickers(raw: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const pair of (raw ?? DEFAULT_SELLER_TICKERS).split(',')) {
    const [seller, ticker] = pair.split(':').map((s) => s.trim());
    if (!seller || !ticker) continue;
    const upper = ticker.toUpperCase();
    if (!SELLER_ID_RE.test(seller) || !TICKER_RE.test(upper)) {
      throw new Error(`Invalid entry in EBAY_SELLER_TICKERS: ${pair}`);
    }
    map[seller] = upper;
  }
  return map;
}

// The ticker an item is valued in under "By seller" mode. Unknown sellers
// fall back to the site default stock.
export function resolveSellerTicker(config: Config, sellerId: string): string {
  return config.sellerTickers[sellerId] ?? config.STOCK_SYMBOL;
}

// Distinct tickers spanned by the configured sellers, default stock first so
// the dashboard header lists $EBAY before $GME. This is the set of quotes the
// "By seller" snapshot fetches.
export function mixedValuationTickers(config: Config): string[] {
  const ordered = [config.STOCK_SYMBOL, ...config.sellerIds.map((s) => resolveSellerTicker(config, s))];
  return Array.from(new Set(ordered));
}

function parseSellerIds(plural: string | undefined, singular: string | undefined): string[] {
  const raw = plural ?? singular ?? DEFAULT_SELLER_IDS.join(',');
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) {
    throw new Error('EBAY_SELLER_IDS resolved to an empty list');
  }
  for (const p of parts) {
    if (!SELLER_ID_RE.test(p)) {
      throw new Error(`Invalid seller id in EBAY_SELLER_IDS: ${p}`);
    }
  }
  // De-duplicate while preserving the user-given order.
  return Array.from(new Set(parts));
}

function parseRateLimitDeferSellers(raw: string | undefined): string[] {
  const source = raw === undefined ? DEFAULT_RATE_LIMIT_DEFER_SELLERS : raw.trim();
  if (source === '' || source.toLowerCase() === 'none') return [];
  const parts = source
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const p of parts) {
    if (!SELLER_ID_RE.test(p)) {
      throw new Error(`Invalid seller id in EBAY_RATE_LIMIT_DEFER_SELLERS: ${p}`);
    }
  }
  return Array.from(new Set(parts));
}

export function hasEbayCredentials(config: Config): boolean {
  return Boolean(config.EBAY_APP_ID && config.EBAY_CERT_ID);
}

export function hasEbayTradingCredentials(config: Config): boolean {
  return Boolean(config.EBAY_DEV_ID && resolveEbayTradingUserToken(config));
}

export function resolveEbayTradingUserToken(config: Config): string | null {
  const fileToken = readEbayTradingUserTokenFile(config.EBAY_USER_TOKEN_FILE);
  if (fileToken) return fileToken;
  return config.EBAY_USER_TOKEN ?? null;
}

function readEbayTradingUserTokenFile(tokenFile: string | undefined): string | null {
  const tokenFilePath = resolveEbayTradingUserTokenFilePath(tokenFile);
  try {
    const raw = readFileSync(tokenFilePath, 'utf8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { token?: string; eBayAuthToken?: string; userToken?: string };
      return parsed.token?.trim() || parsed.eBayAuthToken?.trim() || parsed.userToken?.trim() || null;
    }
    return raw;
  } catch {
    return null;
  }
}

function resolveEbayTradingUserTokenFilePath(tokenFile: string | undefined): string {
  return path.resolve(process.cwd(), tokenFile ?? DEFAULT_EBAY_USER_TOKEN_FILE);
}
