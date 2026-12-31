import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { WAYSTONE_NODE_HOST } from '../../waystone/live/live-config';
import { readAnswer } from './waystone-answer';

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
] as const;

export type WaystoneNodeMethod = (typeof WAYSTONE_NODE_METHODS)[number];

/** The node answered the call with an error: its message is the node's reason. */
export class NodeRpcError extends Error {}

/** The node could not be asked: no cookie, no connection, a timeout, or an answer that is no JSON-RPC answer. */
export class NodeUnreachableError extends Error {}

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
  coinbase?: boolean;
};

/** The HTTP call of the client, replaceable in tests: answers the status and the body, or throws. */
export type PostJson = (
  port: number,
  auth: string,
  body: string,
  timeoutMs: number,
) => Promise<{ status: number; body: string }>;

/** The longest one call takes, from its start to the last byte of the answer. */
export const NODE_TIMEOUT_MS = 30_000;
/** Why a call of a run (`within`) was not made: nothing is left of the run's time. */
export const RUN_TIME_USED_UP = 'the time of the run is used up';

/**
 * The largest answer taken from the node. The largest one asked for is a block or a scan of `SCAN_CHUNK` scripts
 * (waystone-shared-job.ts), a few megabytes each.
 */
export const NODE_ANSWER_LIMIT_BYTES = 64 * 1024 * 1024;

export const postJson = (
  port: number,
  auth: string,
  body: string,
  timeoutMs: number,
  maxBytes = NODE_ANSWER_LIMIT_BYTES,
): ReturnType<PostJson> =>
  new Promise((resolve, reject) => {
    const call = httpRequest(
      {
        host: WAYSTONE_NODE_HOST,
        port,
        path: '/',
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(auth).toString('base64')}` },
      },
      (response) =>
        readAnswer(
          call,
          response,
          maxBytes,
          (text) => resolve({ status: response.statusCode as number, body: text }),
          reject,
        ),
    );
    // The time of the whole call, not of a pause in it: a node that sends its answer byte by byte ends as well.
    const timer = setTimeout(() => {
      reject(new Error('the node did not answer in time'));
      call.destroy();
    }, timeoutMs);
    call.on('close', () => clearTimeout(timer));
    call.on('error', reject);
    call.end(body);
  });

const SCRIPT_HEX = /^(?:[0-9a-f]{2})+$/;

export class WaystoneNodeClient {
  private id = 0;

  constructor(
    private readonly port: number,
    private readonly cookiePath: string,
    private readonly post: PostJson = postJson,
    private readonly readCookie: (path: string) => Promise<string> = (path) => readFile(path, 'utf8'),
    private readonly timeoutMs = NODE_TIMEOUT_MS,
    private readonly methods: readonly WaystoneNodeMethod[] = WAYSTONE_NODE_METHODS,
    private readonly remainingMs: () => number = () => Infinity,
  ) {}

  /**
   * The same client for the runs of a job: a call takes at most `remainingMs()`, what is left of the run when the call
   * begins, and with nothing left it fails as `NodeUnreachableError` without asking the node.
   */
  within(remainingMs: () => number): WaystoneNodeClient {
    return new WaystoneNodeClient(
      this.port,
      this.cookiePath,
      this.post,
      this.readCookie,
      this.timeoutMs,
      this.methods,
      remainingMs,
    );
  }

  getBlockchainInfo(): Promise<{ chain: string; blocks: number; waystone_experimental?: unknown }> {
    return this.call('getblockchaininfo', []);
  }

  getBlockCount(): Promise<number> {
    return this.call('getblockcount', []);
  }

  getBlockHash(height: number): Promise<string> {
    return this.call('getblockhash', [height]);
  }

  /** A block with its transactions (verbosity 2, the only one used). */
  getBlock(hash: string): Promise<NodeBlock> {
    return this.call('getblock', [hash, 2]);
  }

  generateToAddress(blocks: number, address: string): Promise<string[]> {
    return this.call('generatetoaddress', [blocks, address]);
  }

  /** Mines one block to `address` with exactly these raw transactions; no mempool. */
  generateBlock(address: string, rawTransactions: string[]): Promise<{ hash: string }> {
    return this.call('generateblock', [address, rawTransactions]);
  }

  /** The unspent outputs of the scripts, as `scantxoutset start [raw(<script>), ...]`. */
  async scanScripts(scripts: readonly string[]): Promise<NodeUnspent[]> {
    if (scripts.some((script) => !SCRIPT_HEX.test(script))) {
      throw new Error('scantxoutset takes only raw(<hex script>) descriptors');
    }
    const result = await this.call<{ success: boolean; unspents: NodeUnspent[] }>('scantxoutset', [
      'start',
      scripts.map((script) => ({ desc: `raw(${script})` })),
    ]);
    if (!result.success) {
      throw new NodeRpcError('scantxoutset did not finish');
    }
    return result.unspents;
  }

  private async call<T>(method: WaystoneNodeMethod, params: unknown[]): Promise<T> {
    if (!this.methods.includes(method)) {
      throw new Error(`the node method ${method} is not allowed`);
    }
    let answer: { status: number; body: string };
    try {
      const auth = (await this.readCookie(this.cookiePath)).trim();
      const timeoutMs = Math.min(this.timeoutMs, this.remainingMs());
      if (timeoutMs <= 0) {
        throw new Error(RUN_TIME_USED_UP);
      }
      answer = await this.post(
        this.port,
        auth,
        JSON.stringify({ jsonrpc: '1.0', id: ++this.id, method, params }),
        timeoutMs,
      );
    } catch (error) {
      throw new NodeUnreachableError(`node unreachable: ${(error as Error).message}`);
    }
    let parsed: { result?: T; error?: { message?: unknown } | null };
    try {
      parsed = JSON.parse(answer.body);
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
