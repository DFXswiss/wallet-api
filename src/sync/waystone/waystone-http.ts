import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { WAYSTONE_NODE_HOST } from '../../waystone/live/live-config';
import { readAnswer } from './waystone-answer';

/** The sync service is stopping: the call was ended or not sent. It says nothing about the other side. */
export class WaystoneStopped extends Error {
  constructor() {
    super('the sync service is stopping');
  }
}

/** The answer was not complete within the time of the call. */
export class AnswerLateError extends Error {}

const CALL_ENDED = 'the call was ended';

/** Reads the login or token file of a client. */
export type ReadLogin = (path: string) => Promise<string>;

/** The reads of one file that are open at once at most: one that hangs leaves room for another one. */
export const MAX_OPEN_READS_PER_FILE = 2;
/**
 * From this number of open reads of all files on a file that has one gets no further one: one fewer than the threads
 * Node.js has for the file and DNS work of the whole process.
 */
export const MAX_OPEN_READS = 3;
/** The calls that wait for one read at most, the one that started it not counted: far more than the clients make at once. */
export const MAX_WAITING_CALLS = 16;

/**
 * `read` with a bound on the reads that are open at once, and on the calls that wait for them. A call that ends
 * (`boundedCall`) leaves its read behind, because a read the system holds cannot be ended. The next call may start one
 * more, so one read that hangs on a file does not stop its calls. When there is no room for a further read, the calls
 * of a file wait for its newest one: with a read hanging on each of the two files, the one place left is shared, and a
 * call that comes while the other file is read there waits for the read that hangs and ends at its own time. A call that ended still hangs on the read it waited for, with its request, until
 * that read ends; so once `MAX_WAITING_CALLS` do, every further call fails at once.
 */
export function boundedReads(read: ReadLogin): ReadLogin {
  const open: { path: string; text: Promise<string>; waiting: number }[] = [];
  return async (path) => {
    const own = open.filter((reading) => reading.path === path);
    const newest = own.at(-1);
    if (newest && (own.length >= MAX_OPEN_READS_PER_FILE || open.length >= MAX_OPEN_READS)) {
      if (newest.waiting >= MAX_WAITING_CALLS) {
        throw new Error('the earlier reads of the login file have not ended');
      }
      newest.waiting++;
      return newest.text;
    }
    const text = read(path).finally(() =>
      open.splice(
        open.findIndex((reading) => reading.text === text),
        1,
      ),
    );
    open.push({ path, text, waiting: 0 });
    return text;
  };
}

/** The reads of both clients, bounded together. */
export const readLogin = boundedReads((path) => readFile(path, 'utf8'));

/**
 * Everything a client does for one call, the read of its login file included, within `timeoutMs` and until `signal`. It
 * settles at that moment with an error, whatever `work` still waits for, and ends the signal `work` got: an HTTP call
 * under way closes its connection, and one that has not begun sends nothing any more.
 */
export function boundedCall<T>(
  { timeoutMs, late, signal }: Pick<LoopbackRequest, 'timeoutMs' | 'late' | 'signal'>,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(CALL_ENDED));
      return;
    }
    const inner = new AbortController();
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', ended);
    };
    const fail = (error: Error) => {
      settle();
      reject(error);
    };
    const end = (error: Error) => {
      fail(error);
      inner.abort();
    };
    const ended = () => end(new Error(CALL_ENDED));
    const timer = setTimeout(() => end(new AnswerLateError(late)), timeoutMs);
    signal?.addEventListener('abort', ended);
    work(inner.signal).then((value) => {
      settle();
      resolve(value);
    }, fail);
  });
}

export type LoopbackRequest = {
  port: number;
  method: 'GET' | 'POST';
  path: string;
  headers: Record<string, string>;
  body: string | null;
  /** The limit of the whole call, from its start to the last byte of the answer. */
  timeoutMs: number;
  /** The message of the error once that limit has passed. */
  late: string;
  /** The largest answer taken; a larger one ends the call. */
  maxBytes: number;
  signal?: AbortSignal;
};

export type LoopbackAnswer = { status: number; body: string; retryAfter?: string };

/**
 * One HTTP call to 127.0.0.1 for both clients of the Waystone jobs (the node and the submission queue). It always
 * settles, once: with the complete answer, or with an error when the connection fails or closes at any moment before the
 * last byte, when the answer is larger than `maxBytes`, when `timeoutMs` have passed (`AnswerLateError`), or when
 * `signal` ends it. An error closes the connection.
 */
export function loopbackCall(options: LoopbackRequest): Promise<LoopbackAnswer> {
  const { port, method, path, headers, body, timeoutMs, late, maxBytes, signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(CALL_ENDED));
      return;
    }
    let open = true;
    const settle = () => {
      open = false;
      clearTimeout(timer);
      signal?.removeEventListener('abort', ended);
    };
    const fail = (error: Error) => {
      // A settled call no longer owns its connection: another call may use it already.
      if (open) {
        settle();
        call.destroy();
        reject(error);
      }
    };
    const ended = () => fail(new Error(CALL_ENDED));
    const call = httpRequest({ host: WAYSTONE_NODE_HOST, port, path, method, headers }, (response) => {
      const done = (text: string) => {
        settle();
        resolve({ status: response.statusCode as number, body: text, retryAfter: response.headers['retry-after'] });
      };
      readAnswer(call, response, maxBytes, done, fail);
      response.on('close', () => fail(new Error('the connection closed before the end of the answer')));
    });
    const timer = setTimeout(() => fail(new AnswerLateError(late)), timeoutMs);
    signal?.addEventListener('abort', ended);
    call.on('error', fail);
    call.end(body ?? undefined);
  });
}
