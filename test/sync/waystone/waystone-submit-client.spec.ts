import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SubmitRefusedError,
  SubmitUnreachableError,
  WaystoneSubmitClient,
  httpCall,
} from '../../../src/sync/waystone/waystone-submit-client';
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
    expect(await client.submit(txid, '02aa')).toEqual({ txid, status: 'queued', reason: null });
    expect(await client.submit(txid, '02aa')).toEqual({ txid, status: 'queued', reason: null });
    expect(await client.status(txid)).toEqual({ txid, status: 'queued', reason: null });
    queue.entries.get(txid)!.status = 'mined';
    expect(await client.status(txid)).toEqual({ txid, status: 'mined', reason: null });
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
    [400, 'bad', 'submission refused: HTTP 400'],
    [400, 'null', 'submission refused: HTTP 400'],
  ])('reports a refusal of the transaction itself (%i %s) as SubmitRefusedError', async (status, body, message) => {
    queue.answer = () => ({ status, body });
    const error = await failure(new WaystoneSubmitClient(port, '/t', undefined, token).submit('ab'.repeat(32), '02'));
    expect([error instanceof SubmitRefusedError, error.message]).toEqual([true, message]);
  });

  it.each([429, 503])('reports %i to a submission as an unreachable queue, not as a refusal', async (status) => {
    queue.answer = () => ({ status, body: JSON.stringify({ error: 'queue-full' }) });
    const error = await failure(new WaystoneSubmitClient(port, '/t', undefined, token).submit('ab'.repeat(32), '02'));
    expect([error instanceof SubmitUnreachableError, error.message]).toEqual([
      true,
      `submission queue answered HTTP ${status}`,
    ]);
  });

  it('takes 200 for a submission as well, and ignores a reason that is no text', async () => {
    queue.answer = () => ({
      status: 200,
      body: JSON.stringify({ txid: 'ab'.repeat(32), status: 'rejected', reason: 5 }),
    });
    const client = new WaystoneSubmitClient(port, '/t', undefined, token);
    expect(await client.submit('ab'.repeat(32), '02')).toEqual({
      txid: 'ab'.repeat(32),
      status: 'rejected',
      reason: null,
    });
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
});
