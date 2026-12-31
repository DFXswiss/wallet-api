import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NodeRpcError,
  NODE_TIMEOUT_MS,
  NodeUnreachableError,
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
      'waitfornewblock',
    ]);
  });

  it('holds one call open until the tip is another block, or answers the tip when the wait ends', async () => {
    const client = new WaystoneNodeClient(port, '/c', undefined, cookie);
    expect(await client.waitForTipChange(undefined, 20_000)).toEqual({ hash: node.blockHash(100), height: 100 });
    expect(node.calls).toEqual([{ method: 'waitfornewblock', params: [20_000, '0'.repeat(64)] }]);
    const waiting = client.waitForTipChange(node.blockHash(100), 20_000);
    await pollUntil(() => node.calls.length === 2);
    const hash = node.mineTxids([]);
    expect(await waiting).toEqual({ hash, height: 101 });
    expect(await client.waitForTipChange(hash, 1)).toEqual({ hash, height: 101 });
    expect(node.calls.at(-1)).toEqual({ method: 'waitfornewblock', params: [1, hash] });
  });

  it('ends an open call at the signal', async () => {
    const stopping = new AbortController();
    const client = new WaystoneNodeClient(port, '/c', undefined, cookie);
    const waiting = failure(client.waitForTipChange(node.blockHash(100), 20_000, stopping.signal));
    await pollUntil(() => node.calls.length === 1);
    stopping.abort();
    expect(await waiting).toBeInstanceOf(NodeUnreachableError);
  });

  it('calls the node on 127.0.0.1 with the cookie of the file, read for every call', async () => {
    const reads: string[] = [];
    const client = new WaystoneNodeClient(port, '/cookie', undefined, async (path) => {
      reads.push(path);
      return cookie();
    });
    expect(await client.getBlockchainInfo()).toEqual({ chain: 'regtest', blocks: 100, waystone_rules_version: 3 });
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
    expect(await client.scanScripts(['5220aa'])).toEqual({ height: 102, unspents: node.unspents });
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
      'waitfornewblock',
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
});
