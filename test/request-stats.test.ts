import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { classifyUserAgent, RequestStatsCollector } from '../src/request-stats.js';

describe('classifyUserAgent', () => {
  it('classifies common bot user agents', () => {
    expect(classifyUserAgent('Mozilla/5.0 (compatible; Googlebot/2.1)')).toBe('bot');
    expect(classifyUserAgent('curl/7.64.1')).toBe('bot');
    expect(classifyUserAgent('python-requests/2.28.1')).toBe('bot');
    expect(classifyUserAgent('UptimeRobot/2.0')).toBe('bot');
  });

  it('classifies mobile user agents', () => {
    expect(
      classifyUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15'),
    ).toBe('mobile');
    expect(
      classifyUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36'),
    ).toBe('mobile');
  });

  it('classifies desktop user agents', () => {
    expect(
      classifyUserAgent(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
      ),
    ).toBe('desktop');
    expect(
      classifyUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0',
      ),
    ).toBe('desktop');
  });

  it('returns other for missing or unrecognized agents', () => {
    expect(classifyUserAgent(undefined)).toBe('other');
    expect(classifyUserAgent('')).toBe('other');
    expect(classifyUserAgent('CustomToolXYZ')).toBe('other');
  });
});

describe('RequestStatsCollector', () => {
  it('tracks concurrent requests via recordStart/recordEnd', () => {
    const collector = new RequestStatsCollector(null, 'test');
    const t1 = collector.recordStart();
    const t2 = collector.recordStart();
    const live = collector.getLiveSnapshot();
    expect(live.currentConcurrent).toBe(2);
    collector.recordEnd(t1, '/api/snapshot', 200, '1.2.3.4', 'Mozilla/5.0 Chrome');
    collector.recordEnd(t2, '/api/snapshot', 200, '1.2.3.4', 'curl/7');
    const after = collector.getLiveSnapshot();
    expect(after.currentConcurrent).toBe(0);
    expect(after.requestsLast5Min).toBe(2);
    expect(after.uaBreakdownLast5Min.desktop).toBe(1);
    expect(after.uaBreakdownLast5Min.bot).toBe(1);
    expect(after.uniqueIpsLast5Min).toBe(1);
  });

  it('reports endpoint counts in live snapshot', () => {
    const collector = new RequestStatsCollector(null, 'test');
    const t = collector.recordStart();
    collector.recordEnd(t, '/api/snapshot', 200, '1.1.1.1', 'Mozilla');
    const t2 = collector.recordStart();
    collector.recordEnd(t2, '/api/snapshot', 200, '2.2.2.2', 'Mozilla');
    const t3 = collector.recordStart();
    collector.recordEnd(t3, '/api/ohlc', 200, '1.1.1.1', 'Mozilla');
    const live = collector.getLiveSnapshot();
    expect(live.endpointsLast5Min[0]?.endpoint).toBe('/api/snapshot');
    expect(live.endpointsLast5Min[0]?.count).toBe(2);
    expect(live.uniqueIpsLast5Min).toBe(2);
  });

  it('stores each visitor once per hour, hashed, for the unique-visitor count', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-05-07T12:10:00Z') });
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const collector = new RequestStatsCollector({ query } as unknown as Pool, 'test');
    try {
      collector.start();
      for (const [path, ip] of [
        ['/api/snapshot', '1.2.3.4'],
        ['/api/item', '1.2.3.4'],
        ['/api/snapshot', '5.6.7.8'],
      ] as const) {
        collector.recordEnd(collector.recordStart(), path, 200, ip, 'Mozilla');
      }
      await vi.advanceTimersByTimeAsync(60_000);
      const insert = query.mock.calls.find(([sql]) => /INSERT INTO seen_ips/.test(sql as string));
      const params = insert?.[1] as unknown[];
      expect(params).toHaveLength(6); // two visitors, three columns each
      expect(params[0]).toMatch(/^[0-9a-f]{16,64}$/);
      expect(params[0]).not.toBe(params[3]);
      expect(params).not.toContain('1.2.3.4');
    } finally {
      collector.stop();
      vi.useRealTimers();
    }
  });
});

describe('rollupAndPurge', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rolls up whole hours and days, then deletes exactly the rows it rolled up', async () => {
    // Started just before the hour turns, with a slow database: the steps must
    // still agree on one cutoff.
    vi.useFakeTimers({ now: new Date('2026-05-20T10:59:59Z') });
    const query = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 60_000);
      return { rows: [], rowCount: 0 };
    });
    await new RequestStatsCollector({ query } as unknown as Pool, 'test').rollupAndPurge();

    const steps = (query.mock.calls as unknown as [string, [Date]][]).map(([sql, [cutoff]]) => [
      /(INSERT INTO|DELETE FROM) (\w+)/.exec(sql)!.slice(1).join(' '),
      /interval = '(\w+)' AND/.exec(sql)?.[1],
      cutoff.toISOString(),
    ]);
    const wholeHour = '2026-05-18T10:00:00.000Z';
    const wholeDay = '2026-05-06T00:00:00.000Z';
    expect(steps.slice(0, 5)).toEqual([
      ['INSERT INTO request_stats', '5min', wholeHour],
      ['INSERT INTO request_stats', 'hour', wholeDay],
      ['INSERT INTO session_stats', 'hour', wholeDay],
      ['DELETE FROM request_stats', '5min', wholeHour],
      ['DELETE FROM request_stats', 'hour', wholeDay],
    ]);
    expect(steps).toContainEqual(['DELETE FROM session_stats', 'hour', wholeDay]);
  });
});
