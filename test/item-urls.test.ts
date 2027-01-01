import { describe, expect, it } from 'vitest';
import { ebayItemUrl, endedEbayUrl } from '../public/shared.js';

describe('eBay item links', () => {
  it('builds the listing URL from the numeric part of a Browse item id', () => {
    expect(ebayItemUrl('v1|1234567890|0')).toBe('https://www.ebay.com/itm/1234567890');
    expect(ebayItemUrl('1234567890')).toBe('https://www.ebay.com/itm/1234567890');
  });

  it("keeps eBay from redirecting an ended listing to similar items", () => {
    const url = new URL(endedEbayUrl('https://www.ebay.com/itm/111?hash=x', 'v1|111|0'));
    expect(url.searchParams.get('nordt')).toBe('true');
    expect(url.searchParams.get('hash')).toBe('x');
    expect(new URL(endedEbayUrl(null, 'v1|111|0')).pathname).toBe('/itm/111');
  });
});
