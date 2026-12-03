import { describe, it, expect } from 'vitest';
import { EbayApiError, isEbayRateLimitError, parseRetryAfterMs } from '../src/ebay/client.js';

describe('isEbayRateLimitError', () => {
  it('recognises 429 and rate-limit wording on 403/503', () => {
    expect(isEbayRateLimitError(new EbayApiError(429, 'eBay 429'))).toBe(true);
    expect(isEbayRateLimitError(new EbayApiError(403, 'rate limit exceeded'))).toBe(true);
    expect(isEbayRateLimitError(new EbayApiError(503, 'Too Many Requests'))).toBe(true);
    expect(isEbayRateLimitError(new EbayApiError(500, 'eBay 500'))).toBe(false);
    expect(isEbayRateLimitError(new EbayApiError(403, 'account suspended'))).toBe(false);
    expect(isEbayRateLimitError(new Error('429'))).toBe(false);
  });
});

describe('parseRetryAfterMs', () => {
  it('parses delta-seconds and HTTP-date values', () => {
    expect(parseRetryAfterMs('5')).toBe(5_000);
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('nope')).toBeUndefined();
    const now = Date.parse('Wed, 02 Dec 2026 03:00:00 GMT');
    expect(parseRetryAfterMs('Wed, 02 Dec 2026 03:00:08 GMT', now)).toBe(8_000);
  });
});
