import { readFile } from 'node:fs/promises';
import { WaystoneStopped, loopbackCall, boundedCall } from './waystone-http';
import { RUN_TIME_USED_UP } from './waystone-node-client';

/**
 * The one client of the private submission queue of the shared Waystone network's block producer (live-config.ts,
 * shared mode; docs/sync-service.md, "Waystone regtest node"). Only the sync service uses it. HTTP to 127.0.0.1 only
 * (the loopback end of the private tunnel), authenticated with the bearer token of a dedicated file, read again for
 * every call. Two calls:
 *
 * - `POST /v1/submit` with `{ hex }` hands a signed transaction to the queue; idempotent by txid, so the same hex may be
 *   sent again any time. 202 `{ txid, wtxid, status }` (200 with its record for a txid it knows); 400 or 413 with one of
 *   `REFUSAL_CODES` refuse the transaction itself (`SubmitRefusedError`), without one they say nothing about it
 *   (`SubmitUnclearError`); 429 (`queue-full`, `rate-limited`) asks to wait `Retry-After` seconds (`SubmitBusyError`);
 *   401, 503 and anything else mean the queue cannot take it now (`SubmitUnreachableError`).
 * - `GET /v1/submit/<txid>`: `{ status: queued | mined | rejected, blockhash, height, reason }`, 404 when the queue
 *   does not know the txid (a record it dropped, or never had), 429 as above.
 *
 * The interface is the one of the producer's queue in waystoneinfo/waystone.info (`harness/site`, "Private submission
 * queue").
 *
 * The queue's `mined` is a hint only: a payment is confirmed only when the sync service sees it in a block of the node.
 */

/** The queue cannot be asked right now: no token, no connection, a timeout, an unexpected status or answer. */
export class SubmitUnreachableError extends Error {}

/**
 * The queue answered a submission with 400 or 413 but named none of its codes (`REFUSAL_CODES`), or named a transaction
 * rejected without a reason: that says nothing about the transaction, which may have been taken. It stays queued, and the
 * queue can be asked about the others.
 */
export class SubmitUnclearError extends SubmitUnreachableError {}

/** The codes with which the queue refuses the transaction itself; no other text is a refusal. */
export const REFUSAL_CODES: readonly string[] = ['invalid-hex', 'not-a-transaction', 'too-large'];

/**
 * The queue refused the transaction itself (400 or 413 to a submission with one of `REFUSAL_CODES`); the same hex would
 * be refused again. The message is the queue's code and reason.
 */
export class SubmitRefusedError extends Error {}

/** The queue asks to wait (429 `queue-full` or `rate-limited`): no call before `retryAfterSeconds` have passed. */
export class SubmitBusyError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message);
  }
}

/** The wait of a 429 without a usable `Retry-After` (the queue's own value for a full queue). */
export const DEFAULT_RETRY_AFTER_SECONDS = 30;
/** The longest wait the client takes from a `Retry-After`. */
export const MAX_RETRY_AFTER_SECONDS = 600;

/** The seconds of a `Retry-After` of whole seconds, bounded; the default for anything else. */
export function retryAfterSeconds(header: string | undefined): number {
  const value = header?.trim() ?? '';
  return /^[0-9]{1,6}$/.test(value)
    ? Math.min(Math.max(Number(value), 1), MAX_RETRY_AFTER_SECONDS)
    : DEFAULT_RETRY_AFTER_SECONDS;
}

export type SubmitStatus = 'queued' | 'mined' | 'rejected';

export type SubmitAnswer = {
  txid: string;
  status: SubmitStatus;
  /** Why the node refused it; never null with the status `rejected`. */
  reason: string | null;
  /** The block the queue's producer mined it in, as the queue says (a hint, never a confirmation). */
  blockhash: string | null;
  height: number | null;
};

/** The HTTP call of the client, replaceable in tests: answers the status and the body, or throws. */
export type HttpCall = (
  port: number,
  method: 'GET' | 'POST',
  path: string,
  token: string,
  body: string | null,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<{ status: number; body: string; retryAfter?: string }>;

/** The longest one call takes, from its start to the last byte of the answer. */
export const SUBMIT_TIMEOUT_MS = 30_000;

const TXID = /^[0-9a-f]{64}$/;
const STATUSES: readonly string[] = ['queued', 'mined', 'rejected'];

/** The code of the body of an error, and its text `<code>[ (<reason>)]`; null when the body names no code. */
function errorOf(body: string): { code: string; text: string } | null {
  let parsed: { error?: unknown; reason?: unknown } | null;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const code = parsed?.error;
  if (typeof code !== 'string' || code.trim() === '') {
    return null;
  }
  return { code, text: typeof parsed?.reason === 'string' ? `${code} (${parsed.reason})` : code };
}

/** The largest answer taken from the queue: one record or one refusal, far below a kilobyte. */
export const SUBMIT_ANSWER_LIMIT_BYTES = 64 * 1024;

const QUEUE_LATE = 'the submission queue did not answer in time';

export const httpCall: HttpCall = (port, method, path, token, body, timeoutMs, signal) =>
  loopbackCall({
    port,
    method,
    path,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === null ? {} : { 'content-type': 'application/json' }),
    },
    body,
    timeoutMs,
    late: QUEUE_LATE,
    maxBytes: SUBMIT_ANSWER_LIMIT_BYTES,
    signal,
  });

