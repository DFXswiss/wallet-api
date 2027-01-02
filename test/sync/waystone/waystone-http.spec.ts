import { readFile } from 'node:fs/promises';
import { LoopbackRequest, WaystoneStopped, loopbackCall } from '../../../src/sync/waystone/waystone-http';
import {
  NodeLateError,
  NodeUnreachableError,
  WaystoneNodeClient,
} from '../../../src/sync/waystone/waystone-node-client';
import { SubmitUnreachableError, WaystoneSubmitClient } from '../../../src/sync/waystone/waystone-submit-client';
import { pollUntil } from '../../support/poll';
import { CUT_OFF, RawServer, answerJson, headersOnly, trickle } from '../support/raw-server';

jest.mock('node:fs/promises', () => {
  const files = jest.requireActual('node:fs/promises');
  return { ...files, readFile: jest.fn(files.readFile) };
});

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('Expected a failure');
}

/** Far longer than a test: a call that ends only with it fails the test by its own limit. */
const LONG_MS = 600_000;

describe('the HTTP call of both Waystone clients', () => {
  let server: RawServer;
  let port: number;
  const call = (options: Partial<LoopbackRequest> = {}) =>
    loopbackCall({
      port,
      method: 'POST',
      path: '/',
      headers: {},
      body: '{}',
      timeoutMs: LONG_MS,
      late: 'too late',
      maxBytes: 1_000,
      ...options,
    });

  beforeEach(async () => {
    server = new RawServer((socket) => socket.end('HTTP/1.1 202 Accepted\r\nretry-after: 7\r\n\r\n{"a":1}'));
    port = await server.listen();
  });

  afterEach(() => server.close());

  it('answers the status, the whole body and the Retry-After', async () => {
    expect(await call()).toEqual({ status: 202, body: '{"a":1}', retryAfter: '7' });
    server.answer = (socket) => answerJson(socket, 'ok');
    expect(await call({ method: 'GET', body: null })).toEqual({ status: 200, body: '"ok"', retryAfter: undefined });
  });

  it('takes an answer of exactly its limit, and ends the call of a larger one', async () => {
    const answer = (bytes: number) =>
      (server.answer = (socket) => socket.end(`HTTP/1.1 200 OK\r\n\r\n${'x'.repeat(bytes)}`));
    answer(1_000);
    expect((await call()).body).toHaveLength(1_000);
    answer(1_001);
    expect((await failure(call())).message).toBe('the answer is larger than 1000 bytes');
  });

  it.each(CUT_OFF)('fails at once on a connection %s, in both clients too', async (_case, answer) => {
    server.answer = answer;
    // By its message: an error of a socket is no instance of the `Error` of the test's own realm.
    expect((await failure(call())).message).toMatch(/socket hang up|aborted|ECONNRESET|closed before the end/);
    const node = new WaystoneNodeClient(port, '/c', undefined, async () => 'a:b', LONG_MS);
    expect(await failure(node.waitForTipChange(undefined, 20_000))).toBeInstanceOf(NodeUnreachableError);
    const queue = new WaystoneSubmitClient(port, '/t', undefined, async () => 't', LONG_MS);
    expect(await failure(queue.status('ab'.repeat(32)))).toBeInstanceOf(SubmitUnreachableError);
    expect(await failure(queue.submit('ab'.repeat(32), '02'))).toBeInstanceOf(SubmitUnreachableError);
    expect(server.asked).toBe(4);
  });

  it.each([
    ['nothing', () => undefined],
    ['only the headers', headersOnly],
    ['a body that never ends', trickle],
  ])('ends at its limit on a server that sends %s, and closes the connection', async (_case, answer) => {
    server.answer = answer;
    expect((await failure(call({ timeoutMs: 60 }))).message).toBe('too late');
    await pollUntil(() => server.open === 0);
  });

  it.each([
    ['before the answer', () => undefined],
    ['in the middle of the answer', headersOnly],
  ])('ends at its signal %s, and closes the connection', async (_case, answer) => {
    server.answer = answer;
    const stopping = new AbortController();
    const ended = failure(call({ signal: stopping.signal }));
    await pollUntil(() => server.asked === 1);
    stopping.abort();
    expect((await ended).message).toBe('the call was ended');
    await pollUntil(() => server.open === 0);
  });

  it('sends nothing once its signal has ended, and an answered call no longer listens to it', async () => {
    const stopping = new AbortController();
    expect((await call({ signal: stopping.signal })).status).toBe(202);
    stopping.abort();
    expect((await failure(call({ signal: stopping.signal }))).message).toBe('the call was ended');
    expect(server.asked).toBe(1);
  });

  it('ends the calls of both clients at the stop of the service, told apart from a lost node or queue', async () => {
    server.answer = headersOnly;
    const stopping = new AbortController();
    const node = new WaystoneNodeClient(port, '/c', undefined, async () => 'a:b', LONG_MS, undefined, stopping.signal);
    const queue = new WaystoneSubmitClient(port, '/t', undefined, async () => 't', LONG_MS, stopping.signal);
    const open = [failure(node.getBlockCount()), failure(queue.status('ab'.repeat(32)))];
    await pollUntil(() => server.asked === 2);
    stopping.abort();
    for (const error of [...(await Promise.all(open)), await failure(node.getBlockCount())]) {
      expect(error).toBeInstanceOf(WaystoneStopped);
    }
    expect(server.asked).toBe(2);
  });

  describe('while the login file of a client does not answer', () => {
    /** Both clients with a file that is read only once `arrive` is called, each with one call under way. */
    const waiting = (timeoutMs: number, stop?: AbortSignal) => {
      let arrive: () => void = () => undefined;
      const file = new Promise<string>((resolve) => (arrive = () => resolve('a:b')));
      const node = new WaystoneNodeClient(port, '/c', undefined, () => file, timeoutMs, undefined, stop);
      const queue = new WaystoneSubmitClient(port, '/t', undefined, () => file, timeoutMs, stop);
      return { arrive, calls: [failure(node.getBlockCount()), failure(queue.status('ab'.repeat(32)))] };
    };

    it('ends the call at its limit, and sends nothing when the file comes later', async () => {
      const { arrive, calls } = waiting(20);
      const [node, queue] = await Promise.all(calls);
      expect(node).toBeInstanceOf(NodeLateError);
      expect(node.message).toBe('node unreachable: the node did not answer in time');
      expect(queue).toBeInstanceOf(SubmitUnreachableError);
      expect(queue.message).toBe('submission queue unreachable: the submission queue did not answer in time');
      arrive();
      await call();
      expect(server.asked).toBe(1);
    });

    it('leaves at most three reads open however many calls time out, and reads again once they ended', async () => {
      const read = readFile as unknown as jest.Mock;
      const actual = read.getMockImplementation();
      const arrive: (() => void)[] = [];
      read.mockClear();
      read.mockImplementation(() => new Promise<string>((resolve) => arrive.push(() => resolve('a:b'))));
      const paths = () => read.mock.calls.map(([path]) => path);
      try {
        const node = new WaystoneNodeClient(port, '/cookie', undefined, undefined, 20);
        const queue = new WaystoneSubmitClient(port, '/token', undefined, undefined, 20);
        for (let n = 0; n < 4; n++) {
          expect(await failure(node.within(() => Infinity).getBlockCount())).toBeInstanceOf(NodeLateError);
        }
        // One read that hangs does not stop the next call from reading for itself.
        expect(paths()).toEqual(['/cookie', '/cookie']);
        for (let n = 0; n < 4; n++) {
          expect(await failure(queue.status('ab'.repeat(32)))).toBeInstanceOf(SubmitUnreachableError);
        }
        expect(paths()).toEqual(['/cookie', '/cookie', '/token']);
        expect(server.asked).toBe(0);
        arrive.forEach((resolve) => resolve());
        await new Promise((resolve) => setImmediate(resolve));
        read.mockResolvedValue('a:b');
        for (let n = 0; n < 3; n++) {
          await failure(new WaystoneNodeClient(port, '/cookie', undefined, undefined, LONG_MS).getBlockCount());
        }
        expect(paths()).toHaveLength(6);
        expect(server.asked).toBe(3);
      } finally {
        read.mockImplementation(actual);
      }
    });

    it('ends the call at the stop of the service', async () => {
      const stopping = new AbortController();
      const { calls } = waiting(LONG_MS, stopping.signal);
      stopping.abort();
      for (const error of await Promise.all(calls)) {
        expect(error).toBeInstanceOf(WaystoneStopped);
      }
      expect(server.asked).toBe(0);
    });
  });
});
