import { createHash } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { Server, createServer } from 'node:http';
import { WAYSTONE_GENESIS_HASH } from '../../../src/waystone/drafts';
import { p2mrScriptOfAddress } from '../../../src/waystone/live/live-keys';

type Handler = (params: unknown[]) => unknown;
type Output = { n: number; value: number; scriptPubKey: { hex: string } };
type Input = { coinbase: string; sequence: number } | { txid: string; vout: number };
type Transaction = { txid: string; vin: Input[]; vout: Output[]; fee?: number };

/** The input of a coinbase as the node writes it: the null outpoint is its script, without a txid and an index. */
export const COINBASE_INPUT: Input = { coinbase: '51', sequence: 0 };

/** The input of any other transaction of the mock: an output nothing else spends. */
export const inputOf = (txid: string): Input => ({ txid: mockTxid(`input-of-${txid}`), vout: 0 });

/** The unspent outputs of an answer of `scantxoutset`, with the counts and the total the node gives for them. */
export const scanOf = <T extends { amount: number }>(unspents: T[]) => ({
  txouts: unspents.length,
  unspents,
  total_amount: unspents.reduce((sats, { amount }) => sats + Math.round(amount * 1e8), 0) / 1e8,
});

/** The cookie the mock accepts (Basic auth of `__cookie__:<secret>`, as bitcoind writes it). */
export const MOCK_COOKIE = '__cookie__:mock-secret';

/**
 * An error a handler throws to make the mock answer a JSON-RPC error, as bitcoind does with HTTP 500; by default with the
 * code of a transaction the consensus refuses (`RPC_VERIFY_ERROR`).
 */
export class MockRpcError extends Error {
  constructor(
    message: string,
    readonly code = -25,
  ) {
    super(message);
  }
}

/** The error of `getblock` for a block the node does not know. */
export const blockNotFound = () => new MockRpcError('Block not found', -5);

/** The txid a transaction of this name has in the mock: a name of 64 hex digits is one, any other is hashed. */
export function mockTxid(name: string): string {
  return /^[0-9a-f]{64}$/.test(name) ? name : createHash('sha256').update(name).digest('hex');
}

/**
 * The genesis block of the standard regtest chain, on which the node of the earlier rules generation runs.
 */
export const REGTEST_GENESIS_HASH = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';

/**
 * A patched Waystone regtest node for tests: JSON-RPC 1.0 over HTTP on 127.0.0.1, with the cookie of `MOCK_COOKIE`.
 * Methods answer from `handlers` (a thrown `MockRpcError` is a JSON-RPC error, any other error HTTP 500 without a
 * body); `calls` records every call. By default it keeps a tiny chain: blocks mined by `generatetoaddress` and
 * `generateblock` raise the height, `scantxoutset` answers those of `unspents` with a script asked for, each with the
 * block of its height, which `getblock` answers with that output (a coinbase one is of its first transaction), and
 * `waitfornewblock` holds its answer back until the tip is another block than the one named (by such a block or
 * `invalidate`) or the end of its wait.
 */