/** `stop` ends every open call and refuses new ones, both with `WaystoneStopped`: the sync service is stopping. */
export class WaystoneSubmitClient {
  constructor(
    private readonly port: number,
    private readonly tokenPath: string,
    private readonly call: HttpCall = httpCall,
    private readonly readToken: (path: string) => Promise<string> = (path) => readFile(path, 'utf8'),
    private readonly timeoutMs = SUBMIT_TIMEOUT_MS,
    private readonly stop?: AbortSignal,
    private readonly remainingMs: () => number = () => Infinity,
  ) {}

  /**
   * The same client for the runs of a job: a call takes at most `remainingMs()`, and with nothing left it fails as
   * `SubmitUnreachableError` without asking the queue (as `within` of the node client).
   */
  within(remainingMs: () => number): WaystoneSubmitClient {
    return new WaystoneSubmitClient(
      this.port,
      this.tokenPath,
      this.call,
      this.readToken,
      this.timeoutMs,
      this.stop,
      remainingMs,
    );
  }

  /** Hands the signed transaction to the queue; its answer must name `txid`. */
  async submit(txid: string, hex: string): Promise<SubmitAnswer> {
    const answer = await this.request('POST', '/v1/submit', JSON.stringify({ hex }));
    this.busy(answer);
    if (answer.status === 400 || answer.status === 413) {
      const refusal = errorOf(answer.body);
      if (refusal === null || !REFUSAL_CODES.includes(refusal.code)) {
        throw new SubmitUnclearError(`submission queue answered HTTP ${answer.status}`);
      }
      throw new SubmitRefusedError(`submission refused: ${refusal.text}`);
    }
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
    this.busy(answer);
    if (answer.status === 404) {
      return null;
    }
    if (answer.status !== 200) {
      throw new SubmitUnreachableError(`submission queue answered HTTP ${answer.status}`);
    }
    return this.parse(txid, answer.body);
  }

  /** A 429 as `SubmitBusyError` with the wait of its `Retry-After`. */
  private busy(answer: { status: number; body: string; retryAfter?: string }): void {
    if (answer.status === 429) {
      const seconds = retryAfterSeconds(answer.retryAfter);
      throw new SubmitBusyError(`submission queue busy: ${errorOf(answer.body)?.text ?? 'HTTP 429'}`, seconds);
    }
  }

  private async request(method: 'GET' | 'POST', path: string, body: string | null) {
    try {
      const timeoutMs = Math.min(this.timeoutMs, this.remainingMs());
      if (timeoutMs <= 0) {
        throw new Error(RUN_TIME_USED_UP);
      }
      // As in the client of the node, for the token file as well.
      return await boundedCall({ timeoutMs, late: QUEUE_LATE, signal: this.stop }, async (bounded) => {
        const token = (await this.readToken(this.tokenPath)).trim();
        if (token === '') {
          throw new Error('the token file is empty');
        }
        return this.call(this.port, method, path, token, body, timeoutMs, bounded);
      });
    } catch (error) {
      if (this.stop?.aborted) {
        throw new WaystoneStopped();
      }
      throw new SubmitUnreachableError(`submission queue unreachable: ${(error as Error).message}`);
    }
  }

  private parse(txid: string, body: string): SubmitAnswer {
    let parsed: { txid?: unknown; status?: unknown; reason?: unknown; blockhash?: unknown; height?: unknown };
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new SubmitUnreachableError('submission queue answered without JSON');
    }
    if (parsed?.txid !== txid || typeof parsed.status !== 'string' || !STATUSES.includes(parsed.status)) {
      throw new SubmitUnreachableError('submission queue answered another transaction or an unknown status');
    }
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim() !== '' ? parsed.reason : null;
    if (parsed.status === 'rejected' && reason === null) {
      throw new SubmitUnclearError('submission queue rejected the transaction without a reason');
    }
    return {
      txid,
      status: parsed.status as SubmitStatus,
      reason,
      blockhash: typeof parsed.blockhash === 'string' ? parsed.blockhash : null,
      height: Number.isSafeInteger(parsed.height) ? (parsed.height as number) : null,
    };
  }
}
