import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_SATS,
  NodeResultError,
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
  satsOf,
  tipOf,
} from '../../../src/sync/waystone/waystone-node-client';
import { WaystoneStopped } from '../../../src/sync/waystone/waystone-http';
import { pollUntil } from '../../support/poll';
import {
  COINBASE_INPUT,
  MOCK_COOKIE,
  MockRpcError,
  WaystoneNodeMock,
  inputOf,
  mockTxid,
  scanOf,
} from '../support/waystone-node-mock';

const cookie = async () => `${MOCK_COOKIE}\n`;
const HASH = 'ab'.repeat(32);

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
      'getrpcinfo',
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
    const info = await client.getBlockchainInfo();
    expect(info).toEqual({
      chain: 'regtest',
      blocks: 100,
      bestblockhash: node.blockHash(100),
      waystone_rules_version: 3,
    });
    expect(tipOf(info)).toEqual({ hash: node.blockHash(100), height: 100 });
    expect(await client.getBlockCount()).toBe(100);
    const [hash] = await client.generateToAddress(1, 'bcrt1zexample');
    expect(await client.getBlockHash(101)).toBe(hash);
    expect(await client.getBlock(hash)).toEqual({
      hash,
      height: 101,
      previousblockhash: node.blockHash(100),
      tx: [
        {
          txid: mockTxid(`coinbase-of-${hash}`),
          coinbase: true,
          feeSats: null,
          spends: [],
          vout: [
            { valueSats: 5_000_000_000, script: '' },
            { valueSats: 0, script: '6a24aa21a9ed' },
          ],
        },
      ],
    });
    expect(await client.generateBlock('bcrt1zburn', ['00'])).toEqual({ hash: node.blockHash(102) });
    node.unspents = [{ txid: HASH, vout: 0, scriptPubKey: '5220aa', amount: 1, height: 101, coinbase: true }];
    expect(await client.scanScripts(['5220aa'])).toEqual({
      hash: node.blockHash(102),
      height: 102,
      unspents: [
        {
          txid: HASH,
          vout: 0,
          scriptPubKey: '5220aa',
          amountSats: 100_000_000,
          blockHash: hash,
          height: 101,
          coinbase: true,
        },
      ],
    });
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
    expect(error).not.toBeInstanceOf(NodeResultError);
    expect(error).toMatchObject({ message: 'block-script-verify-flag-failed (Invalid Schnorr signature)', code: -25 });
  });

  it.each<[string, object]>([
    ['another id', { result: null, error: { code: -25, message: 'no' }, id: 2 }],
    ['the id as text', { result: null, error: { code: -25, message: 'no' }, id: '1' }],
    ['no id', { result: null, error: { code: -25, message: 'no' } }],
    ['a result of another call', { result: 'ab'.repeat(32), error: null, id: 0 }],
  ])('takes an answer with %s for no answer to its call', async (_case, body) => {
    const post = async () => ({ status: 200, body: JSON.stringify(body) });
    const error = await failure(new WaystoneNodeClient(port, '/c', post, cookie).generateBlock('a', ['00']));
    expect([error instanceof NodeResultError, error.message]).toEqual([
      true,
      'the node answered another call than the one of generateblock',
    ]);
  });

  it.each<[string, unknown, unknown]>([
    ['no object', 'no', null],
    ['false', false, null],
    ['no code', { message: 'no' }, null],
    ['a code that is no number', { code: '-25', message: 'no' }, null],
    ['no message', { code: -25 }, null],
    ['a message that is no text', { code: -25, message: { text: 'no' } }, null],
    ['a result beside it', { code: -25, message: 'no' }, { hash: 'ab'.repeat(32) }],
  ])('takes an error with %s for no refusal', async (_case, error, result) => {
    const post = async () => ({ status: 500, body: JSON.stringify({ result, error, id: 1 }) });
    const caught = await failure(new WaystoneNodeClient(port, '/c', post, cookie).generateBlock('a', ['00']));
    expect([caught instanceof NodeResultError, caught.message]).toEqual([
      true,
      'the node answered generateblock with a malformed error',
    ]);
  });

  it.each<[string, number | null]>([
    ['0', 0],
    ['0.00000000', 0],
    ['0.1', 10_000_000],
    ['0.29', 29_000_000],
    ['50.00000000', 5_000_000_000],
    ['0.00000001', 1],
    ['1e-8', 1],
    ['1E-08', 1],
    ['12.5e-1', 125_000_000],
    ['2.1e7', MAX_SATS],
    ['1e+1', 1_000_000_000],
    ['20999999.97690000', 2_099_999_997_690_000],
    ['20999999.99999999', MAX_SATS - 1],
    ['21000000', MAX_SATS],
    // Zeros behind the last sat change nothing.
    ['0.000000010', 1],
    ['0e-99', 0],
    // No whole number of sats.
    ['0.000000001', null],
    ['1e-9', null],
    ['1.000000001', null],
    ['0.123456785', null],
    ['1e-99', null],
    // More than there is, less than nothing, and no number.
    ['21000000.00000001', null],
    ['1e8', null],
    ['9e999', null],
    ['-0.00000001', null],
    ['', null],
    ['1.', null],
    ['0x1', null],
  ])('reads %s BTC by its digits, never as a float', (btc, sats) => {
    expect(satsOf(btc)).toBe(sats);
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

  it.each([[{ success: false, unspents: [] }], [{ success: 'true', unspents: [] }], [null]])(
    'reports a scan that did not finish (%j) as NodeRpcError',
    async (answer) => {
      node.handlers.scantxoutset = () => answer;
      const error = await failure(new WaystoneNodeClient(port, '/c', undefined, cookie).scanScripts(['00']));
      expect([error instanceof NodeRpcError, error.message]).toEqual([true, 'scantxoutset did not finish']);
    },
  );

  describe('a malformed result', () => {
    const TXID = 'cd'.repeat(32);
    const OLD = 'ef'.repeat(32);
    const unspent = {
      txid: TXID,
      vout: 0,
      scriptPubKey: '5220',
      amount: 1,
      blockhash: HASH,
      height: 1,
      coinbase: false,
    };
    const full = { ...unspent, amount: 21_000_000 };
    const scan = { success: true, height: 1, bestblock: HASH, ...scanOf([unspent]) };
    const output = { n: 0, value: 1, scriptPubKey: { hex: '51' } };
    const tx = { txid: TXID, vin: [COINBASE_INPUT], vout: [output] };
    /** Another transaction of the block: it spends an output, and the node names its fee. */
    const spend = { txid: HASH, vin: [inputOf(HASH)], vout: [output], fee: 0.00001 };
    const block = { hash: HASH, height: 1, previousblockhash: HASH, nTx: 1, tx: [tx] };
    const active = (...methods: unknown[]) => ({ active_commands: methods.map((method) => ({ method, duration: 1 })) });
    const calls: Record<string, (client: WaystoneNodeClient) => Promise<unknown>> = {
      getblockchaininfo: (client) => client.getBlockchainInfo().then(tipOf),
      getblockcount: (client) => client.getBlockCount(),
      getblockhash: (client) => client.getBlockHash(1),
      getblock: (client) => client.getBlock(HASH, 1),
      getrpcinfo: (client) => client.isMining(),
      scantxoutset: (client) => client.scanScripts(['5220']),
      waitfornewblock: (client) => client.waitForTipChange(undefined, 1),
    };
    const answered = (method: string, result: unknown) => {
      node.handlers[method] = () => result;
      return calls[method](new WaystoneNodeClient(port, '/c', undefined, cookie));
    };

    it.each<[string, unknown[]]>([
      [
        'getblockchaininfo',
        [
          null,
          'regtest',
          { blocks: 1 },
          { bestblockhash: HASH },
          { blocks: '1', bestblockhash: HASH },
          { blocks: 1.5, bestblockhash: HASH },
          { blocks: 1, bestblockhash: 'ab' },
        ],
      ],
      ['getblockcount', [null, '100', 1.5, -1, 2 ** 31]],
      ['getblockhash', [null, 5, 'ab', HASH.toUpperCase()]],
      [
        'getblock',
        [
          null,
          // Another block than the one asked for.
          { ...block, hash: undefined },
          { ...block, hash: TXID },
          { ...block, height: 2 },
          { ...block, height: '1' },
          { ...block, height: 0, previousblockhash: undefined },
          { ...block, previousblockhash: undefined },
          { ...block, previousblockhash: 'ab' },
          { ...block, tx: undefined },
          { ...block, tx: [] },
          { ...block, tx: [null] },
          { ...block, tx: [{ ...tx, txid: 5 }] },
          { ...block, tx: [{ ...tx, txid: 'aa' }] },
          { ...block, tx: [{ txid: TXID }] },
          // A transaction without outputs, alone and beside a complete one.
          { ...block, tx: [{ ...tx, vout: [] }] },
          { ...block, nTx: 2, tx: [tx, { ...spend, vout: [] }] },
          // Fewer transactions than the block has, more, and no count: what is missing is never taken for not mined.
          { ...block, nTx: 2 },
          { ...block, tx: [tx, spend] },
          { ...block, nTx: undefined },
          { ...block, nTx: '1' },
          // A first transaction that is no coinbase: it spends an output, has another input, or none.
          { ...block, tx: [{ ...tx, vin: [inputOf(TXID)] }] },
          { ...block, tx: [{ ...tx, vin: [COINBASE_INPUT, inputOf(TXID)] }] },
          { ...block, tx: [{ ...tx, vin: [{ ...COINBASE_INPUT, ...inputOf(TXID) }] }] },
          { ...block, tx: [{ ...tx, vin: [] }] },
          { ...block, tx: [{ ...tx, vin: [null] }] },
          { ...block, tx: [{ ...tx, vin: undefined }] },
          // A coinbase at another place, one output spent twice, and an input or a fee that is none.
          { ...block, nTx: 2, tx: [tx, { ...spend, vin: [COINBASE_INPUT] }] },
          { ...block, nTx: 3, tx: [tx, spend, { ...spend, txid: OLD }] },
          { ...block, nTx: 2, tx: [tx, { ...spend, vin: [{ txid: 'aa', vout: 0 }] }] },
          { ...block, nTx: 2, tx: [tx, { ...spend, vin: [] }] },
          { ...block, nTx: 2, tx: [tx, { ...spend, fee: -0.00001 }] },
          { ...block, nTx: 2, tx: [tx, { ...spend, fee: '0' }] },
          { ...block, tx: [{ ...tx, vout: [null] }] },
          { ...block, tx: [{ ...tx, vout: [{ ...output, value: '1' }] }] },
          { ...block, tx: [{ ...tx, vout: [{ ...output, value: -1 }] }] },
          { ...block, tx: [{ ...tx, vout: [{ n: 0, value: 1 }] }] },
          { ...block, tx: [{ ...tx, vout: [{ ...output, scriptPubKey: { hex: 'x' } }] }] },
          // A fraction of a sat, more than there is, and outputs that are more than that together.
          { ...block, tx: [{ ...tx, vout: [{ ...output, value: 0.000000015 }] }] },
          { ...block, tx: [{ ...tx, vout: [{ ...output, value: 21_000_000.5 }] }] },
          {
            ...block,
            tx: [
              {
                ...tx,
                vout: [
                  { ...output, value: 21_000_000 },
                  { ...output, n: 1 },
                ],
              },
            ],
          },
          // The same transaction or the same output twice, and an output at another index than it says.
          { ...block, nTx: 2, tx: [tx, { ...spend, txid: TXID }] },
          { ...block, tx: [{ ...tx, vout: [output, output] }] },
          { ...block, tx: [{ ...tx, vout: [{ ...output, n: 1 }] }] },
          { ...block, tx: [{ ...tx, vout: [{ ...output, n: undefined }] }] },
        ],
      ],
      [
        'getrpcinfo',
        [
          null,
          {},
          { active_commands: null },
          { active_commands: [] },
          { active_commands: [null] },
          active('getblock'),
          active('getrpcinfo', 5),
        ],
      ],
      [
        'scantxoutset',
        [
          { ...scan, height: undefined },
          { ...scan, height: '1' },
          { ...scan, height: 1.5 },
          { ...scan, bestblock: undefined },
          { ...scan, unspents: undefined },
          // Fewer outputs than the total is the sum of, more, and no total or count: a balance is never erased by them.
          { ...scan, unspents: [] },
          { ...scan, ...scanOf([unspent, { ...unspent, vout: 1 }]), unspents: [unspent] },
          { ...scan, txouts: 2, unspents: [unspent, { ...unspent, vout: 1 }] },
          { ...scan, total_amount: undefined },
          { ...scan, total_amount: '1' },
          { ...scan, txouts: 0 },
          { ...scan, txouts: undefined },
          { ...scan, txouts: 1.5 },
          { ...scan, unspents: [null] },
          { ...scan, unspents: [{ ...unspent, txid: 5 }] },
          { ...scan, unspents: [{ ...unspent, txid: 'aa' }] },
          { ...scan, unspents: [{ ...unspent, vout: 'x' }] },
          { ...scan, unspents: [{ ...unspent, vout: -1 }] },
          { ...scan, unspents: [{ ...unspent, scriptPubKey: null }] },
          // A script nobody asked for.
          { ...scan, unspents: [{ ...unspent, scriptPubKey: '5221' }] },
          { ...scan, unspents: [{ ...unspent, amount: '1' }] },
          { ...scan, unspents: [{ ...unspent, amount: -1 }] },
          { ...scan, unspents: [{ ...unspent, amount: 0.000000015 }] },
          { ...scan, unspents: [{ ...unspent, amount: 21_000_001 }] },
          { ...scan, ...scanOf([full, { ...unspent, vout: 1 }]) },
          { ...scan, unspents: [{ ...unspent, vout: 2 ** 31 }] },
          // No block, a block that is not the one of its height, and one block at two heights.
          { ...scan, unspents: [{ ...unspent, blockhash: undefined }] },
          { ...scan, unspents: [{ ...unspent, blockhash: 'ab' }] },
          { ...scan, unspents: [{ ...unspent, blockhash: OLD }] },
          { ...scan, unspents: [{ ...unspent, height: 0 }] },
          {
            ...scan,
            height: 5,
            ...scanOf([
              { ...unspent, blockhash: OLD },
              { ...unspent, txid: OLD, blockhash: OLD, height: 2 },
            ]),
          },
          // One transaction in two blocks, or a coinbase in one output only.
          { ...scan, ...scanOf([unspent, { ...unspent, vout: 1, blockhash: OLD, height: 0 }]) },
          { ...scan, ...scanOf([unspent, { ...unspent, vout: 1, coinbase: true }]) },
          // The same output twice, also with another amount.
          { ...scan, ...scanOf([unspent, unspent]) },
          { ...scan, ...scanOf([unspent, { ...unspent, amount: 2 }]) },
          { ...scan, unspents: [{ ...unspent, height: null }] },
          { ...scan, unspents: [{ ...unspent, height: 2 }] },
          // Taken for no coinbase, it would be spent before it is mature.
          { ...scan, unspents: [{ ...unspent, coinbase: 'true' }] },
          { ...scan, unspents: [{ ...unspent, coinbase: undefined }] },
          { ...scan, unspents: [{ ...unspent, coinbase: 1 }] },
        ],
      ],
      ['waitfornewblock', [null, { hash: 'hash', height: 1 }, { hash: HASH }, { hash: HASH, height: 1.5 }]],
    ])('of %s is an error of the node, never a value', async (method, results) => {
      for (const result of results) {
        const error = await failure(answered(method, result));
        expect([error instanceof NodeRpcError, error.message]).toEqual([
          true,
          `the node answered ${method} with a malformed result`,
        ]);
      }
    });

    it.each<[string, (client: WaystoneNodeClient) => Promise<unknown>, unknown[]]>([
      [
        'generatetoaddress',
        (client) => client.generateToAddress(1, 'bcrt1z'),
        [null, HASH, [], [null], ['ab'], [HASH, HASH]],
      ],
      ['generateblock', (client) => client.generateBlock('bcrt1z', ['00']), [null, HASH, {}, { hash: 'ab' }]],
    ])('of %s is an error of the node, told apart from a refusal', async (method, call, results) => {
      for (const result of results) {
        node.handlers[method] = () => result;
        const error = await failure(call(new WaystoneNodeClient(port, '/c', undefined, cookie)));
        expect(error).toBeInstanceOf(NodeRpcError);
        expect([error instanceof NodeResultError, error.message]).toEqual([
          true,
          `the node answered ${method} with a malformed result`,
        ]);
      }
    });

    it('is told apart from a well-formed one', async () => {
      const read = {
        hash: HASH,
        height: 1,
        previousblockhash: HASH,
        tx: [
          { txid: TXID, coinbase: true, feeSats: null, spends: [], vout: [{ valueSats: 100_000_000, script: '51' }] },
        ],
      };
      expect(await answered('getblock', block)).toEqual(read);
      // An output may have an empty script and pay nothing.
      const empty = { ...spend, vout: [{ n: 0, value: 0, scriptPubKey: { hex: '' } }] };
      const spends = [`${mockTxid(`input-of-${HASH}`)}:0`];
      const other = { txid: HASH, coinbase: false, spends, vout: [{ valueSats: 0, script: '' }] };
      expect(await answered('getblock', { ...block, nTx: 2, tx: [tx, empty] })).toEqual({
        ...read,
        tx: [...read.tx, { ...other, feeSats: 1_000 }],
      });
      // A fee the node does not name is not known, and never 0.
      expect(await answered('getblock', { ...block, nTx: 2, tx: [tx, { ...empty, fee: undefined }] })).toEqual({
        ...read,
        tx: [...read.tx, { ...other, feeSats: null }],
      });
      // The genesis block has no parent; without a height the block of the hash is taken at its own.
      node.handlers.getblock = () => ({ hash: HASH, height: 0, nTx: 1, tx: block.tx });
      expect(await new WaystoneNodeClient(port, '/c', undefined, cookie).getBlock(HASH)).toEqual({
        hash: HASH,
        height: 0,
        tx: read.tx,
      });
      // The node lists the calls it works on, this one among them.
      expect(await answered('getrpcinfo', active('getrpcinfo'))).toBe(false);
      expect(await answered('getrpcinfo', active('waitfornewblock', 'getrpcinfo'))).toBe(false);
      expect(await answered('getrpcinfo', active('generatetoaddress', 'getrpcinfo'))).toBe(true);
      expect(await answered('getrpcinfo', active('getrpcinfo', 'generateblock'))).toBe(true);
      expect(await answered('scantxoutset', scan)).toEqual({
        hash: HASH,
        height: 1,
        unspents: [
          {
            txid: TXID,
            vout: 0,
            scriptPubKey: '5220',
            amountSats: 100_000_000,
            blockHash: HASH,
            height: 1,
            coinbase: false,
          },
        ],
      });
      // Two outputs of one transaction, and all there is.
      const both = [full, { ...unspent, vout: 1, amount: 0 }];
      expect(await answered('scantxoutset', { ...scan, ...scanOf(both) })).toMatchObject({
        unspents: [{ amountSats: MAX_SATS }, { amountSats: 0 }],
      });
      // The chain has other outputs as well, which the node looked at.
      expect(await answered('scantxoutset', { ...scan, ...scanOf([]), txouts: 9 })).toMatchObject({ unspents: [] });
    });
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
      new WaystoneNodeClient(
        port,
        '/c',
        async () => ({ status: 200, body: '{"error":null,"id":1}' }),
        cookie,
      ).getBlockCount(),
    );
    expect(noResult.message).toBe('node answered HTTP 200 without a result');
    const nothing = await failure(
      new WaystoneNodeClient(port, '/c', async () => ({ status: 200, body: 'null' }), cookie).getBlockCount(),
    );
    expect([nothing instanceof NodeUnreachableError, nothing.message]).toEqual([
      false,
      'the node answered another call than the one of getblockcount',
    ]);
    const notOk = await failure(
      new WaystoneNodeClient(
        port,
        '/c',
        async () => ({ status: 503, body: '{"result":1,"id":1}' }),
        cookie,
      ).getBlockCount(),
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
      const limited: PostJson = (...args) => postJson(args[0], args[1], args[2], args[3], args[4], 1000);
      const client = new WaystoneNodeClient(serverPort, '/c', limited, cookie);
      body = '{"result":7,"id":1}'.padEnd(1000);
      expect(await client.getBlockCount()).toBe(7);
      body = '{"result":7,"id":2}'.padEnd(1001);
      const large = await failure(client.getBlockCount());
      expect([
        large instanceof NodeAnswerTooLargeError && large instanceof NodeUnreachableError,
        large.message,
      ]).toEqual([true, 'node unreachable: the answer is larger than 1000 bytes']);
      await pollUntil(() => closed === 2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('takes less from a scan than from a block, both far below the memory of the service', async () => {
    const limits: number[] = [];
    const post: PostJson = async (_port, _auth, body, _timeoutMs, _signal, maxBytes) => {
      limits.push(maxBytes as number);
      const { id } = JSON.parse(body);
      return { status: 200, body: JSON.stringify({ result: 7, error: null, id }) };
    };
    const client = new WaystoneNodeClient(port, '/c', post, cookie);
    // The limit is the one of the call, whatever the node answers.
    await client.getBlockCount();
    await failure(client.scanScripts(['00']));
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

  it.each([
    ['its own end', false],
    ['the stop of the service', true],
  ])('ends a call under way by %s, also where a client has both, and leaves the other clients', async (_case, all) => {
    node.dripping.add('getblockcount');
    const stop = new AbortController();
    const end = new AbortController();
    const client = new WaystoneNodeClient(
      port,
      '/c',
      undefined,
      cookie,
      1_000,
      WAYSTONE_SHARED_NODE_METHODS,
      stop.signal,
    );
    const ended = failure(client.within(() => 1_000, end.signal).getBlockCount());
    await pollUntil(() => node.methods().includes('getblockcount'));
    (all ? stop : end).abort();
    expect(await ended).toBeInstanceOf(WaystoneStopped);
    node.dripping.clear();
    if (!all) {
      expect(await client.getBlockCount()).toBe(node.height);
    }
    const alone = new WaystoneNodeClient(port, '/c', undefined, cookie).within(() => 1_000, end.signal);
    const answer = all ? await alone.getBlockCount() : await failure(alone.getBlockCount());
    expect(answer instanceof WaystoneStopped).toBe(!all);
  });

  it('gives a call of a run at most what is left of it, and asks nothing with nothing left', async () => {
    const limits: number[] = [];
    const post: PostJson = async (_port, _auth, body, timeoutMs) => {
      limits.push(timeoutMs);
      // The client takes only the answer to its own request.
      const { id } = JSON.parse(body) as { id: unknown };
      return { status: 200, body: JSON.stringify({ result: 7, id }) };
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
