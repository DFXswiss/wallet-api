import { BURN_ADDRESS, p2mrScriptOfAddress } from '../../waystone/live/live-keys';
import { WAYSTONE_GENESIS_HASH, WAYSTONE_RULES_VERSION, waystoneSubsidySats } from '../../waystone/drafts';
import { toHex } from '../../waystone/p2mr';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import {
  BlockFacts,
  KEEP_BLOCKS,
  SearchUnfinished,
  anchorOf,
  recorded,
  searchSince,
  unchanged,
  walk,
} from './waystone-chain';
import { WaystoneStopped } from './waystone-http';
import {
  NodeAnswerTooLargeError,
  NodeBlock,
  NodeInfo,
  NodeLateError,
  NodeResultError,
  NodeRpcError,
  NodeScan,
  NodeTip,
  NodeUnreachableError,
  RunOverError,
  ScanBusyError,
  WaystoneNodeClient,
  tipOf,
} from './waystone-node-client';
import { afterRun } from './waystone-statements';
import {
  IsolatedWork,
  QueuedFaucetRequest,
  QueuedPayment,
  WaystoneSyncStore,
  WaystoneTransactions,
} from './waystone-store';
import { WaystoneRun, WaystoneWake } from './waystone-wake';

export const WAYSTONE_JOB = 'waystone.regtest';
export const WAYSTONE_INTERVAL_MS = 10_000;
/**
 * The longest a run of either job takes, its calls to the node and the queue and its own database statements together:
 * after it no call and no statement is made and the current one ends, so the run gives its database connection back.
 * Together with the pause between two runs it is below the age at which wallet-api takes the state of the node for old
 * (60 s, `NODE_STATE_MAX_AGE_SECONDS`).
 */
export const WAYSTONE_RUN_LIMIT_MS = 45_000;
/**
 * The parts of that time after which a run of this job begins no further request or payment and reads no further block
 * for one, after which it reads no further block for the event path, and after which its scan of the outputs ends. The
 * next run goes on with what is left.
 */
const WORK_SHARE = 1 / 2;
const LINK_SHARE = 3 / 4;
const OUTPUT_SHARE = 9 / 10;
/** Blocks mined after a faucet payment, so its coinbase output is mature (a copy of the standard, drafts.ts). */
export const FAUCET_MATURING_BLOCKS = 100;
/** The reason of a faucet request whose coinbase pays nothing: the subsidy halves to nothing in the end. */
export const SUBSIDY_EXHAUSTED = 'subsidy exhausted, reset the regtest chain';

/**
 * Why the node does not fit, or null: it must be a regtest node that enforces the rules of this service
 * (`waystone_rules_version`), on the chain of this rules generation (its genesis block). The node of an earlier
 * generation names no rules version. Asks for the genesis block only when the rest fits.
 */
export async function nodeMismatch(node: WaystoneNodeClient, info: NodeInfo): Promise<string | null> {
  if (info.chain !== 'regtest') {
    return `node chain is ${info.chain}, not regtest`;
  }
  if (info.waystone_rules_version !== WAYSTONE_RULES_VERSION) {
    return `node does not enforce Waystone rules version ${WAYSTONE_RULES_VERSION}`;
  }
  const genesis = await node.getBlockHash(0);
  return genesis === WAYSTONE_GENESIS_HASH ? null : `node chain has the genesis block ${genesis}, another network`;
}

/** The JSON-RPC code with which `generatetoaddress` refuses an address that is none. */
const ADDRESS_INVALID = -5;
/** The JSON-RPC code with which `generateblock` refuses a transaction that cannot be decoded. */
const NOT_A_TRANSACTION = -22;
/**
 * The JSON-RPC codes with which `generateblock` refuses a payment: it cannot be decoded, the consensus of the node
 * refuses the block with it (`TestBlockValidity`), the node rejects it. Any other code (starting up, an internal error,
 * no block made) says nothing about the payment.
 */
const PAYMENT_REFUSALS: readonly (number | undefined)[] = [NOT_A_TRANSACTION, -25, -26];

/**
 * The reasons of a refusal that lie in the transaction itself, so it is invalid on every chain: a signature or script
 * that fails, a form or an amount no transaction may have. Any other reason is about the chain as it is at this moment: a
 * coinbase output that is not mature, a tip that changed, a lock time, and an input that is missing. An input can be
 * missing only because a fork is under way, or because the payment that creates it is not mined yet, and the refusal
 * cannot tell these from one that is spent for good.
 */
