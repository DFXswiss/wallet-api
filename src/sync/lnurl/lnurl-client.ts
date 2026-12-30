import { LnurlHostList } from '../../config/lnurl-hosts';
import { FetchLike, SYNC_USER_AGENT, discard, readLimited } from '../prices/http-json';

/** Largest answer of a pay request or a callback; a DFX pay request is about 2 KiB. */
export const LNURL_MAX_BYTES = 64 * 1024;
/** A DFX pay request waits up to 10 s for a pending payment (`GET /v1/lnurlp/<id>`), so a little more. */
export const LNURL_TIMEOUT_MS = 15_000;

/** Largest body of a refusal (4xx) the client reads for its `message`; a NestJS error answer is under 200 bytes. */
export const LNURL_REFUSAL_MAX_BYTES = 4 * 1024;

/**
 * Why a request gave no JSON answer: not listed, refused by the server (4xx, kept with the `message` of its JSON body,
 * when it names one), or not answered properly.
 */
export class LnurlRequestError extends Error {
  constructor(
    readonly reason: 'hostNotAllowed' | 'status' | 'unreachable',
    readonly status?: number,
    readonly answerMessage?: string,
  ) {
    super(status === undefined ? `LNURL request failed: ${reason}` : `LNURL request failed: ${reason} ${status}`);
  }
}

/** The `message` of a refusal's JSON body (`{ statusCode, message, error }` of the DFX API); undefined otherwise. */
async function refusalMessage(response: Response, host: string): Promise<string | undefined> {
  try {
    const body: unknown = JSON.parse(await readLimited(response, LNURL_REFUSAL_MAX_BYTES, host));
    const message = typeof body === 'object' && body !== null ? (body as { message?: unknown }).message : undefined;
    return typeof message === 'string' ? message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The only HTTP client of the LNURL lookups: a GET of JSON from a listed host (src/config/lnurl-hosts.ts), checked
 * before every request, no redirect, a time and a size limit, no cookie, no login, nothing of the wallet in the request.
 */
export class LnurlClient {
  constructor(
    private readonly hosts: LnurlHostList,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly timeoutMs = LNURL_TIMEOUT_MS,
  ) {}

  async getJson(url: URL): Promise<unknown> {
    const listed = this.hosts.listed(url);
    if (!listed) {
      throw new LnurlRequestError('hostNotAllowed');
    }
    let response: Response;
    try {
      response = await this.fetchImpl(listed.connect.toString(), {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': SYNC_USER_AGENT },
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new LnurlRequestError('unreachable');
    }
    if (response.status >= 400 && response.status < 500) {
      throw new LnurlRequestError('status', response.status, await refusalMessage(response, url.hostname));
    }
    if (response.status !== 200) {
      await discard(response.body);
      throw new LnurlRequestError('unreachable', response.status);
    }
    try {
      return JSON.parse(await readLimited(response, LNURL_MAX_BYTES, url.hostname)) as unknown;
    } catch {
      throw new LnurlRequestError('unreachable');
    }
  }
}
