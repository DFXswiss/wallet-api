import type { FiatCurrency } from '../../fiat/fiat-model';
import { SYNC_USER_AGENT, discard } from '../prices/http-json';
import { DFX_CREDENTIAL_HEADER } from './dfx-client';
import { FiatBalancesAnswer, FiatHistoryPage, parseFiatBalances, parseFiatHistory } from './dfx-fiat-parsers';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Largest answer read: a page of 100 movements stays far below it. */
export const DFX_MAX_ANSWER_BYTES = 1024 * 1024;

/**
 * A failure of a DFX API request with a short code for `fiat_sync_state.error`: `unauthorized` (401 or 403: the
 * credential was refused), `http-<status>`, `no-json`, `too-large`, `malformed`, or `unreachable` (no answer, a
 * timeout, or a redirect); the job adds `history-stuck` and `credential-unreadable`. The message never holds the
 * credential or an answer body.
 */
export class DfxApiError extends Error {
  constructor(readonly code: string) {
    super(`DFX API request failed: ${code}`);
  }
}

/**
 * The client of the DFX API endpoints of the fiat balances, read with the read-only credential of the account's DFX
 * link, sent in the header `DFX-HISTORY-TOKEN` as the DFX link job sends it (src/sync/dfx/dfx-client.ts). Only the
 * sync service opens that credential (docs/architecture-rule.md): GET requests, no redirect, a time and a size limit.
 */
export class DfxFiatClient {
  constructor(
    private readonly baseUrl: URL,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly timeoutMs = 15_000,
  ) {}

  /** `GET /v1/fiat-balance`. */
  async balances(credential: string): Promise<FiatBalancesAnswer> {
    return parsed(parseFiatBalances, await this.get('v1/fiat-balance', {}, credential));
  }

  /** `GET /v1/fiat-balance/history?currency&from&limit`, the movements of one currency created at or after `from`. */
  async history(credential: string, currency: FiatCurrency, from: Date, limit: number): Promise<FiatHistoryPage> {
    const json = await this.get(
      'v1/fiat-balance/history',
      { currency, from: from.toISOString(), limit: String(limit) },
      credential,
    );
    return parsed((value) => parseFiatHistory(value, currency), json);
  }

  private async get(path: string, query: Record<string, string>, credential: string): Promise<unknown> {
    const url = new URL(path, this.baseUrl);
    for (const [name, value] of Object.entries(query)) {
      url.searchParams.set(name, value);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': SYNC_USER_AGENT, [DFX_CREDENTIAL_HEADER]: credential },
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new DfxApiError('unreachable');
    }
    if (response.status !== 200) {
      await discard(response.body);
      throw new DfxApiError(
        response.status === 401 || response.status === 403 ? 'unauthorized' : `http-${response.status}`,
      );
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!/^application\/json(\s*;|$)/.test(contentType)) {
      await discard(response.body);
      throw new DfxApiError('no-json');
    }
    const text = await readLimited(response);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new DfxApiError('malformed');
    }
  }
}

/** A malformed answer is the code `malformed`; the parser's message is not kept. */
function parsed<T>(parser: (json: unknown) => T, json: unknown): T {
  try {
    return parser(json);
  } catch {
    throw new DfxApiError('malformed');
  }
}

async function readLimited(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        throw new DfxApiError('unreachable');
      }
      if (chunk.done) {
        break;
      }
      size += chunk.value.byteLength;
      if (size > DFX_MAX_ANSWER_BYTES) {
        await discard(reader);
        throw new DfxApiError('too-large');
      }
      chunks.push(chunk.value);
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}
