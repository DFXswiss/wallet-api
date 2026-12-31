import { readFile } from 'node:fs/promises';
import { WaystoneStopped, loopbackCall } from './waystone-http';

/**
 * The one client of the patched, isolated regtest node of the Waystone experiment (docs/sync-service.md, "Waystone
 * regtest node"). It is the only module that talks to the node, and only the sync service uses it
 * (docs/architecture-rule.md). JSON-RPC over HTTP to 127.0.0.1 only, authenticated with the node's cookie file, which
 * is read again for every call (the node writes a new one when it restarts). Only the methods of
 * `WAYSTONE_NODE_METHODS` can be called; `scantxoutset` only as `start` with `raw(<script>)` descriptors.
 */
export const WAYSTONE_NODE_METHODS = [
  'getblockchaininfo',
  'getblockcount',
  'getblockhash',
  'getblock',
  'generatetoaddress',
  'generateblock',
  'scantxoutset',
  'getrawtransaction',
  'waitfornewblock',
] as const;

/**
 * The methods of the shared mode (live-config.ts): read only. No `generate*`, no `sendrawtransaction`: payments go to
 * the producer's submission queue, and the node is only read to see them in its blocks.
 */
export const WAYSTONE_SHARED_NODE_METHODS = [
  'getblockchaininfo',
  'getblockcount',
  'getblockhash',
  'getblock',
  'scantxoutset',
  'waitfornewblock',
] as const;

export type WaystoneNodeMethod = (typeof WAYSTONE_NODE_METHODS)[number];

/** The node answered the call with an error (its message is the node's reason) or with a malformed result. */
export class NodeRpcError extends Error {}

/** A malformed result. Of a call that mines it is no refusal: the block may be mined. */
export class NodeResultError extends NodeRpcError {}

/** The node could not be asked: no cookie, no connection, a timeout, or an answer that is no JSON-RPC answer. */
export class NodeUnreachableError extends Error {}

/** `getblockchaininfo`; only a node patched for the drafts names a rules version. */
export type NodeInfo = { chain: string; blocks: number; bestblockhash?: unknown; waystone_rules_version?: unknown };

export type NodeBlock = {
  hash: string;
  height: number;
  /** The parent block; absent only for the genesis block. */
  previousblockhash?: string;
  tx: { txid: string; vout: { value: number; scriptPubKey: { hex: string } }[] }[];
};
export type NodeUnspent = {
  txid: string;
  vout: number;
  scriptPubKey: string;
  amount: number;
  height: number;
  coinbase: boolean;
};

/** The tip of the node's best chain. */
export type NodeTip = { hash: string; height: number };

/** The unspent outputs of a scan and the tip of the chain they were read from. */
export type NodeScan = NodeTip & { unspents: NodeUnspent[] };
type ScanAnswer = { success: boolean; height: number; bestblock: string; unspents: NodeUnspent[] };

