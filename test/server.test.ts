import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { QUOTE, expectSellerValuation, getItemXml, silentLogger, sqlOf } from './helpers.js';
import { createApp, listenOrExit } from '../src/server.js';
import { createLogger } from '../src/log.js';
import { loadConfig } from '../src/config.js';
import type { Listing } from '../src/ebay/seller.js';
import type { PriceQuote } from '../src/prices/types.js';

const LISTING: Listing = {
  itemId: 'v1|999',
  sellerId: 'ryan_5050',
  title: 'Cohen Plush',
  imageUrl: 'https://i.ebayimg.com/x.jpg',
  itemWebUrl: 'https://www.ebay.com/itm/999',
  priceUsd: 100,
  currency: 'USD',
  bidCount: 4,
  endsAt: '2026-05-08T00:00:00Z',
  buyingOptions: ['AUCTION'],
  isAuction: true,
};

let server: http.Server;
let baseUrl: string;

// GET `path` from the running app: its status and JSON body (typed `T`).
async function getJson<T>(path: string): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, body: (await res.json()) as T };
}

// Answer every fetch that isn't to the running app with `answer`; returns its mock.
function upstreamFetch(answer: () => Promise<Response>) {
  const realFetch = globalThis.fetch;
  const upstream = vi.fn(answer);
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
    String(url).startsWith(baseUrl) ? realFetch(url, init) : upstream(),
  );
  return upstream;
}

type Deps = Parameters<typeof createApp>[0];

interface HealthBody {
  status: string;
  checks: Record<string, string>;
}

// The /api/health tests' app: one seller, no quote provider.
const BARE_HEALTH_DEPS: Partial<Deps> = {
  config: { sellerIds: ['boilerpaulie'] } as never,
  fetchQuote: async () => {
    throw new Error('no provider');
  },
};

// Start the app on a free port. Unset deps default to a bare app: default
// config, silent log, no listings, the fixed QUOTE.
async function startApp(overrides: Partial<Deps> = {}) {
  const app = createApp({
    config: loadConfig({}),
    log: silentLogger(),
    fetchListings: async () => [],
    fetchQuote: async () => QUOTE,
    ...overrides,
  });
  return await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
}

beforeEach(() => {});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