const INVALID_EVERYWHERE =
  /script-verify-flag-failed|bad-txns-(?:vin-empty|vout-empty|oversize|vout-negative|vout-toolarge|txouttotal-toolarge|inputs-duplicate|prevout-null|in-belowout|inputvalues-outofrange|fee-outofrange)|bad-blk-(?:length|weight|sigops)/;

const isFinal = ({ code, message }: NodeRpcError): boolean =>
  code === NOT_A_TRANSACTION || INVALID_EVERYWHERE.test(message);

/** Whether the node refused with one of these codes; after any other error the block may be mined. */
function isRefusal(error: unknown, codes: readonly (number | undefined)[]): error is NodeRpcError {
  return error instanceof NodeRpcError && codes.includes(error.code);
}

const holds = (block: NodeBlock, txid: string): boolean => block.tx.some((tx) => tx.txid === txid);

const sum = (amounts: readonly number[]): number => amounts.reduce((total, amount) => total + amount, 0);
const sumOfOutputs = (outputs: NodeBlock['tx'][number]['vout']): number => sum(outputs.map((out) => out.valueSats));

/**
 * Whether the block is a payout to the P2MR address. Its coinbase (the client took it for one by its input) then pays the
 * address the whole reward, and the reward is exactly the subsidy the standard gives a block of that height and the fees
 * of its other transactions. A coinbase that names the address and pays it anything else, or whose reward cannot be
 * worked out because a fee is missing, is no payout and no other block either: nothing may be claimed, closed or mined
 * by it.
 */
function isPayout(block: NodeBlock, address: string): boolean {
  const script = toHex(p2mrScriptOfAddress(address) as Uint8Array);
  const [coinbase, ...others] = block.tx;
  const own = coinbase.vout.filter((output) => output.script === script);
  if (own.length === 0) {
    return false;
  }
  const fees = others.map((tx) => tx.feeSats);
  const reward = fees.includes(null) ? null : waystoneSubsidySats(block.height) + sum(fees as number[]);
  if (!coinbase.coinbase || sumOfOutputs(own) !== reward || sumOfOutputs(coinbase.vout) !== reward) {
    throw new NodeResultError(`the coinbase of the block ${block.hash} does not pay the request its whole reward`);
  }
  return true;
}

/** What the job knows from the runs before; a run changes a copy, which counts only once its transaction is committed. */
type Kept = {
  /** The tip at which every confirmed payment was last found on the best chain: with it every block below is on it. */
  checked?: NodeTip;
  /** The height above which a payment may have been confirmed since. */
  checkedAbove: number;
  /** The queued payments the node refused for now (each is logged once), with the tip of that: a block may lift it. */
  waiting: Map<string, string>;
  /** The queued rows whose last try ended with an error answer of the node: each is tried again after the backoff. */
  failed: Set<string>;
  /**
   * The queued rows tried before with their kind, least recently first: they come after all others, so none holds another
   * back. It is the order alone: that a row was tried never says that it is done with (`leave`).
   */
  tried: Map<string, IsolatedWork>;
  /** The block up to which the event path knows how the blocks hang together (`linkedBlock`). */
  linked?: NodeTip;
};

/** One run inside its transaction. */
type Pass = {
  run: WaystoneRun;
  store: WaystoneSyncStore;
  kept: Kept;
  /** The blocks this run mined, in their order. */
  own: string[];
  /** The queued rows the run saw and did not close, of both kinds and also those beyond its batch (`leave`). */
  open: Set<string>;
  /** The one row the run works off, when the run before was rolled back. */
  only?: string;
  /** Why the outputs were left out, if they were. */
  outputsLeftOut?: string;
};

/** The blocks between the tip a run started with and the one it ended with; `own` when it mined all of them itself. */
type Stretch = { start: NodeTip; end: NodeTip; own: boolean };