export class WaystoneNodeMock {
  private readonly server: Server;
  readonly calls: { method: string; params: unknown[] }[] = [];
  height = 100;
  chain = 'regtest';
  /** What `getblockchaininfo` says about the rules of the node. */
  rules: Record<string, unknown> = { waystone_rules_version: 3 };
  genesis = WAYSTONE_GENESIS_HASH;
  unspents: { txid: string; vout: number; scriptPubKey: string; amount: number; height: number; coinbase: boolean }[] =
    [];
  /** Raw transactions `generateblock` refuses, with the node's reason. */
  readonly rejects = new Map<string, string>();
  /** The txid of each raw transaction `generateblock` may get (the mock does not compute txids). */
  readonly txids = new Map<string, string>();
  /** The transactions besides the coinbase of each block `generateblock` mined, by block hash. */
  readonly blocks = new Map<string, string[]>();
  /** The inputs of a mined transaction by its txid; one that is not here spends an output nothing else spends. */
  readonly inputs = new Map<string, { txid: string; vout: number }[]>();
  /** Methods whose answer goes on forever, one space every 5 ms: a node that is slow but never silent. */
  readonly dripping = new Set<string>();
  /** The subsidy of a coinbase in BTC (0 once regtest halved it away). */
  subsidy = 50;
  /** The address the coinbase of each block `generatetoaddress` mined pays. */
  readonly coinbaseTo = new Map<string, string>();
  handlers: Record<string, Handler> = {
    getblockchaininfo: () => ({
      chain: this.chain,
      blocks: this.height,
      bestblockhash: this.blockHash(this.height),
      ...this.rules,
    }),
    getblockcount: () => this.height,
    getblockhash: ([height]) => this.blockHash(height as number),
    getblock: ([hash]) => {
      this.failIfAsked(this.heightOf(String(hash)));
      const tx = this.withUnspents(String(hash), [
        // A coinbase pays the subsidy to the address it was mined to, and the witness commitment (0 sats).
        {
          txid: mockTxid(`coinbase-of-${String(hash)}`),
          vin: [COINBASE_INPUT],
          vout: [
            { n: 0, value: this.subsidy, scriptPubKey: { hex: this.scriptOf(this.coinbaseTo.get(String(hash))) } },
            { n: 1, value: 0, scriptPubKey: { hex: '6a24aa21a9ed' } },
          ],
        },
        ...(this.blocks.get(String(hash)) ?? []).map((txid) => ({
          txid,
          vin: this.inputs.get(txid) ?? [inputOf(txid)],
          vout: [{ n: 0, value: 0.0001, scriptPubKey: { hex: '51' } }],
          fee: 0,
        })),
      ]);
      return {
        hash,
        height: this.heightOf(String(hash)),
        ...(hash === this.genesis ? {} : { previousblockhash: this.parentOf(String(hash)) }),
        nTx: tx.length,
        tx,
      };
    },
    generatetoaddress: ([blocks, address]) =>
      Array.from({ length: blocks as number }, () => {
        const hash = this.extend();
        this.coinbaseTo.set(hash, address as string);
        return hash;
      }),
    generateblock: ([, transactions]) => {
      const raw = (transactions as string[])[0];
      const reason = this.rejects.get(raw);
      if (reason) {
        throw new MockRpcError(reason);
      }
      return { hash: this.mine(raw) };
    },
    scantxoutset: ([, descriptors]) => ({
      success: true,
      height: this.height,
      bestblock: this.blockHash(this.height),
      ...scanOf(
        this.unspents
          .filter((unspent) =>
            (descriptors as { desc: string }[]).some(({ desc }) => desc === `raw(${unspent.scriptPubKey})`),
          )
          .map((unspent) => ({ ...unspent, blockhash: this.blockHash(unspent.height) })),
      ),
    }),
    // The calls the node works on; it always works on this one.
    getrpcinfo: () => ({ active_commands: [{ method: 'getrpcinfo', duration: 1 }], logpath: '' }),
    waitfornewblock: async ([waitMs, known = this.blockHash(this.height)]) => {
      const waited = new Promise<void>((resolve) => setTimeout(resolve, waitMs as number).unref());
      let over = false;
      void waited.then(() => (over = true));
      while (this.blockHash(this.height) === known && !over) {
        await Promise.race([waited, new Promise<void>((resolve) => this.waiting.push(resolve))]);
      }
      return { hash: this.blockHash(this.height), height: this.height };
    },
  };
  /** The open calls of `waitfornewblock`, which look at the chain again after every change of it. */
  private waiting: (() => void)[] = [];

  /** Answers as the node of the earlier rules generation: its own flag, no rules version, the standard genesis block. */
  asEarlierGeneration(): void {
    this.rules = { waystone_experimental: true };
    this.genesis = REGTEST_GENESIS_HASH;
  }

  /** Makes the next `getblock` of a block at `height` fail with this error. */
  failBlock(height: number, error: Error): void {
    this.failures.set(height, error);
  }

  private readonly failures = new Map<number, Error>();

  private failIfAsked(height: number): void {
    const error = this.failures.get(height);
    this.failures.delete(height);
    if (error) {
      throw error;
    }
  }