/** The HTTP call of the client, replaceable in tests: answers the status and the body, or throws. */
export type PostJson = (
  port: number,
  auth: string,
  body: string,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<{ status: number; body: string }>;

export const NODE_TIMEOUT_MS = 30_000;

/** The hash of no block: every tip differs from it. */
const NO_BLOCK = '0'.repeat(64);

export const postJson: PostJson = (port, auth, body, timeoutMs, signal) =>
  loopbackCall({
    port,
    method: 'POST',
    path: '/',
    headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(auth).toString('base64')}` },
    body,
    timeoutMs,
    late: 'the node did not answer in time',
    signal,
  });

const SCRIPT_HEX = /^(?:[0-9a-f]{2})+$/;
const BLOCK_HASH = /^[0-9a-f]{64}$/;

const isHeight = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isHash = (value: unknown): value is string => typeof value === 'string' && BLOCK_HASH.test(value);
const isAmount = (value: unknown): value is number => Number.isFinite(value) && (value as number) >= 0;
/** An output may have an empty script. */
const isScript = (value: unknown): value is string =>
  typeof value === 'string' && (value === '' || SCRIPT_HEX.test(value));
/** Every transaction has an output; without one a payout would look like none. */
const isTransaction = (tx: Partial<NodeBlock['tx'][number]> | null): boolean =>
  isHash(tx?.txid) &&
  Array.isArray(tx?.vout) &&
  tx.vout.length > 0 &&
  tx.vout.every((output) => isAmount(output?.value) && isScript(output?.scriptPubKey?.hex));
/** An output of one of the scripts asked for, in a block up to the height of the scan. */
const isUnspent = (unspent: Partial<NodeUnspent> | null, scripts: ReadonlySet<unknown>, height: number): boolean =>
  isHash(unspent?.txid) &&
  isHeight(unspent?.vout) &&
  scripts.has(unspent?.scriptPubKey) &&
  isAmount(unspent?.amount) &&
  isHeight(unspent?.height) &&
  unspent.height <= height &&
  typeof unspent.coinbase === 'boolean';

/** `value`, or a `NodeResultError` when the result of `method` does not have the form of its type. */
function wellFormed<T>(method: string, value: T, fits: boolean): T {
  if (!fits) {
    throw new NodeResultError(`the node answered ${method} with a malformed result`);
  }
  return value;
}

/** The tip `getblockchaininfo` names. */
export function tipOf(info: NodeInfo): NodeTip {
  const tip = { hash: info.bestblockhash as string, height: info.blocks };
  return wellFormed('getblockchaininfo', tip, isHash(tip.hash) && isHeight(tip.height));
}

/** `stop` ends every open call and refuses new ones, both with `WaystoneStopped`: the sync service is stopping. */
export class WaystoneNodeClient {
  private id = 0;

  constructor(
    private readonly port: number,
    private readonly cookiePath: string,
    private readonly post: PostJson = postJson,
    private readonly readCookie: (path: string) => Promise<string> = (path) => readFile(path, 'utf8'),
    private readonly timeoutMs = NODE_TIMEOUT_MS,
    private readonly methods: readonly WaystoneNodeMethod[] = WAYSTONE_NODE_METHODS,
    private readonly stop?: AbortSignal,
  ) {}

  async getBlockchainInfo(): Promise<NodeInfo> {
    const info = await this.call<NodeInfo | null>('getblockchaininfo', []);
    return wellFormed('getblockchaininfo', info as NodeInfo, typeof info === 'object' && info !== null);
  }

  async getBlockCount(): Promise<number> {
    const height = await this.call<number>('getblockcount', []);
    return wellFormed('getblockcount', height, isHeight(height));
  }

  async getBlockHash(height: number): Promise<string> {
    const hash = await this.call<string>('getblockhash', [height]);
    return wellFormed('getblockhash', hash, isHash(hash));
  }

  /** The block `hash` with its transactions (verbosity 2, the only one used), at `height` where the caller knows it. */
  async getBlock(hash: string, height?: number): Promise<NodeBlock> {
    const block = await this.call<NodeBlock | null>('getblock', [hash, 2]);
    const asked = block?.hash === hash && (height === undefined || block.height === height);
    const fits = asked && isHeight(block?.height) && Array.isArray(block?.tx) && block.tx.length > 0;
    // Without its parent a block would look like one of a chain that moved.
    const linked = block?.height === 0 || isHash(block?.previousblockhash);
    return wellFormed('getblock', block as NodeBlock, fits && linked && (block as NodeBlock).tx.every(isTransaction));
  }

  async generateToAddress(blocks: number, address: string): Promise<string[]> {
    const hashes = await this.call<string[] | null>('generatetoaddress', [blocks, address]);
    const fits = Array.isArray(hashes) && hashes.length === blocks && hashes.every(isHash);
    return wellFormed('generatetoaddress', hashes as string[], fits);
  }

  /** Mines one block to `address` with exactly these raw transactions; no mempool. */
  async generateBlock(address: string, rawTransactions: string[]): Promise<{ hash: string }> {
    const block = await this.call<{ hash: string } | null>('generateblock', [address, rawTransactions]);
    return wellFormed('generateblock', block as { hash: string }, isHash(block?.hash));
  }

  /** The unspent outputs of the scripts and the tip they were read at, as `scantxoutset start [raw(<script>), ...]`. */
  async scanScripts(scripts: readonly string[]): Promise<NodeScan> {
    if (scripts.some((script) => !SCRIPT_HEX.test(script))) {
      throw new Error('scantxoutset takes only raw(<hex script>) descriptors');
    }
    const descriptors = scripts.map((script) => ({ desc: `raw(${script})` }));
    const result = await this.call<ScanAnswer | null>('scantxoutset', ['start', descriptors]);
    if (result?.success !== true) {
      throw new NodeRpcError('scantxoutset did not finish');
    }
    const { height, bestblock: hash, unspents } = result;
    const asked = new Set(scripts);
    const fits =
      isHeight(height) &&
      isHash(hash) &&
      Array.isArray(unspents) &&
      unspents.every((unspent) => isUnspent(unspent, asked, height));
    return wellFormed('scantxoutset', { hash, height, unspents }, fits);
  }

  /**
   * The tip as soon as it is another block than `known` (at once without one), whatever its height, or the tip as it is
   * after `waitMs` (below the time limit of the call): the node holds the call open until then. `signal` ends the wait.
   */
  async waitForTipChange(known: string | undefined, waitMs: number, signal?: AbortSignal): Promise<NodeTip> {
    const tip = await this.call<NodeTip | null>('waitfornewblock', [waitMs, known ?? NO_BLOCK], signal);
    return wellFormed('waitfornewblock', tip as NodeTip, isHash(tip?.hash) && isHeight(tip?.height));
  }

  private async call<T>(method: WaystoneNodeMethod, params: unknown[], signal = this.stop): Promise<T> {
    if (!this.methods.includes(method)) {
      throw new Error(`the node method ${method} is not allowed`);
    }
    let answer: { status: number; body: string };
    try {
      const auth = (await this.readCookie(this.cookiePath)).trim();
      answer = await this.post(
        this.port,
        auth,
        JSON.stringify({ jsonrpc: '1.0', id: ++this.id, method, params }),
        this.timeoutMs,
        signal,
      );
    } catch (error) {
      if (this.stop?.aborted) {
        throw new WaystoneStopped();
      }
      throw new NodeUnreachableError(`node unreachable: ${(error as Error).message}`);
    }
    let parsed: { result?: T; error?: { message?: unknown } | null };
    try {
      parsed = JSON.parse(answer.body) ?? {};
    } catch {
      throw new NodeUnreachableError(`node answered HTTP ${answer.status} without JSON`);
    }
    if (parsed.error) {
      throw new NodeRpcError(String(parsed.error.message));
    }
    if (answer.status !== 200 || !Object.hasOwn(parsed, 'result')) {
      throw new NodeUnreachableError(`node answered HTTP ${answer.status} without a result`);
    }
    return parsed.result as T;
  }
}
