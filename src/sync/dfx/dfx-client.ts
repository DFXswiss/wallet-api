import { FetchLike, SYNC_USER_AGENT, discard, readLimited } from '../prices/http-json';

/** The header that carries the history credential (DFX API, `historyGrant` routes). */
export const DFX_CREDENTIAL_HEADER = 'DFX-HISTORY-TOKEN';
// The routes of the DFX API (DFXswiss/backend, `@Controller('historyGrant')` of history-grant.controller.ts): the path
// segment is `historyGrant`, as the app's `POST /v1/historyGrant` that issues the credential. A path the DFX API does
// not serve answers 404, which the link job records as `http-404`.
export const DFX_HISTORY_PATH = '/v1/historyGrant/transactions';
export const DFX_REVOKE_PATH = '/v1/historyGrant/current';
/**
 * The answers of the revocation after which the grant reads nothing at the DFX API: revoked (200, 204), a token it
 * does not know or that is revoked already (401), or a grant of an account that is not active (403). A 404 is no such
 * answer: the DFX API serves the route for every token, so a 404 means the route is missing or switched off there and
 * the grant is still active; it is retried like any failure.
 */
export const DFX_REVOKED_STATUSES: readonly number[] = [200, 204, 401, 403];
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

  /**
   * Revokes the credential at the DFX API; a credential the API does not know (any more) counts as revoked. Every other
   * answer, a 404 included, is an error, so the link job tries again and records `revoke-failed` when it gives up.
   */
  async revoke(credential: string): Promise<void> {
    const response = await this.request(DFX_REVOKE_PATH, 'DELETE', credential);
    await discard(response.body);
    if (!DFX_REVOKED_STATUSES.includes(response.status)) {
      throw new DfxHttpError(response.status);
    }
  }
}