/**
 * The job of the Waystone regtest node (docs/sync-service.md, "Waystone regtest node"). Each run checks the node
 * (`nodeMismatch`: else the node is unavailable and nothing else happens), pays the queued faucet requests, mines each
 * queued payment alone into a block to the burn address with `generateblock` (no mempool: the node's consensus judges
 * it), scans the UTXOs of the live addresses with `scantxoutset`, and records the state of the node.
 *
 * One run is one database transaction under the lock of the run, as in the shared mode: the outputs, the height they were
 * scanned at, the attempts, claims and results are committed together or not at all, so no reader sees outputs of
 * another height than the stored one. What the job remembers between two runs (`Kept`, `BlockFacts`) is taken over only
 * with the commit. A run takes at most `limitMs`; with half of it used it begins no further request or payment, and after
 * one that was rolled back the next works off a single row. A scan the node is too busy or too slow for is left out: the
 * stored outputs and their height stay as they are, the results of the run are kept, the next run follows after a
 * backoff, and the run fails after its commit, so the state of the job shows it.
 *
 * Mining cannot be rolled back, so nothing is mined for a row before its attempt is committed: the run that finds a row
 * without one records the tip of the node (height and hash) and starts the next run, and only that one mines. So
 * whatever becomes of the run that mined, a later one knows from where on a block may be there:
 *
 * - Before it mines for a row, every run searches the chain from the attempt to the tip (`walk`: from the last
 *   block both chains share, wherever the chain ends now) for a payout of the request (`isPayout`) that no other request
 *   recorded, or for the txid of the payment. That it is not there counts only when it is proven: the node works on no
 *   other mining call any more (`isMining`; one whose answer was lost may still run), every block of the way was read
 *   completely, and the tip is the same after the search as before (`searchSince`). Else the row stays queued and the
 *   next run searches anew. So a request is never paid twice. One search reads a bounded number of blocks; where it stops
 *   becomes the attempt of the row, and the next run, which starts at once, goes on there.
 * - A faucet request fails only when the node refuses its address, or when the subsidy has halved to nothing
 *   (`SUBSIDY_EXHAUSTED`).
 * - A payment is rejected only for a reason that lies in the transaction itself (`INVALID_EVERYWHERE`), which no chain can
 *   lift, and after the same search. Every other refusal, a missing input above all, leaves it queued: it is tried
 *   again in its turn, so a payment that is valid on the chain that comes back is mined there.
 *
 * An answer of the node is a claim, so every write comes after its proof (`prove`): the header of the block has the
 * height the node named, and the best chain has the block at that height. A contradiction or an incomplete answer is an
 * error answer of the node, and nothing of that answer is stored (`BlockFacts`, waystone-node-client.ts).
 *
 * What closes a row is a block, and a block proves one thing. A faucet request is proved by the coinbase of the one block
 * it claimed (`faucetMined`: no two requests have the same block), a payment by its txid. The job asks for that block on
 * the best chain right before it closes the row, for a payout after it is mature; else the row stays queued. A request
 * whose block leaves the chain before that gets another payout. A payment is confirmed by one block, so each run first
 * queues the ones again whose block left the chain since (`followReorg`). A paid request is final: its payout was
 * mature.
 *
 * `wake` starts a run on every event: work stored by wallet-api and a new block of the node (docs/sync-service.md,
 * "Events of the Waystone jobs"). A run that leaves a row it did not come to, or whose outputs were read at another block
 * than the tip it ends with, starts the next one itself; one that leaves a row whose last try ended with an error answer
 * plans the next (`leave`). Only a payment the chain refused at the very tip the run ends with waits for the next block.
 *
 * To judge the events of blocks the event path needs to know how the blocks hang together. A run reads that only after
 * its commit (`link`), a bounded number of blocks from where the last one stopped, and keeps its place in the database. So
 * nothing waits for it, however many blocks came while the service was away: not the payments, the outputs or the state
 * of the node. While blocks are left, the next run starts at once.
 */
