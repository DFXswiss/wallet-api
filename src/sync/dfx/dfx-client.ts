import { FetchLike, SYNC_USER_AGENT, discard, readLimited } from '../prices/http-json';

/** The header that carries the history credential (DFX API, `history-grant` routes). */
export const DFX_CREDENTIAL_HEADER = 'DFX-HISTORY-TOKEN';
export const DFX_HISTORY_PATH = '/v1/history-grant/transactions';
export const DFX_REVOKE_PATH = '/v1/history-grant/current';
/** Largest history answer read; an account's whole history stays well below it. */
export const DFX_HISTORY_MAX_BYTES = 16 * 1024 * 1024;

/** The DFX API answered with an unexpected status. */
export class DfxHttpError extends Error {
  constructor(readonly status: number) {
    super(`DFX API answered ${status}`);
  }
}

/** The parsed answer of the history route, or undefined when the DFX API refused the credential. */
export type DfxHistoryAnswer = { body: unknown } | undefined;

/**
 * The client of the DFX API history routes, used only by the sync service. It sends the credential of one account and
 * nothing else of the account; it follows no redirect and has a time and a size limit. The credential never appears in
 * an error or a log.
 */
export class DfxHistoryClient {
  constructor(
    private readonly apiUrl: URL,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly timeoutMs = 30_000,
  ) {}

  private request(path: string, method: 'GET' | 'DELETE', credential: string): Promise<Response> {
    return this.fetchImpl(new URL(path, this.apiUrl).toString(), {
      method,
      headers: { accept: 'application/json', 'user-agent': SYNC_USER_AGENT, [DFX_CREDENTIAL_HEADER]: credential },
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  /** The account's history, or undefined when the DFX API no longer accepts the credential (401, 403). */
  async history(credential: string): Promise<DfxHistoryAnswer> {
    const response = await this.request(DFX_HISTORY_PATH, 'GET', credential);
    if (response.status === 401 || response.status === 403) {
      await discard(response.body);
      return undefined;
    }
    if (response.status !== 200) {
      await discard(response.body);
      throw new DfxHttpError(response.status);
    }
    const text = await readLimited(response, DFX_HISTORY_MAX_BYTES, this.apiUrl.hostname);
    try {
      return { body: JSON.parse(text) as unknown };
    } catch {
      throw new Error('DFX history answer malformed: no JSON');
    }
  }

  /** Revokes the credential at the DFX API; a credential the API does not know (any more) counts as revoked. */
  async revoke(credential: string): Promise<void> {
    const response = await this.request(DFX_REVOKE_PATH, 'DELETE', credential);
    await discard(response.body);
    if (![200, 204, 401, 403, 404].includes(response.status)) {
      throw new DfxHttpError(response.status);
    }
  }
}
