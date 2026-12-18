import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { WAYSTONE_NODE_HOST } from '../../waystone/live/live-config';

/**
 * The one client of the private submission queue of the shared Waystone network's block producer (live-config.ts,
 * shared mode; docs/sync-service.md, "Waystone regtest node"). Only the sync service uses it. HTTP to 127.0.0.1 only
 * (the loopback end of the private tunnel), authenticated with the bearer token of a dedicated file, read again for
 * every call. Two calls:
 *
 * - `POST /v1/submit` with `{ hex }` hands a signed transaction to the queue; idempotent by txid, so the same hex may be
 *   sent again any time. 202 (or 200) `{ txid, wtxid, status }`.
 * - `GET /v1/submit/<txid>`: `{ status: queued | mined | rejected, blockhash, height, reason }`, 404 when the queue
 *   does not know the txid.
 *
 * The queue's `mined` is a hint only: a payment is confirmed only when the sync service sees it in a block of the node.
 */

/** The queue cannot be asked right now: no token, no connection, a timeout, an unexpected status or answer. */
export class SubmitUnreachableError extends Error {}

export type SubmitStatus = 'queued' | 'mined' | 'rejected';

export type SubmitAnswer = { txid: string; status: SubmitStatus; reason: string | null };

/** The HTTP call of the client, replaceable in tests: answers the status and the body, or throws. */
export type HttpCall = (
  port: number,
  method: 'GET' | 'POST',
  path: string,
  token: string,
  body: string | null,
  timeoutMs: number,
) => Promise<{ status: number; body: string }>;

export const SUBMIT_TIMEOUT_MS = 30_000;

const TXID = /^[0-9a-f]{64}$/;
const STATUSES: readonly string[] = ['queued', 'mined', 'rejected'];

export const httpCall: HttpCall = (port, method, path, token, body, timeoutMs) =>
  new Promise((resolve, reject) => {
    const call = httpRequest(
      {
        host: WAYSTONE_NODE_HOST,
        port,
        path,
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === null ? {} : { 'content-type': 'application/json' }),
        },
        timeout: timeoutMs,
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () => resolve({ status: response.statusCode as number, body: text }));
      },
    );
    call.on('timeout', () => call.destroy(new Error('the submission queue did not answer in time')));
    call.on('error', reject);
    call.end(body ?? undefined);
  });

export class WaystoneSubmitClient {
  constructor(
    private readonly port: number,
    private readonly tokenPath: string,
    private readonly call: HttpCall = httpCall,
    private readonly readToken: (path: string) => Promise<string> = (path) => readFile(path, 'utf8'),
    private readonly timeoutMs = SUBMIT_TIMEOUT_MS,
  ) {}

  /** Hands the signed transaction to the queue; its answer must name `txid`. */
  async submit(txid: string, hex: string): Promise<SubmitAnswer> {
    const answer = await this.request('POST', '/v1/submit', JSON.stringify({ hex }));
    if (answer.status !== 200 && answer.status !== 202) {
      throw new SubmitUnreachableError(`submission queue answered HTTP ${answer.status}`);
    }
    return this.parse(txid, answer.body);
  }

  /** The queue's state of the transaction, or null when it does not know it. */
  async status(txid: string): Promise<SubmitAnswer | null> {
    if (!TXID.test(txid)) {
      throw new Error('the submission queue takes only a txid of 64 lower-case hex digits');
    }
    const answer = await this.request('GET', `/v1/submit/${txid}`, null);
    if (answer.status === 404) {
      return null;
    }
    if (answer.status !== 200) {
      throw new SubmitUnreachableError(`submission queue answered HTTP ${answer.status}`);
    }
    return this.parse(txid, answer.body);
  }

  private async request(method: 'GET' | 'POST', path: string, body: string | null) {
    try {
      const token = (await this.readToken(this.tokenPath)).trim();
      if (token === '') {
        throw new Error('the token file is empty');
      }
      return await this.call(this.port, method, path, token, body, this.timeoutMs);
    } catch (error) {
      throw new SubmitUnreachableError(`submission queue unreachable: ${(error as Error).message}`);
    }
  }

  private parse(txid: string, body: string): SubmitAnswer {
    let parsed: { txid?: unknown; status?: unknown; reason?: unknown };
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new SubmitUnreachableError('submission queue answered without JSON');
    }
    if (parsed?.txid !== txid || typeof parsed.status !== 'string' || !STATUSES.includes(parsed.status)) {
      throw new SubmitUnreachableError('submission queue answered another transaction or an unknown status');
    }
    return {
      txid,
      status: parsed.status as SubmitStatus,
      reason: typeof parsed.reason === 'string' ? parsed.reason : null,
    };
  }
}