export function waystoneJob(
  inTransaction: WaystoneTransactions,
  nodeClient: WaystoneNodeClient,
  log: SyncLogger,
  wake = new WaystoneWake(),
  { limitMs = WAYSTONE_RUN_LIMIT_MS, clock = () => performance.now() }: { limitMs?: number; clock?: () => number } = {},
): SyncJob {
  /** The start of the current run (`clock`); the runs of a job never overlap. */
  let startedAt = 0;
  /** What is left of a share of the run's time, in milliseconds. */
  const left = (share: number) => startedAt + limitMs * share - clock();
  /** The part of its time the run may use up now: less than all of it only for the scan of the outputs. */
  let share = 1;
  const node = nodeClient.within(() => left(share));
  const facts = new BlockFacts(node);
  let memory: Kept = { checkedAbove: 0, waiting: new Map(), failed: new Set(), tried: new Map() };
  const toTheBack = ({ tried }: Kept, id: string, kind: IsolatedWork) => {
    tried.delete(id);
    tried.set(id, kind);
  };
  const triedOf = ({ tried }: Kept, kind: IsolatedWork) => [...tried].flatMap(([id, of]) => (of === kind ? [id] : []));
  /** The row the run is at; in a run that works off one row alone, that row up to the end of the run. */
  let inHand: { id: string; kind: IsolatedWork } | undefined;
  /**
   * The rows at which the runs since the last commit ended. A run that was rolled back leaves the turns as they were, but
   * for the row that may have ended it: that one goes to the back, else it would end every run after it as well.
   */
  const suspects = new Map<string, IsolatedWork>();
  /**
   * Whether the run before was rolled back. The next one then works off one row alone, so a row that ends every run it is
   * in never takes the results of the others with it for good.
   */
  let alone = false;

  /**
   * After a run that was rolled back although the node answered in it, as in the shared job (`recordRolledBack`): its scan
   * is missed, and after a run that was too long the node stays available. The run fails with its own error.
   */
  const recordRolledBack = async (error: Error) => {
    try {
      await inTransaction(async (store) => {
        await store.utxosMissed(error.message);
        if (error instanceof RunOverError) {
          await store.writeNodeState('ok', null, null);
        }
      }, afterRun(clock));
    } catch (failure) {
      log.warn('waystone regtest run rolled back without a record', { reason: (failure as Error).message });
    }
  };

  const unavailable = async (reason: string) => {
    log.warn('waystone regtest node unavailable', { reason });
    // In a transaction of its own; the last height stays.
    await inTransaction((store) => store.writeNodeState('unavailable', null, reason));
  };

  /** Whether the best chain has the block at this moment (an error answer when the chain ends below it). */
  const onBestChain = async ({ hash, height }: NodeTip) => (await node.getBlockHash(height)) === hash;

  /**
   * Asked right before a block is stored or closes a row: its header has the height, and the best chain has it there at
   * this moment. Else nothing is written, and what waits for it stays queued.
   */
  const prove = async (block: NodeTip): Promise<NodeTip> => {
    await facts.tip(block);
    if (!(await onBestChain(block))) {
      throw new NodeResultError(`the best chain of the node does not have the block ${block.hash} at ${block.height}`);
    }
    return block;
  };
  const provenTip = async (): Promise<NodeTip> => prove(tipOf(await node.getBlockchainInfo()));

  /** The lowest wanted block that came after `anchor`, or undefined when it is proven that none did up to `tip`. */
  const search = (anchor: NodeTip | undefined, tip: NodeTip, wanted: (block: NodeBlock) => boolean) =>
    searchSince(node, facts, anchor, tip, wanted, () => left(WORK_SHARE) > 0);

  /** Asked before the search that decides about mining: a call whose answer was lost may still mine its block. */
  const proveIdle = async () => {
    if (await node.isMining()) {
      throw new NodeResultError('the node still works on another mining call');
    }
  };

  /**
   * Queues the payments again whose block left the best chain since the last run, up to `KEEP_BLOCKS` below the tip; the
   * run then looks for them on the chain as it is now and mines what it does not find. A block has left when the chain
   * ends below it, or has another block at its height, whose header must say the same.
   */
  const followReorg = async ({ run, store, kept }: Pass, tip: NodeTip) => {
    const { checked } = kept;
    const same = checked && checked.height <= tip.height && (await onBestChain(checked));
    const above = same ? kept.checkedAbove : tip.height - KEEP_BLOCKS;
    const lost: string[] = [];
    for (const block of await store.confirmedBlocks(above)) {
      const hash = block.height > tip.height ? undefined : await node.getBlockHash(block.height);
      if (hash === block.hash) {
        continue;
      }
      if (hash !== undefined) {
        await facts.tip({ hash, height: block.height });
      }
      lost.push(block.hash);
    }
    if (lost.length > 0) {
      await prove(tip);
      const payments = await store.paymentsQueuedAgain(lost);
      run.opened('payment', payments);
      log.warn('waystone reorg: payments queued again', { payments });
    }
    kept.checked = tip;
    kept.checkedAbove = tip.height;
  };

  /** The queued row whose turn it is among both kinds: one not tried yet, else the least recently tried one. */
  const nextTurn = async ({ store, kept }: Pass): Promise<string | undefined> => {
    const queued = [
      ...(await store.queuedFaucetRequests(triedOf(kept, 'faucet request'))),
      ...(await store.queuedPayments(triedOf(kept, 'payment'))),
    ].map((row) => row.id);
    return queued.find((id) => !kept.tried.has(id)) ?? [...kept.tried.keys()].find((id) => queued.includes(id));
  };

  /**
   * Works off the queued requests or payments of a run. For a row without an attempt it only records one, and the next
   * run goes on. An error answer of the node leaves the row it came for queued for the next run. What becomes of the rows
   * the run leaves, `leave` says at its end.
   */
  const workOff = async <T extends { id: string; attempt_height: number | null }>(
    { run, store, kept, open: unclosed, only }: Pass,
    kind: IsolatedWork,
    queued: T[],
    attempt: (id: string, tip: NodeTip) => Promise<void>,
    work: (item: T) => Promise<void>,
  ) => {
    // Read after the batch, so everything the run may work off is named.
    const open = new Set([...queued.map((item) => item.id), ...(await store.queuedIds(kind))]);
    run.open(kind, open);
    open.forEach((id) => unclosed.add(id));
    for (const id of triedOf(kept, kind)) {
      if (!open.has(id)) {
        kept.tried.delete(id);
      }
    }
    const batch = only === undefined ? queued : queued.filter((item) => item.id === only);
    for (const [n, item] of batch.entries()) {
      if (n > 0 && left(WORK_SHARE) <= 0) {
        break;
      }
      inHand = { id: item.id, kind };
      kept.failed.delete(item.id);
      try {
        if (item.attempt_height === null) {
          await attempt(item.id, await provenTip());
        } else {
          toTheBack(kept, item.id, kind);
          await work(item);
          if (!kept.waiting.has(item.id)) {
            unclosed.delete(item.id);
          }
        }
      } catch (error) {
        if (error instanceof SearchUnfinished) {
          // Nothing was mined for the row, or it is above this block: the next run goes on there.
          await attempt(item.id, error.at);
          run.again();
          continue;
        }
        if (!(error instanceof NodeRpcError)) {
          throw error;
        }
        // Also when it has no attempt yet: a row that fails again and again holds no other back.
        toTheBack(kept, item.id, kind);
        kept.failed.add(item.id);
        log.warn(`waystone ${kind} stays queued`, { id: item.id, reason: error.message });
      }
    }
    if (only === undefined) {
      inHand = undefined;
    }
  };

  /**
   * Asks for the run that goes on with the rows this one leaves queued, in its batch or beyond it, so none waits for the
   * interval. One whose last try ended with an error answer is tried again after the backoff. A payment the chain refused
   * at `end` waits for the next block, whose event starts a run. Any other is due at once: no run that was kept has tried
   * it, or only at another tip, or it has its attempt now.
   */
  const leave = ({ run, kept, open }: Pass, end: NodeTip) => {
    for (const id of open) {
      if (kept.failed.has(id)) {
        run.retry();
      } else if (kept.waiting.get(id) !== end.hash) {
        run.again();
      }
    }
  };

  /**
   * The payout of the request in the best chain, recorded as its block, or none when it is proven that there is none up to
   * `tip`: a block after `from` that is a payout to its address (`isPayout`) and that no other request recorded. The block
   * the request recorded itself comes first, then the lowest one: a higher one may be the payout of a later request for
   * the same address, which looks only after its own attempt.
   */
  const findPayout = async (
    { store }: Pass,
    request: QueuedFaucetRequest,
    from = anchorOf(request),
  ): Promise<{ block?: NodeBlock; tip: NodeTip }> => {
    const tip = await provenTip();
    const own = await recorded(node, request.block_hash === null ? undefined : { hash: request.block_hash });
    if (own && own.height <= tip.height && (await onBestChain(own)) && isPayout(own, request.address)) {
      return { block: own, tip };
    }
    const taken = await store.faucetBlocks();
    const block = await search(from, tip, (next) => !taken.has(next.hash) && isPayout(next, request.address));
    if (block) {
      await claim(store, request, block);
    }
    return { block, tip };
  };

  /** Records the block as the payout of this request alone; the caller has proved by its coinbase that it is one. */
  const claim = async (store: WaystoneSyncStore, request: QueuedFaucetRequest, block: NodeBlock) => {
    await prove(block);
    if (!(await store.faucetMined(request.id, block.hash))) {
      throw new NodeResultError('the block the node named for the payout is the one of another request');
    }
  };

  /**
   * Mines the payout of the request, which is in no block up to `from`; undefined when the node refused its address: then
   * the request has failed.
   */
  const minePayout = async (
    pass: Pass,
    request: QueuedFaucetRequest,
    from: NodeTip,
  ): Promise<NodeBlock | undefined> => {
    let hash: string;
    try {
      [hash] = await node.generateToAddress(1, request.address);
    } catch (error) {
      if (!isRefusal(error, [ADDRESS_INVALID])) {
        throw error;
      }
      const { block } = await findPayout(pass, request, from);
      if (block === undefined) {
        await pass.store.faucetFailed(request.id, error.message);
      }
      return block;
    }
    pass.own.push(hash);
    // Only a block that came after the search is its payout, never an older one that pays the same address.
    const mined = await search(from, await provenTip(), (block) => block.hash === hash);
    if (mined === undefined || !isPayout(mined, request.address)) {
      throw new NodeResultError('the block the node named for the payout does not pay the request');
    }
    await claim(pass.store, request, mined);
    return mined;
  };

  /**
   * How many blocks the chain still needs above the payout before it is mature; none when it is 0 or less. The payout is
   * on the chain of the very tip its depth is counted from.
   */
  const missingAbove = async (payout: NodeBlock): Promise<number> => {
    const tip = await provenTip();
    await prove(payout);
    await unchanged(node, tip);
    return payout.height + FAUCET_MATURING_BLOCKS - tip.height;
  };

  const payFaucet = async (pass: Pass, request: QueuedFaucetRequest) => {
    await proveIdle();
    const found = await findPayout(pass, request);
    const block = found.block ?? (await minePayout(pass, request, found.tip));
    if (block === undefined) {
      return;
    }
    const coinbase = block.tx[0];
    // The request gets the whole reward (`isPayout`): it is nothing only once the subsidy has halved to nothing.
    if (sumOfOutputs(coinbase.vout) === 0) {
      await prove(block);
      await pass.store.faucetFailed(request.id, SUBSIDY_EXHAUSTED);
      return;
    }
    let missing = await missingAbove(block);
    if (missing > 0) {
      pass.own.push(...(await node.generateToAddress(missing, BURN_ADDRESS)));
      missing = await missingAbove(block);
    }
    if (missing > 0) {
      throw new NodeResultError('the payout is not mature yet');
    }
    await pass.store.faucetPaid(request.id, coinbase.txid, block.hash, block.height);
  };

  /** The block after `from` that holds the payment, if there is one, and the tip up to which that is proven. */
  const findMined = async (
    payment: QueuedPayment,
    from = anchorOf(payment),
  ): Promise<{ block?: NodeBlock; tip: NodeTip }> => {
    const tip = await provenTip();
    return { block: await search(from, tip, (block) => holds(block, payment.txid)), tip };
  };

  /** Leaves a refused payment queued until the chain may have lifted the refusal; it is logged once. */
  const wait = async ({ store, kept }: Pass, payment: QueuedPayment, tip: NodeTip, reason: string) => {
    // No block up to this tip holds it, so the next search starts there.
    await store.paymentAttempt(payment.id, tip);
    if (!kept.waiting.has(payment.id)) {
      log.warn('waystone payment waits for the chain', { id: payment.id, reason });
    }
    kept.waiting.set(payment.id, tip.hash);
  };

  /** The block the payment is in, found or mined; undefined when the node refused it and no block holds it. */
  const blockOf = async (pass: Pass, payment: QueuedPayment): Promise<NodeBlock | undefined> => {
    await proveIdle();
    const before = await findMined(payment);
    if (before.block) {
      return before.block;
    }
    let hash: string;
    try {
      ({ hash } = await node.generateBlock(BURN_ADDRESS, [payment.signed_tx]));
    } catch (error) {
      if (!isRefusal(error, PAYMENT_REFUSALS)) {
        throw error;
      }
      const { block: mined, tip } = await findMined(payment, before.tip);
      if (mined === undefined && isFinal(error)) {
        await pass.store.paymentRejected(payment.id, error.message);
        pass.kept.waiting.delete(payment.id);
      } else if (mined === undefined) {
        await wait(pass, payment, tip, error.message);
      }
      return mined;
    }
    pass.own.push(hash);
    const block = await node.getBlock(hash);
    facts.block(block);
    if (!holds(block, payment.txid)) {
      throw new NodeResultError('the block the node named for the payment does not hold it');
    }
    return block;
  };

  const relayPayment = async (pass: Pass, payment: QueuedPayment) => {
    const block = await blockOf(pass, payment);
    if (block) {
      await prove(block);
      pass.kept.checkedAbove = Math.min(pass.kept.checkedAbove, block.height - 1);
      await pass.store.paymentConfirmed(payment.id, block.hash, block.height);
      pass.kept.waiting.delete(payment.id);
    }
  };

  /** What leaves only the scan out: the node was too busy or too slow for it, or its answer is larger than one call takes. */
  const leavesScanOut = (error: unknown): error is Error =>
    [ScanBusyError, NodeLateError, RunOverError, NodeAnswerTooLargeError].some((kind) => error instanceof kind);

  /** The outputs of the scripts, proven, or the reason why the scan was left out. */
  const readOutputs = async (scripts: readonly string[]): Promise<NodeScan | string> => {
    share = OUTPUT_SHARE;
    try {
      const scanned = await node.scanScripts(scripts);
      await facts.tip(scanned);
      await facts.coins(scanned.unspents, scanned);
      return scanned;
    } catch (error) {
      if (leavesScanOut(error)) {
        return error.message;
      }
      throw error;
    } finally {
      share = 1;
    }
  };

  /** Stores the outputs of the live addresses; answers the tip they were read at (none without an address). */
  const scan = async (pass: Pass): Promise<NodeTip | undefined> => {
    const { run, store } = pass;
    const scripts = await store.liveScripts();
    run.open('address', scripts);
    const scanned = scripts.length === 0 ? undefined : await readOutputs(scripts);
    if (typeof scanned === 'string') {
      log.warn('waystone regtest scan left out: the node is busy or slow, or its answer is too large', {
        reason: scanned,
      });
      pass.outputsLeftOut = scanned;
      // wallet-api marks the balances as old from this commit on, not only once the last scan has aged.
      await store.utxosMissed(scanned);
      run.retry();
      return undefined;
    }
    await store.replaceUtxos(
      (scanned?.unspents ?? []).map((unspent) => ({
        txid: unspent.txid,
        vout: unspent.vout,
        scriptPubKey: unspent.scriptPubKey,
        amountSats: unspent.amountSats,
        height: unspent.height,
        coinbase: unspent.coinbase,
      })),
      scripts,
    );
    return scanned;
  };

  /**
   * Tells the event path how the blocks up to the end of a committed run hang together, from where the last run stopped.
   * Nothing but the log of the event path depends on it: an error leaves the blocks to the next run, and so does the
   * bound.
   */
  const link = async (run: WaystoneRun, { start, end, own }: Stretch) => {
    const before = memory.linked;
    let at = before ?? end;
    if (own && at.hash === start.hash) {
      at = end;
    }
    if (at.hash !== end.hash) {
      const take = (block: NodeBlock) => {
        facts.block(block);
        run.link([block]);
        at = { hash: block.hash, height: block.height };
        return false;
      };
      try {
        const walked = await walk(node, at, end, take, {
          first: Math.max(0, end.height - KEEP_BLOCKS),
          goesOn: () => left(LINK_SHARE) > 0,
        });
        at = walked.at;
        if (walked.end === 'bound') {
          run.behind(end.hash);
          run.again();
        }
      } catch (error) {
        if (!(error instanceof NodeUnreachableError || error instanceof NodeRpcError)) {
          throw error;
        }
        log.warn('waystone block links not read: the next run goes on', { reason: error.message });
        run.behind(end.hash);
        run.retry();
      }
    }
    if (at.hash !== before?.hash) {
      await inTransaction((store) => store.linkedUpTo(at));
      memory.linked = at;
    }
  };

  /** One run in its transaction; undefined when another run holds the lock. */
  const work = async (pass: Pass, start: NodeTip): Promise<Stretch | undefined> => {
    const { run, store, kept, own } = pass;
    if (!(await store.tryLock())) {
      return undefined;
    }
    kept.linked ??= await store.linkedBlock();
    run.open('block', [start.hash]);
    await followReorg(pass, start);
    pass.only = alone ? await nextTurn(pass) : undefined;
    await workOff(
      pass,
      'faucet request',
      await store.queuedFaucetRequests(triedOf(kept, 'faucet request')),
      (id, tip) => store.faucetAttempt(id, tip),
      (request) => payFaucet(pass, request),
    );
    await workOff(
      pass,
      'payment',
      await store.queuedPayments(triedOf(kept, 'payment')),
      (id, tip) => store.paymentAttempt(id, tip),
      (payment) => relayPayment(pass, payment),
    );
    const scanned = await scan(pass);
    const end = tipOf(await node.getBlockchainInfo());
    await facts.tip(end);
    leave(pass, end);
    if (scanned && scanned.hash !== end.hash) {
      // The tip changed under the run: the next one reads the outputs again at the tip there is then.
      run.late([scanned.hash]);
      run.again();
    }
    // News as well, unless the run mined that tip itself and every block between it and the tip it started with.
    const mined = own.at(-1) === end.hash && end.height === start.height + own.length;
    if (!mined) {
      run.late([end.hash]);
    }
    run.left('block', [end.hash]);
    // The height of the outputs, in the transaction that stores them: a coinbase output is mature only by that height.
    await store.writeNodeState('ok', pass.outputsLeftOut === undefined ? (scanned ?? end).height : null, null);
    return { start, end, own: mined };
  };

  /** One run of the job; answers whether it got through. What a committed run left out is added to `failures`. */
  const once = async (run: WaystoneRun, failures: Error[]): Promise<boolean> => {
    const stretch = await committed(run, failures);
    if (stretch) {
      await link(run, stretch);
    }
    return stretch !== undefined;
  };

  /** The transaction of a run; undefined when nothing of it is kept. */
  const committed = async (run: WaystoneRun, failures: Error[]): Promise<Stretch | undefined> => {
    startedAt = clock();
    inHand = undefined;
    /** Whether the node answered the check of this run and fits. */
    let usable = false;
    let begun = false;
    try {
      const info = await node.getBlockchainInfo();
      const mismatch = await nodeMismatch(node, info);
      if (mismatch) {
        await unavailable(mismatch);
        return undefined;
      }
      usable = true;
      const start = tipOf(info);
      await facts.tip(start);
      const kept: Kept = {
        ...memory,
        waiting: new Map(memory.waiting),
        failed: new Set(memory.failed),
        tried: new Map(memory.tried),
      };
      suspects.forEach((kind, id) => toTheBack(kept, id, kind));
      begun = true;
      const { stretch, leftOut } = await inTransaction(
        async (store) => {
          const pass: Pass = { run, store, kept, own: [], open: new Set() };
          return { stretch: await work(pass, start), leftOut: pass.outputsLeftOut };
        },
        () => left(1),
      );
      if (!stretch) {
        log.info('waystone regtest run skipped: another run holds the lock');
        return undefined;
      }
      // Committed: only now does the job believe what the run learned.
      memory = kept;
      alone = false;
      suspects.clear();
      if (leftOut !== undefined) {
        failures.push(new Error(`the UTXOs of the live addresses were not read: ${leftOut}`));
      }
      return stretch;
    } catch (error) {
      // Nothing of the run is stored, so nothing it learned is kept either.
      facts.forget();
      alone ||= begun;
      if (inHand) {
        suspects.delete(inHand.id);
        suspects.set(inHand.id, inHand.kind);
      }
      if (usable && error instanceof RunOverError) {
        // As in the shared job: the run was too long, which its failure shows; the node answered in it.
        await recordRolledBack(error);
        throw error;
      }
      if (error instanceof NodeUnreachableError || error instanceof NodeRpcError) {
        await unavailable(error.message);
        return undefined;
      }
      if (begun && !(error instanceof WaystoneStopped)) {
        await recordRolledBack(error as Error);
      }
      throw error;
    }
  };

  return {
    name: WAYSTONE_JOB,
    intervalMs: WAYSTONE_INTERVAL_MS,
    run: async () => {
      const failures: Error[] = [];
      await wake.run((run) => once(run, failures));
      // Only after the wake, as in the shared job: the run is committed, and its next run comes whatever it left out.
      if (failures.length > 0) {
        throw failures[0];
      }
    },
  };
}
