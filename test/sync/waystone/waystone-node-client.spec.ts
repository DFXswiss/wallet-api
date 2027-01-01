import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NODE_ANSWER_LIMIT_BYTES,
  NodeAnswerTooLargeError,
  NodeLateError,
  NodeRpcError,
  NODE_TIMEOUT_MS,
  NodeUnreachableError,
  PostJson,
  RUN_TIME_USED_UP,
  RunOverError,
  SCAN_ANSWER_LIMIT_BYTES,
  ScanBusyError,
  WAYSTONE_NODE_METHODS,
  WAYSTONE_SHARED_NODE_METHODS,
  WaystoneNodeClient,
  postJson,
} from '../../../src/sync/waystone/waystone-node-client';
import { pollUntil } from '../../support/poll';
import { MOCK_COOKIE, MockRpcError, WaystoneNodeMock } from '../support/waystone-node-mock';

const cookie = async () => `${MOCK_COOKIE}\n`;

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('Expected a failure');
}

describe('the client of the Waystone regtest node', () => {
  let node: WaystoneNodeMock;
  let port: number;

  beforeEach(async () => {
    node = new WaystoneNodeMock();
    port = await node.listen();
  });

  afterEach(() => node.close());

  it('allows exactly the methods of the contract', () => {
    expect([...WAYSTONE_NODE_METHODS]).toEqual([
      'getblockchaininfo',
      'getblockcount',
      'getblockhash',
      'getblock',
      'generatetoaddress',
      'generateblock',
      'scantxoutset',
      'getrawtransaction',
    ]);
  });

  it('calls the node on 127.0.0.1 with the cookie of the file, read for every call', async () => {
    const reads: string[] = [];
    const client = new WaystoneNodeClient(port, '/cookie', undefined, async (path) => {
      reads.push(path);
      return cookie();
    });
    expect(await client.getBlockchainInfo()).toEqual({ chain: 'regtest', blocks: 100, waystone_experimental: true });
    expect(await client.getBlockCount()).toBe(100);
    const [hash] = await client.generateToAddress(1, 'bcrt1zexample');
    expect(await client.getBlockHash(101)).toBe(hash);
    expect(await client.getBlock(hash)).toEqual({
      hash,
      height: 101,
      previousblockhash: node.blockHash(100),
      tx: [
        {
          txid: `coinbase-of-${hash}`,
          vout: [
            { value: 50, scriptPubKey: { hex: '' } },
            { value: 0, scriptPubKey: { hex: '6a24aa21a9ed' } },
          ],
        },
      ],
    });
    expect(await client.generateBlock('bcrt1zburn', ['00'])).toEqual({ hash: node.blockHash(102) });
    node.unspents = [{ txid: 'aa', vout: 0, scriptPubKey: '5220', amount: 1, height: 101, coinbase: true }];
    expect(await client.scanScripts(['5220aa'])).toEqual(node.unspents);
    expect(node.calls).toEqual([
      { method: 'getblockchaininfo', params: [] },
      { method: 'getblockcount', params: [] },
      { method: 'generatetoaddress', params: [1, 'bcrt1zexample'] },
      { method: 'getblockhash', params: [101] },
      { method: 'getblock', params: [hash, 2] },
      { method: 'generateblock', params: ['bcrt1zburn', ['00']] },
      { method: 'scantxoutset', params: ['start', [{ desc: 'raw(5220aa)' }]] },
    ]);
    expect(reads).toEqual(Array(7).fill('/cookie'));
  });

  it('reads the cookie file of the node by default', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'waystone-cookie-'));
    try {
      await writeFile(join(directory, '.cookie'), MOCK_COOKIE);
      expect(await new WaystoneNodeClient(port, join(directory, '.cookie')).getBlockCount()).toBe(100);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reports an error answer of the node as NodeRpcError with its reason', async () => {
    node.handlers.generateblock = () => {
      throw new MockRpcError('block-script-verify-flag-failed (Invalid Schnorr signature)');
    };
    const error = await failure(new WaystoneNodeClient(port, '/c', undefined, cookie).generateBlock('a', ['00']));
    expect(error).toBeInstanceOf(NodeRpcError);
    expect(error.message).toBe('block-script-verify-flag-failed (Invalid Schnorr signature)');
  });

  it('refuses another method and a scan of anything but hex scripts, before calling the node', async () => {
    const client = new WaystoneNodeClient(port, '/c', undefined, cookie);
    expect((await failure((client as any).call('stop', []))).message).toBe('the node method stop is not allowed');
    expect((await failure(client.scanScripts(['5220aa', 'addr(bcrt1q)']))).message).toBe(
      'scantxoutset takes only raw(<hex script>) descriptors',
    );
    expect(node.calls).toEqual([]);
  });

  it('allows only the read methods in the shared mode: no generate*, no relay', async () => {
    expect([...WAYSTONE_SHARED_NODE_METHODS]).toEqual([
      'getblockchaininfo',
      'getblockcount',
      'getblockhash',
      'getblock',
      'scantxoutset',
    ]);
    const shared = new WaystoneNodeClient(port, '/c', undefined, cookie, NODE_TIMEOUT_MS, WAYSTONE_SHARED_NODE_METHODS);
    for (const [method, call] of [
      ['generatetoaddress', () => shared.generateToAddress(1, 'bcrt1z')],
      ['generateblock', () => shared.generateBlock('bcrt1z', ['00'])],
      ['getrawtransaction', () => (shared as any).call('getrawtransaction', ['aa'])],
      ['sendrawtransaction', () => (shared as any).call('sendrawtransaction', ['00'])],
    ] as const) {
      expect((await failure(call())).message).toBe(`the node method ${method} is not allowed`);
    }
    expect(node.calls).toEqual([]);
    expect(await shared.getBlockCount()).toBe(100);
  });

  it('reports a scan that did not finish as NodeRpcError', async () => {
    node.handlers.scantxoutset = () => ({ success: false, unspents: [] });
    const error = await failure(new WaystoneNodeClient(port, '/c', undefined, cookie).scanScripts(['00']));
    expect([error instanceof NodeRpcError, error.message]).toEqual([true, 'scantxoutset did not finish']);
  });

  it('tells a node that is busy with the scan of another caller from every other error answer', async () => {
    const client = new WaystoneNodeClient(port, '/c', undefined, cookie);
    const reasons = ['Scan already in progress, use action "abort" or "status"', 'Invalid descriptor'];
    const busy: boolean[] = [];
    for (const reason of reasons) {
      node.handlers.scantxoutset = () => {
        throw new MockRpcError(reason);
      };
      const error = await failure(client.scanScripts(['00']));
      expect([error instanceof NodeRpcError, error.message]).toEqual([true, reason]);
      busy.push(error instanceof ScanBusyError);
    }
    expect(busy).toEqual([true, false]);
  });

  it.each([
    ['a missing cookie file', undefined, async () => Promise.reject(new Error('ENOENT')), 'node unreachable: ENOENT'],
    ['a wrong cookie', undefined, async () => '__cookie__:wrong', 'node answered HTTP 401 without JSON'],
  ])('reports %s as NodeUnreachableError', async (_case, post, readCookie, message) => {
    const error = await failure(new WaystoneNodeClient(port, '/c', post, readCookie).getBlockCount());
    expect([error instanceof NodeUnreachableError, error.message]).toEqual([true, message]);
  });

  it('reports a closed port, a broken answer, an answer without result and a timeout as NodeUnreachableError', async () => {
    await node.close();
    const closed = await failure(new WaystoneNodeClient(port, '/c', undefined, cookie).getBlockCount());
    expect(closed).toBeInstanceOf(NodeUnreachableError);
    expect(closed.message).toMatch(/^node unreachable: .*ECONNREFUSED/);

    node = new WaystoneNodeMock();
    port = await node.listen();
    node.handlers.getblockcount = () => {
      throw new Error('crash');
    };
    const broken = await failure(new WaystoneNodeClient(port, '/c', undefined, cookie).getBlockCount());
    expect([broken instanceof NodeUnreachableError, broken.message]).toEqual([
      true,
      'node answered HTTP 500 without JSON',
    ]);

    const noResult = await failure(
      new WaystoneNodeClient(port, '/c', async () => ({ status: 200, body: '{"error":null}' }), cookie).getBlockCount(),
    );
    expect(noResult.message).toBe('node answered HTTP 200 without a result');
    const notOk = await failure(
      new WaystoneNodeClient(port, '/c', async () => ({ status: 503, body: '{"result":1}' }), cookie).getBlockCount(),
    );
    expect(notOk.message).toBe('node answered HTTP 503 without a result');

    // A server that never answers.
    const silent = createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    try {
      const silentPort = (silent.address() as AddressInfo).port;
      const timeout = await failure(postJson(silentPort, 'a:b', '{}', 50));
      expect(timeout.message).toBe('the node did not answer in time');
      const slow = await failure(new WaystoneNodeClient(silentPort, '/c', undefined, cookie, 50).getBlockCount());
      expect([slow instanceof NodeUnreachableError, slow.message]).toEqual([
        true,
        'node unreachable: the node did not answer in time',
      ]);
    } finally {
      silent.closeAllConnections();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });

  it('ends a call whose answer goes on forever, and one whose answer breaks off', async () => {
    node.dripping.add('getblockcount');
    const dripping = await failure(new WaystoneNodeClient(port, '/c', undefined, cookie, 100).getBlockCount());
    expect([dripping instanceof NodeUnreachableError, dripping.message]).toEqual([
      true,
      'node unreachable: the node did not answer in time',
    ]);

    const breaking = createServer((request, response) => {
      // After the whole request: a connection closed with unread bytes would be reset instead.
      request.resume().on('end', () => {
        response.writeHead(200, { 'content-length': '100' });
        response.write('{', () => response.destroy());
      });
    });
    await new Promise<void>((resolve) => breaking.listen(0, '127.0.0.1', resolve));
    try {
      const breakingPort = (breaking.address() as AddressInfo).port;
      const broken = await failure(new WaystoneNodeClient(breakingPort, '/c', undefined, cookie).getBlockCount());
      expect([broken instanceof NodeUnreachableError, broken.message]).toEqual([true, 'node unreachable: aborted']);
    } finally {
      breaking.closeAllConnections();
      await new Promise<void>((resolve) => breaking.close(() => resolve()));
    }
  });

  it('ends a call whose answer is larger than its limit, and takes one of exactly the limit', async () => {
    let closed = 0;
    let body = '';
    const server = createServer((request, response) => {
      response.on('close', () => (closed += 1));
      request.resume().on('end', () => {
        response.writeHead(200);
        // The end is sent only for an answer within the limit: a larger one ends by the client alone.
        if (body.length > 1000) {
          response.write(body);
        } else {
          response.end(body);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const serverPort = (server.address() as AddressInfo).port;
      const limited: PostJson = (to, auth, call, timeoutMs) => postJson(to, auth, call, timeoutMs, 1000);
      const client = new WaystoneNodeClient(serverPort, '/c', limited, cookie);
      body = '{"result":7}'.padEnd(1000);
      expect(await client.getBlockCount()).toBe(7);
      body = '{"result":7}'.padEnd(1001);
      const large = await failure(client.getBlockCount());
      expect([large instanceof NodeAnswerTooLargeError && large instanceof NodeUnreachableError, large.message]).toEqual([
        true,
        'node unreachable: the answer is larger than 1000 bytes',
      ]);
      await pollUntil(() => closed === 2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('takes less from a scan than from a block, both far below the memory of the service', async () => {
    const limits: number[] = [];
    const post: PostJson = async (_port, _auth, body, _timeoutMs, maxBytes) => {
      limits.push(maxBytes);
      const scan = JSON.parse(body).method === 'scantxoutset';
      return { status: 200, body: JSON.stringify({ result: scan ? { success: true, unspents: [] } : {} }) };
    };
    const client = new WaystoneNodeClient(port, '/c', post, cookie);
    await client.getBlock('aa');
    await client.scanScripts(['00']);
    expect(limits).toEqual([NODE_ANSWER_LIMIT_BYTES, SCAN_ANSWER_LIMIT_BYTES]);
    expect(limits).toEqual([32 * 1024 * 1024, 16 * 1024 * 1024]);
  });

  it('tells a call its own limit ended from one the time of the run ended', async () => {
    node.dripping.add('getblockcount');
    const client = new WaystoneNodeClient(port, '/c', undefined, cookie, 50);
    const kinds: boolean[][] = [];
    for (const left of [10_000, 20]) {
      const error = await failure(client.within(() => left).getBlockCount());
      expect(error.message).toBe('node unreachable: the node did not answer in time');
      kinds.push([error instanceof NodeLateError, error instanceof RunOverError]);
    }
    expect(kinds).toEqual([
      [true, false],
      [false, true],
    ]);
  });

  it('gives a call of a run at most what is left of it, and asks nothing with nothing left', async () => {
    const limits: number[] = [];
    const post: PostJson = async (_port, _auth, _body, timeoutMs) => {
      limits.push(timeoutMs);
      return { status: 200, body: '{"result":7}' };
    };
    let left = 2_000;
    const client = new WaystoneNodeClient(port, '/c', post, cookie, 1_000, WAYSTONE_SHARED_NODE_METHODS);
    const run = client.within(() => left);
    expect(await run.getBlockCount()).toBe(7);
    left = 400;
    expect(await run.getBlockCount()).toBe(7);
    left = 0;
    const error = await failure(run.getBlockCount());
    expect([error instanceof RunOverError, error.message]).toEqual([true, `node unreachable: ${RUN_TIME_USED_UP}`]);
    expect(limits).toEqual([1_000, 400]);
    // The methods stay those of the client.
    expect((await failure(run.generateToAddress(1, 'bcrt1z'))).message).toBe(
      'the node method generatetoaddress is not allowed',
    );
  });
});
