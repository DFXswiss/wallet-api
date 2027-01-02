import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUN_TIME_USED_UP } from '../../../src/sync/waystone/waystone-node-client';
import {
  DEFAULT_RETRY_AFTER_SECONDS,
  HttpCall,
  MAX_RETRY_AFTER_SECONDS,
  SUBMIT_ANSWER_LIMIT_BYTES,
  SubmitBusyError,
  SubmitRefusedError,
  SubmitUnclearError,
  SubmitUnreachableError,
  retryAfterSeconds,
  WaystoneSubmitClient,
  httpCall,
} from '../../../src/sync/waystone/waystone-submit-client';
import { pollUntil } from '../../support/poll';
import { MOCK_TOKEN, WaystoneQueueMock } from '../support/waystone-queue-mock';

const token = async () => `${MOCK_TOKEN}\n`;

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('Expected a failure');
}

describe('the client of the submission queue of the shared Waystone network', () => {
  let queue: WaystoneQueueMock;
  let port: number;

  beforeEach(async () => {
    queue = new WaystoneQueueMock();
    port = await queue.listen();
  });

  afterEach(() => queue.close());

  it('submits a hex on 127.0.0.1 with the bearer token of the file, read for every call, idempotent by txid', async () => {
    const reads: string[] = [];
    const client = new WaystoneSubmitClient(port, '/token', undefined, async (path) => {
      reads.push(path);
      return token();
    });
    const txid = WaystoneQueueMock.txid('02aa');
    expect(await client.submit(txid, '02aa')).toEqual({
      txid,
      status: 'queued',
      reason: null,
      blockhash: null,
      height: null,
    });
    expect(await client.submit(txid, '02aa')).toEqual({
      txid,
      status: 'queued',
      reason: null,
      blockhash: null,
      height: null,
    });
    expect(await client.status(txid)).toEqual({ txid, status: 'queued', reason: null, blockhash: null, height: null });
    Object.assign(queue.entries.get(txid)!, { status: 'mined', blockhash: 'cd'.repeat(32), height: 7 });
    expect(await client.status(txid)).toEqual({
      txid,
      status: 'mined',
      reason: null,
      blockhash: 'cd'.repeat(32),
      height: 7,
    });
    expect(await client.status('ab'.repeat(32))).toBeNull();
    expect(queue.requests).toEqual([
      { method: 'POST', path: '/v1/submit', body: '{"hex":"02aa"}' },
      { method: 'POST', path: '/v1/submit', body: '{"hex":"02aa"}' },
      { method: 'GET', path: `/v1/submit/${txid}`, body: '' },
      { method: 'GET', path: `/v1/submit/${txid}`, body: '' },
      { method: 'GET', path: `/v1/submit/${'ab'.repeat(32)}`, body: '' },
    ]);
    expect(reads).toEqual(Array(5).fill('/token'));
  });

  it('answers a rejection of the queue with its reason', async () => {
    queue.reject.set('02bb', 'bad-txns-inputs-missingorspent');
    const client = new WaystoneSubmitClient(port, '/t', undefined, token);
    const txid = WaystoneQueueMock.txid('02bb');
    expect(await client.submit(txid, '02bb')).toEqual({
      txid,
      status: 'rejected',
      reason: 'bad-txns-inputs-missingorspent',
      blockhash: null,
      height: null,
    });
  });

  it('reads the token file by default', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'waystone-token-'));
    try {
      await writeFile(join(directory, 'submit.token'), MOCK_TOKEN, { mode: 0o600 });
      expect(await new WaystoneSubmitClient(port, join(directory, 'submit.token')).status('cd'.repeat(32))).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('asks the queue only for a txid of 64 lower-case hex digits', async () => {
    const client = new WaystoneSubmitClient(port, '/t', undefined, token);
    for (const txid of ['../admin', 'AB'.repeat(32), 'ab'.repeat(31)]) {
      expect((await failure(client.status(txid))).message).toBe(
        'the submission queue takes only a txid of 64 lower-case hex digits',
      );
    }
    expect(queue.requests).toEqual([]);
  });

  it.each([
    ['a missing token file', async () => Promise.reject(new Error('ENOENT')), 'submission queue unreachable: ENOENT'],
    ['an empty token file', async () => ' \n', 'submission queue unreachable: the token file is empty'],
    ['a wrong token', async () => 'wrong', 'submission queue answered HTTP 401'],
  ])('reports %s as SubmitUnreachableError', async (_case, readToken, message) => {
    const client = new WaystoneSubmitClient(port, '/t', undefined, readToken);
    for (const call of [() => client.submit('ab'.repeat(32), '02'), () => client.status('ab'.repeat(32))]) {
      const error = await failure(call());
      expect([error instanceof SubmitUnreachableError, error.message]).toEqual([true, message]);
    }
  });

  it.each([
    ['an error status', { status: 500, body: '{}' }, 'submission queue answered HTTP 500'],
    ['no JSON', { status: 200, body: 'ok' }, 'submission queue answered without JSON'],
    [
      'another txid',
      { status: 200, body: JSON.stringify({ txid: 'cd'.repeat(32), status: 'queued' }) },
      'submission queue answered another transaction or an unknown status',
    ],
    [
      'an unknown status',
      { status: 200, body: JSON.stringify({ txid: 'ab'.repeat(32), status: 'done' }) },
      'submission queue answered another transaction or an unknown status',
    ],
    ['null', { status: 200, body: 'null' }, 'submission queue answered another transaction or an unknown status'],
  ])('reports an answer with %s as SubmitUnreachableError', async (_case, answer, message) => {
    queue.answer = () => answer;
    const client = new WaystoneSubmitClient(port, '/t', undefined, token);
    for (const call of [() => client.submit('ab'.repeat(32), '02'), () => client.status('ab'.repeat(32))]) {
      const error = await failure(call());
      expect([error instanceof SubmitUnreachableError, error.message]).toEqual([true, message]);
    }
  });

  it.each([
    [
      400,
      JSON.stringify({ error: 'not-a-transaction', reason: 'TX decode failed' }),
      'submission refused: not-a-transaction (TX decode failed)',
    ],
    [400, JSON.stringify({ error: 'invalid-hex' }), 'submission refused: invalid-hex'],
    [413, JSON.stringify({ error: 'too-large' }), 'submission refused: too-large'],
  ])('reports a refusal of the transaction itself (%i %s) as SubmitRefusedError', async (status, body, message) => {
    queue.answer = () => ({ status, body });
    const error = await failure(new WaystoneSubmitClient(port, '/t', undefined, token).submit('ab'.repeat(32), '02'));
    expect([error instanceof SubmitRefusedError, error.message]).toEqual([true, message]);
  });

  it.each([
    [400, 'bad'],
    [400, 'null'],
    [400, '{}'],
    [413, '{"error":5,"reason":"too large"}'],
    [400, '{"error":""}'],
    [413, '{"error":""}'],
    [400, '{"error":" ","reason":"TX decode failed"}'],
    [400, '{"error":"node-unavailable"}'],
    [400, '{"error":"Invalid-Hex"}'],
  ])('takes %i %s for no refusal of the queue: the transaction stays queued', async (status, body) => {
    queue.answer = () => ({ status, body });
    const error = await failure(new WaystoneSubmitClient(port, '/t', undefined, token).submit('ab'.repeat(32), '02'));
    expect([error instanceof SubmitUnclearError, error.message]).toEqual([
      true,
      `submission queue answered HTTP ${status}`,
    ]);
  });

  it('names a 429 without a code by its status', async () => {
    queue.answer = () => ({ status: 429, body: 'wait' });
    const error = await failure(new WaystoneSubmitClient(port, '/t', undefined, token).status('ab'.repeat(32)));
    expect([error instanceof SubmitBusyError, error.message]).toEqual([true, 'submission queue busy: HTTP 429']);
  });

  it('reports 503 to a submission as an unreachable queue, not as a refusal', async () => {
    queue.answer = () => ({ status: 503, body: JSON.stringify({ error: 'node-unavailable' }) });
    const error = await failure(new WaystoneSubmitClient(port, '/t', undefined, token).submit('ab'.repeat(32), '02'));
    expect([error instanceof SubmitUnreachableError, error.message]).toEqual([
      true,
      'submission queue answered HTTP 503',
    ]);
  });

  it.each([
    ['queue-full', '30', 30],
    ['rate-limited', '7', 7],
    ['rate-limited', undefined, DEFAULT_RETRY_AFTER_SECONDS],
    ['rate-limited', '0', 1],
    ['rate-limited', '999999', MAX_RETRY_AFTER_SECONDS],
    ['rate-limited', 'Wed, 21 Oct 2026 07:28:00 GMT', DEFAULT_RETRY_AFTER_SECONDS],
  ])(
    'reports 429 %s with Retry-After %j as SubmitBusyError of %i s, to a submission and a lookup',
    async (code, header, seconds) => {
      queue.answer = () => ({
        status: 429,
        body: JSON.stringify({ error: code }),
        headers: header === undefined ? {} : { 'retry-after': header },
      });
      const client = new WaystoneSubmitClient(port, '/t', undefined, token);
      for (const call of [() => client.submit('ab'.repeat(32), '02'), () => client.status('ab'.repeat(32))]) {
        const error = (await failure(call())) as SubmitBusyError;
        expect([error instanceof SubmitBusyError, error.message, error.retryAfterSeconds]).toEqual([
          true,
          `submission queue busy: ${code}`,
          seconds,
        ]);
      }
    },
  );

  it('reads Retry-After of whole seconds only', () => {
    expect([retryAfterSeconds(' 12 '), retryAfterSeconds(''), retryAfterSeconds('1.5')]).toEqual([
      12,
      DEFAULT_RETRY_AFTER_SECONDS,
      DEFAULT_RETRY_AFTER_SECONDS,
    ]);
  });

  it('takes 200 for a submission as well, and ignores a reason, block hash and height of the wrong type', async () => {
    queue.answer = () => ({
      status: 200,
      body: JSON.stringify({ txid: 'ab'.repeat(32), status: 'queued', reason: 5, blockhash: 1, height: 'x' }),
    });
    const client = new WaystoneSubmitClient(port, '/t', undefined, token);
    expect(await client.submit('ab'.repeat(32), '02')).toEqual({
      txid: 'ab'.repeat(32),
      status: 'queued',
      reason: null,
      blockhash: null,
      height: null,
    });
  });

  it.each([undefined, null, 5, '', ' '])('takes a rejection with the reason %j for no clear answer', async (reason) => {
    queue.answer = () => ({
      status: 200,
      body: JSON.stringify({ txid: 'ab'.repeat(32), status: 'rejected', reason }),
    });
    const client = new WaystoneSubmitClient(port, '/t', undefined, token);
    for (const call of [() => client.submit('ab'.repeat(32), '02'), () => client.status('ab'.repeat(32))]) {
      const error = await failure(call());
      expect([error instanceof SubmitUnclearError, error.message]).toEqual([
        true,
        'submission queue rejected the transaction without a reason',
      ]);
    }
  });

  it('reports a closed port and a timeout as SubmitUnreachableError', async () => {
    await queue.close();
    const closed = await failure(new WaystoneSubmitClient(port, '/t', undefined, token).status('ab'.repeat(32)));
    expect(closed).toBeInstanceOf(SubmitUnreachableError);
    expect(closed.message).toMatch(/^submission queue unreachable: .*ECONNREFUSED/);
    queue = new WaystoneQueueMock();
    port = await queue.listen();

    const silent = createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    try {
      const silentPort = (silent.address() as AddressInfo).port;
      const timeout = await failure(httpCall(silentPort, 'POST', '/v1/submit', 't', '{}', 50));
      expect(timeout.message).toBe('the submission queue did not answer in time');
      const slow = await failure(
        new WaystoneSubmitClient(silentPort, '/t', undefined, token, 50).status('ab'.repeat(32)),
      );
      expect([slow instanceof SubmitUnreachableError, slow.message]).toEqual([
        true,
        'submission queue unreachable: the submission queue did not answer in time',
      ]);
    } finally {
      silent.closeAllConnections();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });

  it.each([
    ['goes on forever', false, 'the submission queue did not answer in time'],
    ['breaks off', true, 'aborted'],
  ])('ends a call whose answer %s', async (_case, breaks, message) => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-length': '100000' });
      if (breaks) {
        response.write('{', () => response.destroy());
        return;
      }
      const drip = setInterval(() => response.write(' '), 5);
      response.on('close', () => clearInterval(drip));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const serverPort = (server.address() as AddressInfo).port;
      const limitMs = breaks ? undefined : 100;
      const client = new WaystoneSubmitClient(serverPort, '/t', undefined, token, limitMs);
      const error = await failure(client.status('ab'.repeat(32)));
      expect([error instanceof SubmitUnreachableError, error.message]).toEqual([
        true,
        `submission queue unreachable: ${message}`,
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('ends a call whose answer is larger than the limit, without an end of the answer', async () => {
    let closed = false;
    const server = createServer((_request, response) => {
      response.on('close', () => (closed = true));
      response.writeHead(202);
      response.write(' '.repeat(SUBMIT_ANSWER_LIMIT_BYTES + 1));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = new WaystoneSubmitClient((server.address() as AddressInfo).port, '/t', undefined, token);
      const error = await failure(client.submit('ab'.repeat(32), '02'));
      expect([error instanceof SubmitUnreachableError, error.message]).toEqual([
        true,
        'submission queue unreachable: the answer is larger than 65536 bytes',
      ]);
      await pollUntil(() => closed);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('gives a call of a run at most what is left of it, and asks nothing with nothing left', async () => {
    const limits: number[] = [];
    const call: HttpCall = async (_port, _method, _path, _token, _body, timeoutMs) => {
      limits.push(timeoutMs);
      return { status: 404, body: '' };
    };
    let left = 2_000;
    const run = new WaystoneSubmitClient(port, '/t', call, token, 1_000).within(() => left);
    expect(await run.status('ab'.repeat(32))).toBeNull();
    left = 400;
    expect(await run.status('ab'.repeat(32))).toBeNull();
    left = 0;
    const error = await failure(run.status('ab'.repeat(32)));
    expect([error instanceof SubmitUnreachableError, error.message]).toEqual([
      true,
      `submission queue unreachable: ${RUN_TIME_USED_UP}`,
    ]);
    expect(limits).toEqual([1_000, 400]);
  });
});
