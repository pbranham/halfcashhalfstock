import { describe, it, expect, vi } from 'vitest';
import { ChainedPriceProvider } from '../src/prices/provider.js';
import { FinnhubProvider } from '../src/prices/finnhub.js';
import { YahooProvider } from '../src/prices/yahoo.js';
import { PriceProviderError, type PriceProvider, type PriceQuote } from '../src/prices/types.js';
import { jsonResponse, QUOTE as BASE_QUOTE } from './helpers.js';

const QUOTE: PriceQuote = { ...BASE_QUOTE, price: 57.92 };

function stubProvider(name: string, impl: () => Promise<PriceQuote>): PriceProvider {
  return { name, getQuote: vi.fn(impl) };
}

// Chaining [a, b] yields QUOTE after asking `a` once and `b` `bCalls` times.
async function expectChainQuote(a: PriceProvider, b: PriceProvider, bCalls: number): Promise<void> {
  const chained = new ChainedPriceProvider([a, b]);
  expect(await chained.getQuote('EBAY')).toEqual(QUOTE);
  expect(a.getQuote).toHaveBeenCalledTimes(1);
  expect(b.getQuote).toHaveBeenCalledTimes(bCalls);
}

describe('ChainedPriceProvider', () => {
  it('returns the first successful quote', async () => {
    const a = stubProvider('a', async () => QUOTE);
    const b = stubProvider('b', async () => {
      throw new Error('should not be called');
    });
    await expectChainQuote(a, b, 0);
  });

  it('falls through to the next provider when the first fails', async () => {
    const a = stubProvider('a', async () => {
      throw new PriceProviderError('a', 'boom');
    });
    const b = stubProvider('b', async () => QUOTE);
    await expectChainQuote(a, b, 1);
  });

  it('throws aggregated error when all providers fail', async () => {
    const a = stubProvider('a', async () => {
      throw new Error('one');
    });
    const b = stubProvider('b', async () => {
      throw new Error('two');
    });
    const chained = new ChainedPriceProvider([a, b]);
    await expect(chained.getQuote('EBAY')).rejects.toThrow(/a: one; b: two/);
  });

  it.each([
    [true, true],
    [false, false],
  ])('calls a symbol unknown only if every provider does (%s)', async (second, unknownSymbol) => {
    const failing = (name: string, unknown: boolean) =>
      stubProvider(name, async () => {
        throw new PriceProviderError(name, 'no', undefined, unknown);
      });
    const chained = new ChainedPriceProvider([failing('a', true), failing('b', second)]);
    await expect(chained.getQuote('NOPE')).rejects.toMatchObject({ unknownSymbol });
  });

  it('rejects construction with no providers', () => {
    expect(() => new ChainedPriceProvider([])).toThrow(RangeError);
  });

  it('exposes a composite name reflecting the chain', () => {
    const chained = new ChainedPriceProvider([
      stubProvider('finnhub', async () => QUOTE),
      stubProvider('yahoo', async () => QUOTE),
    ]);
    expect(chained.name).toBe('chained(finnhub,yahoo)');
  });
});

describe('FinnhubProvider', () => {
  const quote = (answer: Response) => {
    const fetchImpl = vi.fn().mockResolvedValue(answer);
    return new FinnhubProvider({ apiKey: 'secret-key', fetchImpl }).getQuote('EBAY');
  };

  it("reads the current price and the quote's own time", async () => {
    const asOf = BASE_QUOTE.asOf;
    expect(await quote(jsonResponse({ c: 57.92, t: Date.parse(asOf) / 1000 }))).toEqual({
      ...QUOTE,
      asOf,
    });
  });

  // Finnhub answers an unknown symbol with zeroes, not an error.
  it.each([{ c: 0, t: 0 }, {}, { c: '57.92' }])('rejects %j instead of pricing at it', async (body) => {
    await expect(quote(jsonResponse(body))).rejects.toThrow(/invalid quote payload for EBAY/);
  });

  it('reports a refused call without the API key', async () => {
    const error = await quote(new Response('limit', { status: 429 })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PriceProviderError);
    expect(String(error)).toContain('http 429');
    expect(String(error)).not.toContain('secret-key');
  });
});

describe('YahooProvider', () => {
  const candles = (body: unknown) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(body));
    return new YahooProvider({ fetchImpl }).getHistoricalCandles('EBAY', '1d', '90d');
  };

  it('pairs each time with its prices and drops candles with no close', async () => {
    const quote = { open: [1, 2, 3], high: [4, 5, 6], low: [0.5, 1.5, 2.5], close: [1.5, null, 3.5] };
    const result = [{ timestamp: [1_000, 2_000, 3_000], indicators: { quote: [quote] } }];
    expect(await candles({ chart: { result } })).toEqual([
      { periodStart: new Date(1_000_000), open: 1, high: 4, low: 0.5, close: 1.5 },
      { periodStart: new Date(3_000_000), open: 3, high: 6, low: 2.5, close: 3.5 },
    ]);
  });

  it.each([{}, { chart: { result: [] } }, { chart: { result: [{ timestamp: [1] }] } }, { chart: { result: [{ indicators: { quote: [{}] } }] } }])(
    'rejects the malformed answer %j',
    async (body) => {
      await expect(candles(body)).rejects.toThrow(/invalid chart payload for EBAY/);
    },
  );
});
