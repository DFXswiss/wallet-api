import { WALLET_API_VERSION } from '../../outbound/http-transport';
import { PriceAccess, isAllowedPriceUrl } from './price-config';

/** The sync service names itself; some sources (CoinGecko, for one) refuse requests without a User-Agent. */
export const SYNC_USER_AGENT = `DFX-wallet-sync/${WALLET_API_VERSION} (+https://dfx.swiss)`;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * A GET of a JSON document from a configured source: only to a listed HTTPS host or the price proxy, no redirect, a
 * time limit, and a size limit on the body. Anything else is an error, which the job records in `sync_job_state`.
 */
export class HttpJsonClient {
  constructor(
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly timeoutMs = 15_000,
  ) {}

  /** The document alone, for a caller that asks a source without a cache in front of it. */
  async getJson(url: URL, access: PriceAccess, maxBytes: number): Promise<unknown> {
    return (await this.getAnswer(url, access, maxBytes)).body;
  }

  /** The document with what the answer says of a cache in front of the source (`cacheStatusOf`). */
  async getAnswer(url: URL, access: PriceAccess, maxBytes: number): Promise<SourceAnswer> {
    if (!isAllowedPriceUrl(url, access)) {
      throw new Error(`refused request to ${url.hostname}: neither a listed HTTPS host nor the price proxy`);
    }
    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': SYNC_USER_AGENT },
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (response.status !== 200) {
      const message = `${url.hostname} answered ${response.status}`;
      throw (await saysNotFound(response)) ? new CoinNotFoundError(`${message}: coin not found`) : new Error(message);
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!/^application\/json(\s*;|$)/.test(contentType)) {
      await discard(response.body);
      throw new Error(`${url.hostname} answered no JSON`);
    }
    const cache = cacheStatusOf(response.headers.get(CACHE_STATUS_HEADER));
    const text = await readLimited(response, maxBytes, url.hostname);
    try {
      return { body: JSON.parse(text) as unknown, cache };
    } catch {
      throw new Error(`${url.hostname} answered malformed JSON`);
    }
  }
}

/** The header by which the price proxy says where its answer comes from (DFXswiss/pricing-proxy, "Cache TTL"). */
export const CACHE_STATUS_HEADER = 'x-cache-status';

/**
 * Where an answer with HTTP 200 comes from:
 *
 * - `fresh`: the source answered this request.
 * - `hit`: a cache answered with what the source said to an earlier request, at most its lifetime ago.
 * - `stale`: the source failed, and a cache answered with an older copy. That is no answer of the source.
 */
export type CacheStatus = 'fresh' | 'hit' | 'stale';

/** A document and where it comes from. */
export type SourceAnswer = { body: unknown; cache: CacheStatus };

/**
 * Reads the header of the price proxy, whose values are `MISS`, `HIT` and `STALE`. No header is an answer without a
 * cache in front of it (the source asked directly, the simulator): fresh. Any other value proves no answer of the
 * source to this request, so it counts as a hit: it renews nothing, and is no failure either.
 */
export function cacheStatusOf(header: string | null): CacheStatus {
  const value = (header ?? '').trim().toUpperCase();
  if (value === '' || value === 'MISS') {
    return 'fresh';
  }
  return value === 'STALE' ? 'stale' : 'hit';
}

/** The price proxy answered with an old copy because the source failed: the source was not read. */
export class StaleAnswerError extends Error {
  constructor(host: string) {
    super(`${host} answered a stale copy: the price source failed`);
  }
}

/** The price source has no such coin: asking again does not help. */
export class CoinNotFoundError extends Error {}

/** Largest error answer read. */
const ERROR_MAX_BYTES = 4096;

/**
 * Whether an error answer says that the source has no such coin: CoinGecko answers 404 with `{"error":"coin not
 * found"}`, which the price proxy answers as 502 with `{"upstream_status":404}`. Any other error may pass.
 */
async function saysNotFound(response: Response): Promise<boolean> {
  if (response.status !== 404 && response.status !== 502) {
    await discard(response.body);
    return false;
  }
  try {
    const text = await readLimited(response, ERROR_MAX_BYTES, '');
    const body = Object(JSON.parse(text)) as { error?: unknown; upstream_status?: unknown };
    return response.status === 404 ? body.error === 'coin not found' : body.upstream_status === 404;
  } catch {
    return false;
  }
}

/** Stops reading a body that is not used; a failure to cancel changes nothing about the answer. */
export async function discard(stream: { cancel(): Promise<void> } | null): Promise<void> {
  try {
    await stream?.cancel();
  } catch {
    // The connection is closed either way.
  }
}

/** Reads a body up to `maxBytes`; more is an error that names the host. */
export async function readLimited(response: Response, maxBytes: number, host: string): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > maxBytes) {
        await discard(reader);
        throw new Error(`${host} answered more than ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}
