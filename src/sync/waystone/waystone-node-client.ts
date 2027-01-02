import { readFile } from 'node:fs/promises';
import { AnswerTooLargeError } from './waystone-answer';
import { AnswerLateError, WaystoneStopped, loopbackCall, boundedCall } from './waystone-http';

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
  'getrpcinfo',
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

/**
 * The node answered the call with an error (its message is the node's reason, `code` its JSON-RPC code) or with a
 * malformed answer.
 */
export class NodeRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

/**
 * A malformed result, a malformed error, or the answer to another call: it says nothing about the call. Of a call that
 * mines it is no refusal: the block may be mined.
 */
export class NodeResultError extends NodeRpcError {}

/** The node runs one `scantxoutset` at a time, and the scan of another caller is under way: the node itself is fine. */
export class ScanBusyError extends NodeRpcError {}

/** The node could not be asked: no cookie, no connection, a timeout, or an answer that is no JSON-RPC answer. */
export class NodeUnreachableError extends Error {}

/** The node did not answer within the time of one call. */
export class NodeLateError extends NodeUnreachableError {}

/** The time of the run is used up (`within`): it says nothing about the node. */
export class RunOverError extends NodeUnreachableError {}

/** The answer of the node is larger than the limit of the call. */
export class NodeAnswerTooLargeError extends NodeUnreachableError {}

/** `getblockchaininfo`; only a node patched for the drafts names a rules version. */
export type NodeInfo = { chain: string; blocks: number; bestblockhash?: unknown; waystone_rules_version?: unknown };

/** A transaction of a block; the index of an output is its `vout`. */
export type NodeTransaction = {
  txid: string;
  /** Whether it creates coins: its one input spends the null outpoint. So does the first transaction of a block alone. */
  coinbase: boolean;
  /** What it pays the miner, as the node worked it out from the outputs it spends; null where the node does not say. */
  feeSats: number | null;
  /** The outputs it spends, each as `<txid>:<vout>`; none of a coinbase. */
  spends: string[];
  vout: { valueSats: number; script: string }[];
};

export type NodeBlock = {
  hash: string;
  height: number;
  /** The parent block; absent only for the genesis block. */
  previousblockhash?: string;
  /** All transactions of the block (`nTx`), the coinbase first and only there. */
  tx: NodeTransaction[];
};
export type NodeUnspent = {
  txid: string;
  vout: number;
  scriptPubKey: string;
  amountSats: number;
  /** The block that holds it. */
  blockHash: string;
  height: number;
  coinbase: boolean;
};

/** The tip of the node's best chain. */
export type NodeTip = { hash: string; height: number };

/** The unspent outputs of a scan and the tip of the chain they were read from. */
export type NodeScan = NodeTip & { unspents: NodeUnspent[] };

/** The answers as the node writes them; an amount is whole sats already (`parseAnswer`), or null when it is none. */
type OutputAnswer = { value: number | null; n: number; scriptPubKey: { hex: string } };
/** The node writes the null outpoint of a coinbase as `coinbase` (its script), and no `txid` and `vout`. */
type InputAnswer = { coinbase?: string; txid?: string; vout?: number };
type TransactionAnswer = { txid: string; vin: InputAnswer[]; vout: OutputAnswer[]; fee?: number | null };
type BlockAnswer = Omit<NodeBlock, 'tx'> & { nTx: number; tx: TransactionAnswer[] };
type UnspentAnswer = Omit<NodeUnspent, 'amountSats' | 'blockHash'> & { amount: number | null; blockhash: string };
type ScanAnswer = {
  success: boolean;
  /** How many unspent outputs the chain has in all: the node looked at each. */
  txouts: number;
  height: number;
  bestblock: string;
  unspents: UnspentAnswer[];
  /** The sum of `unspents`. */
  total_amount: number | null;
};
type RpcInfoAnswer = { active_commands?: ({ method?: unknown } | null)[] };
type RpcAnswer<T> = { id?: unknown; result?: T; error?: { code?: unknown; message?: unknown } | null };

/** The HTTP call of the client, replaceable in tests: answers the status and the body, or throws. */
export type PostJson = (
  port: number,
  auth: string,
  body: string,
  timeoutMs: number,
  signal?: AbortSignal,
  maxBytes?: number,
) => Promise<{ status: number; body: string }>;

