import type { EbayAppTokenProvider } from './auth.js';

export class EbayApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'EbayApiError';
  }
}

// eBay signals quota pressure as HTTP 429, and sometimes as 403/503 with
// rate-limit wording. Retry-After, when present, is the server's asked delay.
export function isEbayRateLimitError(err: unknown): err is EbayApiError {
  if (!(err instanceof EbayApiError)) return false;
  if (err.status === 429) return true;
  if (err.status === 403 || err.status === 503) {
    return /rate.?limit|too many requests|quota/i.test(`${err.message} ${err.body ?? ''}`);
  }
  return false;
}

export function parseRetryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : undefined;
  }
  const when = Date.parse(trimmed);
  if (Number.isNaN(when)) return undefined;
  return Math.max(0, when - now);
}

export interface EbayClientOptions {
  tokenProvider: EbayAppTokenProvider;
  marketplaceId: string;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

const DEFAULT_BASE_URL = 'https://api.ebay.com';

export class EbayClient {
  readonly #tokenProvider: EbayAppTokenProvider;
  readonly #marketplaceId: string;
  readonly #fetch: typeof fetch;
  readonly #baseUrl: string;

  constructor(options: EbayClientOptions) {
    this.#tokenProvider = options.tokenProvider;
    this.#marketplaceId = options.marketplaceId;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  }

  async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    const url = new URL(path, this.#baseUrl);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);

    const token = await this.#tokenProvider.getAccessToken();
    let res: Response;
    try {
      res = await this.#fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'X-EBAY-C-MARKETPLACE-ID': this.#marketplaceId,
        },
      });
    } catch (err) {
      throw new EbayApiError(0, `network error: ${(err as Error).message}`);
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const trimmed = body.slice(0, 500);
      const suffix = trimmed ? `: ${trimmed}` : '';
      const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
      throw new EbayApiError(res.status, `eBay ${res.status} on ${path}${suffix}`, trimmed, retryAfterMs);
    }

    return (await res.json()) as T;
  }
}