describe('createApp', () => {
  it('serves /healthz', async () => {
    await startApp();
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('serves /api/snapshot with computed totals', async () => {
    await startApp({
      fetchListings: async () => [LISTING],
    });
    const { status, body } = await getJson<{ totals: { bidUsd: number; split: { shares: number } } }>('/api/snapshot');
    expect(status).toBe(200);
    expect(body.totals.bidUsd).toBe(100);
    expect(body.totals.split.shares).toBe(1);
  });

  it('serves /api/snapshot?symbol=MIXED valuing each seller in its own stock', async () => {
    const ryan = { ...LISTING, itemId: 'v1|1', sellerId: 'ryan_5050', priceUsd: 100, bidCount: 2 };
    const mine = { ...LISTING, itemId: 'v1|2', sellerId: 'boilerpaulie', priceUsd: 100, bidCount: 2 };
    await startApp({
      fetchListings: async () => [ryan, mine],
      // $EBAY @ 50, $GME @ 25 — distinct so the per-seller math is visible.
      fetchQuote: async (symbol: string): Promise<PriceQuote> =>
        symbol === 'GME'
          ? { symbol: 'GME', price: 25, currency: 'USD', asOf: QUOTE.asOf, source: 'finnhub' }
          : { symbol: 'EBAY', price: 50, currency: 'USD', asOf: QUOTE.asOf, source: 'finnhub' },
    });
    const { status, body } = await getJson<Parameters<typeof expectSellerValuation>[0]>(
      '/api/snapshot?symbol=MIXED',
    );
    expect(status).toBe(200);
    expectSellerValuation(body);
  });

  it('returns 503 in production without leaking detail', async () => {
    await startApp({
      config: loadConfig({ NODE_ENV: 'production' }),
      fetchListings: vi.fn(async () => {
        throw new Error('upstream-secret-detail');
      }),
    });
    const { status, body } = await getJson<{ error: string }>('/api/snapshot');
    expect(status).toBe(503);
    expect(body.error).toBe('service_unavailable');
    expect(JSON.stringify(body)).not.toContain('upstream-secret-detail');
  });

  it('returns 503 with error detail outside production for diagnosis', async () => {
    await startApp({
      fetchListings: vi.fn(async () => {
        throw new Error('upstream-detail-here');
      }),
    });
    const { status, body } = await getJson<{ error: string; detail?: string }>('/api/snapshot');
    expect(status).toBe(503);
    expect(body.error).toBe('service_unavailable');
    expect(body.detail).toBe('upstream-detail-here');
  });

  it('returns 404 from /api/ticker-logo when LOGO_DEV_TOKEN is unset', async () => {
    await startApp();
    const { status, body } = await getJson<{ error: string }>('/api/ticker-logo?symbol=GME');
    expect(status).toBe(404);
    expect(body.error).toBe('logo_unavailable');
  });

  it('returns 400 from /api/ticker-logo for a malformed symbol', async () => {
    await startApp({
      config: loadConfig({ LOGO_DEV_TOKEN: 'pk_test' }),
    });
    const { status, body } = await getJson<{ error: string }>('/api/ticker-logo?symbol=not+a+ticker');
    expect(status).toBe(400);
    expect(body.error).toBe('bad_request');
  });

  it('serves /api/ohlc-history daily OHLC bars per ticker from the DB', async () => {
    const dbRows = [
      { ticker: 'EBAY', period_start: new Date('2026-05-13T20:00:00Z'), open: '108', high: '110', low: '107', close: '108.61' },
      { ticker: 'GME', period_start: new Date('2026-05-13T20:00:00Z'), open: '21', high: '22', low: '20.8', close: '21.77' },
    ];
    const db = { query: async () => ({ rows: dbRows, rowCount: dbRows.length }) };
    await startApp({
      db: db as never,
    });
    const { status, body } = await getJson<{ ohlc: Record<string, Array<{ t: number; c: number }>> }>('/api/ohlc-history?tickers=EBAY,GME&days=120');
    expect(status).toBe(200);
    expect(body.ohlc.EBAY).toEqual([{ t: Date.parse('2026-05-13T20:00:00Z'), o: 108, h: 110, l: 107, c: 108.61 }]);
    expect(body.ohlc.GME).toEqual([{ t: Date.parse('2026-05-13T20:00:00Z'), o: 21, h: 22, l: 20.8, c: 21.77 }]);
  });

  it('returns empty ohlc from /api/ohlc-history when no DB is configured', async () => {
    await startApp();
    const { status, body } = await getJson<{ ohlc: Record<string, unknown> }>('/api/ohlc-history?tickers=EBAY');
    expect(status).toBe(200);
    expect(body.ohlc).toEqual({});
  });

  // eBay hands the seller full usernames; the public pages must not.
  it.each(['/api/item?id=v1|999', '/api/history?itemId=v1|999'])('%s never shows a full username', async (path) => {
    const at = new Date('2026-05-08T00:00:00Z');
    const query = async (sql: string) => {
      const row = /FROM feedback/.test(sql)
        ? { feedback_id: 'f1', item_id: 'v1|999', commenting_user: 'realbuyer99', comment_time: at }
        : /FROM bids/.test(sql)
          ? { bidder: 'realbuyer99', bid_time: at, bid_amount_usd: '100', first_seen_at: at, removed_at: null }
          : { item_id: 'v1|999', observed_at: at, first_seen_at: at, last_seen_at: at, current_price_usd: '100' };
      return { rows: [row], rowCount: 1 };
    };
    await startApp({ db: { query } as never });
    const { status, body } = await getJson<unknown>(path);
    expect(status).toBe(200);
    expect(JSON.stringify(body)).toContain('r***9');
    expect(JSON.stringify(body)).not.toContain('realbuyer99');
  });

  it('fetches a logo once for everyone, and keeps serving it when logo.dev fails', async () => {
    await startApp({ config: loadConfig({ LOGO_DEV_TOKEN: 'pk_test' }) });
    // Slow enough that both requests below are waiting on it.
    const upstream = upstreamFetch(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return new Response('png', { headers: { 'content-type': 'image/png' } });
    });
    const logo = async () => {
      const res = await fetch(`${baseUrl}/api/ticker-logo?symbol=gme`);
      return [res.status, res.headers.get('content-type'), await res.text()];
    };
    const png = [200, expect.stringMatching(/^image\/png/), 'png'];
    expect(await Promise.all([logo(), logo()])).toEqual([png, png]);
    expect(upstream).toHaveBeenCalledOnce();
    const nextWeek = Date.now() + 7 * 24 * 60 * 60 * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(nextWeek);
    upstream.mockResolvedValue(new Response('down', { status: 500 }));
    expect(await logo()).toEqual(png);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('values an ended auction at the close of its own seller\'s stock', async () => {
    const closes: Record<string, string> = { EBAY: '40', GME: '20' };
    const ended = { current_price_usd: '100', current_bid_count: 3, currency: 'USD', ended_at: new Date() };
    const query = async (sql: string, params: unknown[] = []) => ({
      rows: /FROM ohlc_data/.test(sql)
        ? [{ close: closes[params[0] as string] }]
        : /ended_at/.test(sql)
          ? [{ ...ended, item_id: 'v1|1', seller_id: 'ryan_5050' }, { ...ended, item_id: 'v1|2', seller_id: 'boilerpaulie' }]
          : [],
      rowCount: 0,
    });
    await startApp({ db: { query, connect: async () => ({ query, release() {} }) } as never });
    const { body } = await getJson<{ endedItems: { itemId: string; endTimeSplit: { shares: number } }[] }>('/api/snapshot?symbol=MIXED');
    // Half of $100, at $40 and at $20.
    expect(body.endedItems.map((e) => [e.itemId, e.endTimeSplit.shares])).toEqual([['v1|1', 1.25], ['v1|2', 2.5]]);
  });

  it('snapshot tickerLogoUrl points at the local proxy when the token is set', async () => {
    await startApp({
      config: loadConfig({ LOGO_DEV_TOKEN: 'pk_test' }),
    });
    const { status, body } = await getJson<{ tickerLogoUrl: string | null }>('/api/snapshot?symbol=GME');
    expect(status).toBe(200);
    expect(body.tickerLogoUrl).toBe('/api/ticker-logo?symbol=GME');
    // The publishable token should never appear in any client-visible URL.
    expect(JSON.stringify(body)).not.toContain('pk_test');
  });

  it('emits a strict CSP header', async () => {
    await startApp();
    const res = await fetch(`${baseUrl}/healthz`);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain('frame-ancestors');
  });
});

describe('/api/health', () => {
  it('reports ok with not-configured/not-running components on a bare app', async () => {
    await startApp(BARE_HEALTH_DEPS);
    const { status, body } = await getJson<HealthBody>('/api/health');
    expect(status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.checks.db).toBe('not-configured');
    expect(body.checks.listingPoll).toBe('not-running');
    expect(body.checks.tradingAuth).toBe('ok');
  });

  it('degrades when the caches are serving stale data', async () => {
    await startApp({
      ...BARE_HEALTH_DEPS,
      dataDegraded: () => true,
    });
    const { status, body } = await getJson<HealthBody>('/api/health');
    expect(status).toBe(200);
    expect(body.status).toBe('degraded');
    expect(String(body.checks.liveData)).toContain('degraded');
  });

  it('errors (503) when the DB ping fails', async () => {
    const badPool = { query: async () => { throw new Error('conn refused'); } };
    await startApp({
      ...BARE_HEALTH_DEPS,
      db: badPool as never,
    });
    const { status, body } = await getJson<HealthBody>('/api/health');
    expect(status).toBe(503);
    expect(body.status).toBe('error');
    expect(body.checks.db).toBe('error');
  });
});

describe('listenOrExit', () => {
  it('logs and exits 1 when the port is taken', async () => {
    await startApp();
    const takenPort = (server.address() as AddressInfo).port;
    const lines: string[] = [];
    const app = createApp({
      config: loadConfig({}),
      log: silentLogger(),
      fetchListings: async () => [],
      fetchQuote: async () => QUOTE,
    });
    // Settles on whichever callback path runs: exit(1) or a 'listening' log.
    const code = await new Promise<number | 'listening'>((resolve) => {
      const second = listenOrExit(app, takenPort, createLogger({
        level: 'info',
        sink: (l) => {
          lines.push(l);
          if (JSON.parse(l).msg === 'listening') {
            second.close();
            resolve('listening');
          }
        },
      }), {}, (c) => resolve(c));
    });
    expect(code).toBe(1);
    const entry = JSON.parse(lines.find((l) => JSON.parse(l).msg === 'listen failed') ?? '{}');
    expect(entry).toMatchObject({ level: 'error', port: takenPort });
    expect(entry.error).toMatch(/EADDRINUSE/);
  });
});

// Express 5 (path-to-regexp 8, router 2, serve-static 2) route shapes.
describe('page + static routes', () => {
  it.each(['/admin', '/admin.html', '/item', '/item.html'])('%s inlines the shared head', async (p) => {
    await startApp();
    const res = await fetch(`${baseUrl}${p}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    const html = await res.text();
    expect(html).not.toContain('<!--#head-common-->');
    expect(html).toContain('<head>');
  });

  it('serves / and /shared.js from public/', async () => {
    await startApp();
    const root = await fetch(`${baseUrl}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get('cache-control')).toBe('no-cache');
    const js = await fetch(`${baseUrl}/shared.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toMatch(/javascript/);
  });

  // Browsers fetch /favicon.ico unprompted and iOS ignores SVG icons, so every
  // icon the pages and manifest advertise (plus /favicon.ico) must resolve to
  // a real image, never the HTML 404 page.
  it('serves every advertised icon as an image', async () => {
    await startApp();
    const iconUrls = new Set<string>(['/favicon.ico']);
    for (const p of ['/', '/admin', '/item']) {
      const html = await (await fetch(`${baseUrl}${p}`)).text();
      const hrefs = [...html.matchAll(/<link[^>]*rel="(?:[^"]*\s)?(?:icon|apple-touch-icon)"[^>]*>/g)].map(
        (m) => /href="([^"]+)"/.exec(m[0])?.[1],
      );
      expect(hrefs.length, `${p} declares an icon`).toBeGreaterThan(0);
      for (const h of hrefs) iconUrls.add(h as string);
    }
    const manifest = (await (await fetch(`${baseUrl}/manifest.webmanifest`)).json()) as {
      icons: { src: string }[];
    };
    for (const i of manifest.icons) iconUrls.add(i.src);
    for (const u of iconUrls) {
      const res = await fetch(`${baseUrl}${u}`);
      expect(res.status, u).toBe(200);
      expect(res.headers.get('content-type'), u).toMatch(/^image\//);
      expect((await res.arrayBuffer()).byteLength, u).toBeGreaterThan(100);
    }
  });

  it('404s an unknown path', async () => {
    await startApp();
    expect((await fetch(`${baseUrl}/nope`)).status).toBe(404);
  });
});

describe('admin endpoints', () => {
  const TOKEN = 'admin-secret';
  const ENDED_ROW = {
    item_id: 'v1|111|0',
    seller_id: 'ryan_5050',
    title: 'Cohen Plush',
    current_price_usd: '300.00',
    current_bid_count: 15,
    ended_at: new Date(),
  };

  // The app with an admin token, and a database that answers every read with
  // one ended auction and every write with one row changed.
  async function startAdminApp(env: Record<string, string> = { ADMIN_TOKEN: TOKEN }) {
    const query = vi.fn().mockResolvedValue({ rows: [ENDED_ROW], rowCount: 1 });
    const client = { query, release: vi.fn() };
    await startApp({
      config: loadConfig(env),
      db: { query, connect: async () => client } as unknown as Pool,
    });
    return query;
  }

  const cleanup = (body: unknown, token = TOKEN) =>
    fetch(`${baseUrl}/api/admin/cleanup`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  const writes = (query: Parameters<typeof sqlOf>[0]) =>
    sqlOf(query).filter((sql) => /^\s*(INSERT|UPDATE|DELETE)/i.test(sql));

  it.each(['/api/admin/stats', '/api/admin/live', '/api/admin/live?token=wrong'])(
    'refuses %s without the token',
    async (path) => {
      const query = await startAdminApp();
      expect((await fetch(`${baseUrl}${path}`)).status).toBe(401);
      expect(query).not.toHaveBeenCalled();
    },
  );

  it('stays closed when no token is configured', async () => {
    const query = await startAdminApp({});
    expect((await cleanup({ action: 'restore_listings' }, '')).status).toBe(503);
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses a cleanup with the wrong token before reading its body', async () => {
    const query = await startAdminApp();
    expect((await cleanup({ action: 'restore_listings' }, 'wrong')).status).toBe(401);
    expect((await cleanup('{not json', 'wrong')).status).toBe(401);
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'nope' },
    { action: 'delete_environment' },
    { action: 'delete_environment', environment: "x' OR 1=1" },
    { action: 'rename_environment', from: 'dev', to: '' },
    { action: 'rename_environment', from: 'dev', to: ' dev ' },
    { action: 'delete_before', environment: 'not a date' },
    { action: 'force_mark_ended', itemId: '../1' },
    { action: 'import_viewbids_html', itemId: 'v1|111|0', html: '  ' },
  ])('rejects %j without touching the database', async (body) => {
    const query = await startAdminApp();
    expect((await cleanup(body)).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('deletes only the named environment from the stats tables', async () => {
    const query = await startAdminApp();
    const res = await cleanup({ action: 'delete_environment', environment: 'dev' });
    expect(await res.json()).toMatchObject({
      deleted: { request_stats: 1, session_stats: 1, seen_ips: 1 },
    });
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toMatch(/^DELETE FROM \w+ WHERE environment = \$1$/);
      expect(params).toEqual(['dev']);
    }
  });

  it('keeps the stored bids when a pasted page does not parse', async () => {
    const query = await startAdminApp();
    const res = await cleanup({
      action: 'import_viewbids_html',
      itemId: 'v1|111|0',
      html: '<html>Pardon our interruption</html>',
    });
    expect(await res.json()).toMatchObject({ status: 'parse-failed' });
    expect(writes(query)).toEqual([]);
  });

  describe('reconcile_selling_status', () => {
    const env = { ADMIN_TOKEN: TOKEN, EBAY_USER_TOKEN: 'user-token' };

    // Runs the action while eBay answers GetItem with `xml`.
    async function reconcile(xml: string, body: Record<string, unknown>) {
      const query = await startAdminApp(env);
      upstreamFetch(async () => new Response(xml));
      const res = await cleanup({ action: 'reconcile_selling_status', ...body });
      return { query, body: (await res.json()) as { mode: string; results: unknown[] } };
    }

    it('reports a different final price but writes nothing by default', async () => {
      const { query, body } = await reconcile(getItemXml(355, 17), {});
      expect(body).toMatchObject({
        mode: 'dry-run',
        updated: 0,
        results: [{ dbPrice: 300, apiPrice: 355, willUpdate: true, updated: false }],
      });
      expect(writes(query)).toEqual([]);
    });

    it('writes the final price and bid count with apply', async () => {
      const { query, body } = await reconcile(getItemXml(355, 17), { apply: true });
      expect(body).toMatchObject({ mode: 'applied', updated: 1 });
      expect(query.mock.calls.at(-1)?.[1]).toEqual(['v1|111|0', 355, 17]);
    });

    it('never writes the price of an auction eBay says is still live', async () => {
      const { query, body } = await reconcile(getItemXml(355, 17, 'Active'), { apply: true });
      expect(body).toMatchObject({ updated: 0, results: [{ eligible: false }] });
      expect(writes(query)).toEqual([]);
    });
  });
});
