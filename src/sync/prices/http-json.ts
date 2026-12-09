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

  async getJson(url: URL, access: PriceAccess, maxBytes: number): Promise<unknown> {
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
      await discard(response.body);
      throw new Error(`${url.hostname} answered ${response.status}`);
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!/^application\/json(\s*;|$)/.test(contentType)) {
      await discard(response.body);
      throw new Error(`${url.hostname} answered no JSON`);
    }
    const text = await readLimited(response, maxBytes, url.hostname);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`${url.hostname} answered malformed JSON`);
    }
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