/** The longest one call takes, from its start to the last byte of the answer. */
export const NODE_TIMEOUT_MS = 30_000;

/** Why a call of a run (`within`) was not made: nothing is left of the run's time. */
export const RUN_TIME_USED_UP = 'the time of the run is used up';

/** The hash of no block: every tip differs from it. */
const NO_BLOCK = '0'.repeat(64);

/** How the node's answer to a `scantxoutset` begins while it runs another one. */
const SCAN_BUSY = 'Scan already in progress';

/**
 * The largest answer taken from the node. The largest one asked for is a block with its transactions (`getblock`,
 * verbosity 2), which names the bytes of every transaction several times over in hex: about 20 MB for a full block at
 * worst. While an answer is read and parsed it takes about five times its size (its chunks, the joined bytes, the text
 * and the parsed objects), so about 160 MiB at this limit.
 */
export const NODE_ANSWER_LIMIT_BYTES = 32 * 1024 * 1024;

/**
 * The largest answer taken to one `scantxoutset`. An output takes about 420 bytes in it, so a scan of `SCAN_CHUNK`
 * (10,000) scripts with one output each is about 4 MB, and this limit takes about 40,000 outputs, four for each script.
 * At most about 80 MiB at the peak, as above. The shared job asks again for half of the scripts when it is not enough,
 * and leaves out a script whose own outputs do not fit.
 */
export const SCAN_ANSWER_LIMIT_BYTES = 16 * 1024 * 1024;

const NODE_LATE = 'the node did not answer in time';