  /** The transactions of a block of the best chain with those of `unspents` at its height, each output at its index. */
  private withUnspents(hash: string, transactions: Transaction[]): Transaction[] {
    const height = this.heightOf(hash);
    for (const unspent of hash === this.blockHash(height) ? this.unspents : []) {
      if (unspent.height !== height) {
        continue;
      }
      let transaction = transactions.find(({ txid }) => txid === unspent.txid);
      if (!transaction && unspent.coinbase) {
        [transaction] = transactions;
        transaction.txid = unspent.txid;
      } else if (!transaction) {
        transaction = { txid: unspent.txid, vin: [inputOf(unspent.txid)], vout: [], fee: 0 };
        transactions.push(transaction);
      }
      for (let n = transaction.vout.length; n < unspent.vout; n++) {
        transaction.vout.push({ n, value: 0, scriptPubKey: { hex: '51' } });
      }
      const { vout: n, amount: value, scriptPubKey: hex } = unspent;
      transaction.vout[n] = { n, value, scriptPubKey: { hex } };
    }
    return transactions;
  }

  private heightOf(hash: string): number {
    return hash === this.genesis ? 0 : Number(hash.slice(-8));
  }

  /** The scriptPubKey of a P2MR address as hex; empty for anything else (a block of `generateblock`, for example). */
  scriptOf(address: string | undefined): string {
    const script = address === undefined ? undefined : p2mrScriptOfAddress(address);
    return script ? Buffer.from(script).toString('hex') : '';
  }

  /** Mines one block with the raw transaction and answers its hash. */
  mine(raw: string): string {
    return this.mineTxids([this.txids.get(raw) ?? `txid-of-${raw}`]);
  }

  /** Mines one block with these transactions (besides the coinbase) and answers its hash. */
  mineTxids(txids: string[]): string {
    const hash = this.extend();
    this.blocks.set(hash, txids.map(mockTxid));
    return hash;
  }

  /**
   * A reorg, as `invalidateblock` of the block at `height`: the chain ends below it, and blocks mined afterwards are
   * other blocks (other hashes) at the same heights.
   */
  invalidate(height: number): void {
    this.height = height - 1;
    this.currentBranch++;
    this.look();
  }

  private currentBranch = 0;
  /** The branch of the block at each height (0 unless a reorg replaced it). */
  private readonly branches = new Map<number, number>();
  /** The parent of each block mined here; a block a reorg removed keeps its own. */
  private readonly parents = new Map<string, string>();

  private extend(): string {
    const parent = this.blockHash(this.height);
    this.height++;
    this.branches.set(this.height, this.currentBranch);
    const hash = this.blockHash(this.height);
    this.parents.set(hash, parent);
    this.look();
    return hash;
  }

  /** The parent of a block; one the test did not mine has the first block of the height below. */
  private parentOf(hash: string): string {
    const below = this.heightOf(hash) - 1;
    return this.parents.get(hash) ?? (below === 0 ? this.genesis : this.hashOn(0, below));
  }

  private look(): void {
    this.waiting.splice(0).forEach((look) => look());
  }

  constructor() {
    this.server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', async () => {
        if (request.headers.authorization !== `Basic ${Buffer.from(MOCK_COOKIE).toString('base64')}`) {
          response.writeHead(401).end();
          return;
        }
        const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] };
        this.calls.push({ method, params });
        if (this.dripping.has(method)) {
          response.writeHead(200, { 'content-type': 'application/json' });
          const drip = setInterval(() => response.write(' '), 5);
          response.on('close', () => clearInterval(drip));
          return;
        }
        const handler = this.handlers[method];
        try {
          if (!handler) {
            throw new MockRpcError('Method not found', -32601);
          }
          const result = await handler(params);
          response
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ result, error: null, id }));
        } catch (error) {
          if (error instanceof MockRpcError) {
            response
              .writeHead(500, { 'content-type': 'application/json' })
              .end(JSON.stringify({ result: null, error: { code: error.code, message: error.message }, id }));
          } else {
            response.writeHead(500).end();
          }
        }
      });
    });
  }

  /**
   * A block hash that ends in its height (8 digits), so `getblock` can answer the height, and starts with the branch of
   * the block (8 digits, 0 unless a reorg replaced it). Height 0 has the genesis block of the chain.
   */
  blockHash(height: number): string {
    if (height === 0) {
      return this.genesis;
    }
    return this.hashOn(this.branches.get(height) ?? 0, height);
  }

  private hashOn(branch: number, height: number): string {
    return `${String(branch).padStart(8, '0')}${'0'.repeat(48)}${String(height).padStart(8, '0')}`;
  }

  methods(): string[] {
    return this.calls.map((call) => call.method);
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