export const postJson = (
  port: number,
  auth: string,
  body: string,
  timeoutMs: number,
  signal?: AbortSignal,
  maxBytes = NODE_ANSWER_LIMIT_BYTES,
): ReturnType<PostJson> =>
  loopbackCall({
    port,
    method: 'POST',
    path: '/',
    headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(auth).toString('base64')}` },
    body,
    timeoutMs,
    late: NODE_LATE,
    maxBytes,
    signal,
  });

const SCRIPT_HEX = /^(?:[0-9a-f]{2})+$/;
const BLOCK_HASH = /^[0-9a-f]{64}$/;

/** The most sats there can be: no output, and no sum of outputs of one chain, is above. */
export const MAX_SATS = 21_000_000 * 100_000_000;
/** The highest number the columns of heights and output indexes take. */
const MAX_INDEX = 2 ** 31 - 1;

const DECIMAL = /^([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]{1,3}))?$/;

/**
 * The whole sats of an amount in BTC as the node writes it, by its digits and never as a float; null when it is negative,
 * no whole number of sats, or above `MAX_SATS`.
 */
export function satsOf(btc: string): number | null {
  const [, whole, fraction = '', exponent = '0'] = DECIMAL.exec(btc) ?? [];
  if (whole === undefined) {
    return null;
  }
  const digits = whole + fraction;
  /** How many digits the sats have more than `digits`; below 0 that many are behind the point. */
  const shift = Number(exponent) - fraction.length + 8;
  const behind = shift < 0 ? digits.slice(shift) : '';
  const sats = BigInt(shift < 0 ? digits.slice(0, shift) || '0' : digits + '0'.repeat(shift));
  return /^0*$/.test(behind) && sats <= BigInt(MAX_SATS) ? Number(sats) : null;
}

/** The fields of an answer that hold an amount in BTC: of an output and a transaction of a block, and of a scan. */
const AMOUNT_FIELDS: readonly string[] = ['value', 'fee', 'amount', 'total_amount'];

/** The JSON of an answer, with every amount in whole sats, read from its source text (`satsOf`). */
function parseAnswer<T>(body: string): RpcAnswer<T> | null {
  const read = (key: string, value: unknown, { source }: { source: string }) =>
    typeof value === 'number' && AMOUNT_FIELDS.includes(key) ? satsOf(source) : value;
  return JSON.parse(body, read as (key: string, value: unknown) => unknown);
}

const isIndex = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_INDEX;
const isHeight = isIndex;
const isHash = (value: unknown): value is string => typeof value === 'string' && BLOCK_HASH.test(value);
/** Only the numbers `parseAnswer` took for amounts are left. */
const isAmount = (value: unknown): value is number => typeof value === 'number';
const isUnique = (values: readonly string[]): boolean => new Set(values).size === values.length;
const sumOf = (sats: readonly number[]): number => sats.reduce((sum, value) => sum + value, 0);
/** Whether the amounts can be on one chain together. */
const isSupply = (sats: readonly number[]): boolean => sumOf(sats) <= MAX_SATS;
/** An output may have an empty script. */
const isScript = (value: unknown): value is string =>
  typeof value === 'string' && (value === '' || SCRIPT_HEX.test(value));
/** The one input of a coinbase: it spends the null outpoint, so it has a script and names no output. */
const isNullInput = (input: InputAnswer | null): boolean =>
  typeof input?.coinbase === 'string' &&
  SCRIPT_HEX.test(input.coinbase) &&
  input.txid === undefined &&
  input.vout === undefined;
const isSpend = (input: InputAnswer | null): boolean =>
  isHash(input?.txid) && isIndex(input?.vout) && input?.coinbase === undefined;
/** A transaction is a coinbase by its input, and the first one of a block is one, and no other. */
const hasInputs = (tx: Partial<TransactionAnswer> | null, index: number): boolean =>
  Array.isArray(tx?.vin) &&
  (index === 0 ? tx.vin.length === 1 && isNullInput(tx.vin[0]) : tx.vin.length > 0 && tx.vin.every(isSpend));
/** Every transaction has an output, each at its own index; without one a payout would look like none. */
const isTransaction = (tx: Partial<TransactionAnswer> | null, index: number): boolean =>
  isHash(tx?.txid) &&
  hasInputs(tx, index) &&
  (tx?.fee === undefined || isAmount(tx.fee)) &&
  Array.isArray(tx?.vout) &&
  tx.vout.length > 0 &&
  tx.vout.every((output, n) => output?.n === n && isAmount(output.value) && isScript(output.scriptPubKey?.hex)) &&
  isSupply(tx.vout.map((output) => output.value as number));
/** An output of one of the scripts asked for, in a block up to the height of the scan. */
const isUnspent = (unspent: Partial<UnspentAnswer> | null, scripts: ReadonlySet<unknown>, height: number): boolean =>
  isHash(unspent?.txid) &&
  isIndex(unspent?.vout) &&
  scripts.has(unspent?.scriptPubKey) &&
  isAmount(unspent?.amount) &&
  isHash(unspent?.blockhash) &&
  isHeight(unspent?.height) &&
  unspent.height <= height &&
  typeof unspent.coinbase === 'boolean';

/** Whether every block has one height and every height one block, as on a single chain. */
const isOneChain = (blocks: readonly NodeTip[]): boolean => {
  const heights = new Map(blocks.map(({ hash, height }) => [hash, height]));
  const hashes = new Map(blocks.map(({ hash, height }) => [height, hash]));
  return blocks.every(({ hash, height }) => heights.get(hash) === height && hashes.get(height) === hash);
};
/** Whether the outputs of one transaction all say the same about it: its block, and whether it is a coinbase. */
const isOneOrigin = (unspents: readonly UnspentAnswer[]): boolean => {
  const origin = ({ blockhash, coinbase }: UnspentAnswer) => `${blockhash}:${coinbase}`;
  const origins = new Map(unspents.map((unspent) => [unspent.txid, origin(unspent)]));
  return unspents.every((unspent) => origins.get(unspent.txid) === origin(unspent));
};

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
    private readonly remainingMs: () => number = () => Infinity,
  ) {}

  /**
   * The same client for the runs of a job: a call takes at most `remainingMs()`, what is left of the run when the call
   * begins. One that this ends fails as `RunOverError`, with nothing left without asking the node; one that its own
   * limit ends as `NodeLateError`. `end` ends the calls of this client as the stop of the service does.
   */
  within(remainingMs: () => number, end?: AbortSignal): WaystoneNodeClient {
    return new WaystoneNodeClient(
      this.port,
      this.cookiePath,
      this.post,
      this.readCookie,
      this.timeoutMs,
      this.methods,
      end && this.stop ? AbortSignal.any([this.stop, end]) : (end ?? this.stop),
      remainingMs,
    );
  }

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

  /**
   * The block `hash` with all its transactions (verbosity 2, the only one used), each once, at `height` where the caller
   * knows it. It is complete: as many transactions as its header counts (`nTx`), and no output spent twice.
   */
  async getBlock(hash: string, height?: number): Promise<NodeBlock> {
    const block = await this.call<BlockAnswer | null>('getblock', [hash, 2]);
    const asked = block?.hash === hash && (height === undefined || block.height === height);
    const counted = Array.isArray(block?.tx) && block.tx.length > 0 && block.nTx === block.tx.length;
    const fits = asked && isHeight(block?.height) && counted;
    // Without its parent a block would look like one of a chain that moved.
    const linked = block?.height === 0 || isHash(block?.previousblockhash);
    const {
      height: at,
      previousblockhash,
      tx,
    } = wellFormed(
      'getblock',
      block as BlockAnswer,
      fits &&
        linked &&
        block.tx.every(isTransaction) &&
        isUnique(block.tx.map(({ txid }) => txid)) &&
        isUnique(block.tx.slice(1).flatMap(({ vin }) => vin.map((input) => `${input.txid}:${input.vout}`))),
    );
    const transaction = ({ txid, fee, vin, vout }: TransactionAnswer, index: number): NodeTransaction => ({
      txid,
      coinbase: index === 0,
      feeSats: fee ?? null,
      spends: index === 0 ? [] : vin.map((input) => `${input.txid}:${input.vout}`),
      vout: vout.map(({ value, scriptPubKey }) => ({ valueSats: value as number, script: scriptPubKey.hex })),
    });
    return { hash, height: at, previousblockhash, tx: tx.map(transaction) };
  }

  async generateToAddress(blocks: number, address: string): Promise<string[]> {
    const hashes = await this.call<string[] | null>('generatetoaddress', [blocks, address]);
    const fits = Array.isArray(hashes) && hashes.length === blocks && hashes.every(isHash) && isUnique(hashes);
    return wellFormed('generatetoaddress', hashes as string[], fits);
  }

  /** Mines one block to `address` with exactly these raw transactions; no mempool. */
  async generateBlock(address: string, rawTransactions: string[]): Promise<{ hash: string }> {
    const block = await this.call<{ hash: string } | null>('generateblock', [address, rawTransactions]);
    return wellFormed('generateblock', block as { hash: string }, isHash(block?.hash));
  }

  /**
   * Whether the node still works on a call that mines. A mining call whose answer was lost may run on after it, and while
   * it does, a block that is not there says nothing. The node takes its calls in their order and lists this one as well,
   * so an older call is in the list or over.
   */
  async isMining(): Promise<boolean> {
    const info = await this.call<RpcInfoAnswer | null>('getrpcinfo', []);
    const active = Array.isArray(info?.active_commands) ? info.active_commands.map((command) => command?.method) : [];
    const fits = active.every((method) => typeof method === 'string') && active.includes('getrpcinfo');
    return wellFormed('getrpcinfo', active, fits).some(
      (method) => method === 'generatetoaddress' || method === 'generateblock',
    );
  }

  /**
   * The unspent outputs of the scripts, each once and all in blocks of one chain, and the tip they were read at, as
   * `scantxoutset start [raw(<script>), ...]`. They are all the node found: together they are its own total
   * (`total_amount`), and no more than the outputs it looked at (`txouts`). Whether the node says the same of these blocks
   * elsewhere is for `BlockFacts` (waystone-chain.ts).
   */
  async scanScripts(scripts: readonly string[]): Promise<NodeScan> {
    if (scripts.some((script) => !SCRIPT_HEX.test(script))) {
      throw new Error('scantxoutset takes only raw(<hex script>) descriptors');
    }
    const descriptors = scripts.map((script) => ({ desc: `raw(${script})` }));
    const result = await this.call<ScanAnswer | null>(
      'scantxoutset',
      ['start', descriptors],
      this.stop,
      SCAN_ANSWER_LIMIT_BYTES,
    );
    if (result?.success !== true) {
      throw new NodeRpcError('scantxoutset did not finish');
    }
    const { height, bestblock: hash, unspents, txouts, total_amount: total } = result;
    const asked = new Set(scripts);
    const fits =
      isHeight(height) &&
      isHash(hash) &&
      Array.isArray(unspents) &&
      unspents.every((unspent) => isUnspent(unspent, asked, height)) &&
      isUnique(unspents.map(({ txid, vout }) => `${txid}:${vout}`)) &&
      isSupply(unspents.map(({ amount }) => amount as number)) &&
      total === sumOf(unspents.map(({ amount }) => amount as number)) &&
      Number.isSafeInteger(txouts) &&
      txouts >= unspents.length &&
      isOneChain([
        { hash, height },
        ...unspents.map((unspent) => ({ hash: unspent.blockhash, height: unspent.height })),
      ]) &&
      isOneOrigin(unspents);
    wellFormed('scantxoutset', result, fits);
    const output = ({
      txid,
      vout,
      scriptPubKey,
      amount,
      blockhash,
      height: at,
      coinbase,
    }: UnspentAnswer): NodeUnspent => ({
      txid,
      vout,
      scriptPubKey,
      amountSats: amount as number,
      blockHash: blockhash,
      height: at,
      coinbase,
    });
    return { hash, height, unspents: unspents.map(output) };
  }

  /**
   * The tip as soon as it is another block than `known` (at once without one), whatever its height, or the tip as it is
   * after `waitMs` (below the time limit of the call): the node holds the call open until then. `signal` ends the wait.
   */
  async waitForTipChange(known: string | undefined, waitMs: number, signal?: AbortSignal): Promise<NodeTip> {
    const tip = await this.call<NodeTip | null>('waitfornewblock', [waitMs, known ?? NO_BLOCK], signal);
    return wellFormed('waitfornewblock', tip as NodeTip, isHash(tip?.hash) && isHeight(tip?.height));
  }

  private async call<T>(
    method: WaystoneNodeMethod,
    params: unknown[],
    signal = this.stop,
    maxBytes = NODE_ANSWER_LIMIT_BYTES,
  ): Promise<T> {
    if (!this.methods.includes(method)) {
      throw new Error(`the node method ${method} is not allowed`);
    }
    const id = ++this.id;
    let answer: { status: number; body: string };
    let Late = NodeLateError;
    try {
      const remainingMs = this.remainingMs();
      const timeoutMs = Math.min(this.timeoutMs, remainingMs);
      if (remainingMs <= this.timeoutMs) {
        Late = RunOverError;
      }
      if (timeoutMs <= 0) {
        throw new AnswerLateError(RUN_TIME_USED_UP);
      }
      // The limit and the signal hold for the login file as well: a read that hangs holds no run.
      answer = await boundedCall({ timeoutMs, late: NODE_LATE, signal }, async (bounded) => {
        const auth = (await this.readCookie(this.cookiePath)).trim();
        const body = JSON.stringify({ jsonrpc: '1.0', id, method, params });
        return this.post(this.port, auth, body, timeoutMs, bounded, maxBytes);
      });
    } catch (error) {
      if (this.stop?.aborted) {
        throw new WaystoneStopped();
      }
      const message = `node unreachable: ${(error as Error).message}`;
      if (error instanceof AnswerTooLargeError) {
        throw new NodeAnswerTooLargeError(message);
      }
      throw error instanceof AnswerLateError ? new Late(message) : new NodeUnreachableError(message);
    }
    let parsed: RpcAnswer<T>;
    try {
      parsed = parseAnswer<T>(answer.body) ?? {};
    } catch {
      throw new NodeUnreachableError(`node answered HTTP ${answer.status} without JSON`);
    }
    // Only a complete error answer to this very call says that the node refused it.
    if (parsed.id !== id) {
      throw new NodeResultError(`the node answered another call than the one of ${method}`);
    }
    const { error } = parsed;
    if (error !== null && error !== undefined) {
      const refused =
        Number.isInteger(error.code) && typeof error.message === 'string' && (parsed.result ?? null) === null;
      if (!refused) {
        throw new NodeResultError(`the node answered ${method} with a malformed error`);
      }
      const reason = error.message as string;
      const Refusal = reason.startsWith(SCAN_BUSY) ? ScanBusyError : NodeRpcError;
      throw new Refusal(reason, error.code as number);
    }
    if (answer.status !== 200 || !Object.hasOwn(parsed, 'result')) {
      throw new NodeUnreachableError(`node answered HTTP ${answer.status} without a result`);
    }
    return parsed.result as T;
  }
}
