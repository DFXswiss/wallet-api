import { setTimeout as pause } from 'node:timers/promises';
import type { SyncDatabase } from '../database';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import {
  GRANT_AMOUNT_SATS,
  GRANT_FEE_SATS,
  GRANT_MAX_INPUTS,
  GrantReserve,
  ReserveOutput,
} from './waystone-grant-reserve';
import { WaystoneGrantStore } from './waystone-grant-store';
import { GrantRun, WaystoneGrantWake } from './waystone-grant-wake';
import { WAYSTONE_INTERVAL_MS, nodeMismatch, satsOf } from './waystone-job';
import {
  NodeAnswerTooLargeError,
  NodeLateError,
  NodeRpcError,
  NodeUnreachableError,
  NodeUnspent,
  RunOverError,
  ScanBusyError,
  WaystoneNodeClient,
} from './waystone-node-client';
import { SharedPayment, StoredBlock, WaystoneSharedStore } from './waystone-shared-store';
import { boundedStatements } from './waystone-statements';
import { WaystoneSyncStore } from './waystone-store';
import {
  SubmitBusyError,
  SubmitRefusedError,
  SubmitUnreachableError,
  WaystoneSubmitClient,
} from './waystone-submit-client';

export const WAYSTONE_SHARED_JOB = 'waystone.shared';
/** Blocks one run reads at most (bounded catch-up); the rest follows in the next runs. */
export const MAX_BLOCKS_PER_RUN = 50;
/** Scanned blocks kept for the reorg check; older ones are forgotten (their payments stay confirmed). */
export const KEEP_BLOCKS = 1000;
/** The reason of a faucet request in the shared mode. */
export const NO_SHARED_FAUCET = 'the shared network has no faucet';
/** Grants one run signs at most. */
export const GRANT_SIGN_BATCH = 5;
/**
 * Grants the reserve signs per hour at most, whatever else happens (a bound on how fast it can be drained): at most
 * 14,400 a day, 158,400,000 sats with their fees (docs/sync-service.md, "Welcome grant", "Capacity").
 */
export const GRANTS_PER_HOUR = 600;
/**
 * Grants signed within the hour that wait for their block at most, so their place in one block and in the producer's
 * queue, which its payments and those of the other environments share, stays small. It is no limit of all waiting
 * grants: one that no block took within the hour stays queued and may still be mined beside newer ones, but does not
 * count any more, so one that is stuck never stops the others for good.
 */
export const GRANTS_OPEN = 10;
/**
 * The outputs the reserve is kept in at least: one for every open grant, because an output (or its change) pays the
 * next grant only once the block of the last one is read. While it has fewer, the change of a grant is split.
 */
export const RESERVE_OUTPUTS = GRANTS_OPEN;
/**
 * The longest a run takes, its calls to the node and the queue and its own database statements together: after it no
 * call and no statement is made and the current one ends, so the run gives its database connection back. Together with
 * the pause between two runs it is below the age at which wallet-api takes the state of the node for old (60 s,
 * `NODE_STATE_MAX_AGE_SECONDS`).
 */
export const WAYSTONE_RUN_LIMIT_MS = 45_000;
/**
 * The parts of that time after which a run begins no further block, no further call to the queue, and after which a
 * `scantxoutset` ends: the rest is for the writes and the commit.
 */
export const SCAN_SHARE = 1 / 2;
export const QUEUE_SHARE = 3 / 4;
export const UTXO_SHARE = 9 / 10;
/** Live scripts one `scantxoutset` asks for at most: a request of under a megabyte and an answer of a few. */
export const SCAN_CHUNK = 10_000;
/** How often a run asks for a scan while the node is busy with the one of another caller, and the pause in between. */
export const SCAN_ATTEMPTS = 5;
export const SCAN_PAUSE_MS = 1_000;
/**
 * The time after the end of a full run from which the next run is full again; the runs an event starts before it do only
 * the work of the grants. A little below the interval, so every run of the interval is full, also when its timer fires
 * early; and by time, so steady events never keep the full run away.
 */
export const FULL_PAUSE_MS = WAYSTONE_INTERVAL_MS - 1_000;
/** The coinbase maturity, a copy of the parameter of the Waystone standard (https://waystone.info/standard/). */
export const GRANT_COINBASE_MATURITY = 100;

/** A row the queue answers for: a payment of an account or a welcome grant. */
type Submittable = {
  row: SharedPayment;
  submitted(height: number): Promise<void>;
  rejected(reason: string): Promise<void>;
  checked(): Promise<void>;
};

/** A queued row found in a block: a payment or a grant. */
type QueuedRow = { kind: 'payment' | 'grant'; id: string };

/** A run that ended early, with the reason the node state records. */
class NodeGone extends Error {}

/** A scan the node was too busy or too slow for: the step that needs it is left out, the rest of the run goes on. */
class ScanLeftOut extends Error {}

/** A scan whose answer is larger than the client takes (`SCAN_ANSWER_LIMIT_BYTES`): it says nothing about the node. */
class ScanTooLarge extends ScanLeftOut {}

/** What a committed run answers. */
type SharedRun = GrantRun & { nodeTip: number; utxosLeftOut: string | null };

/** The bounds of a run; tests pass their own. `clock` is a monotonic time in milliseconds. */
export type SharedJobBounds = { limitMs?: number; clock?: () => number; scanChunk?: number; scanPauseMs?: number };

/**
 * The job of the shared Waystone test network (live-config.ts, mode `shared`; docs/sync-service.md, "Waystone regtest
 * node"). It never mines and never relays through the node's mempool: the node is only read (`getblockchaininfo`,
 * `getblockcount`, `getblockhash`, `getblock`, `scantxoutset`), and signed payments and welcome grants go to the
 * private submission queue of the network's block producer. Each run:
 *
 * 1. checks the node (`chain` `regtest` and `waystone_experimental` true, else unavailable and nothing else);
 * 2. takes the advisory lock of the shared mode in its one database transaction (a second process skips the run);
 * 3. fails queued faucet requests (there is no faucet);
 * 4. follows the best chain: when the highest scanned block is no longer the node's block of its height, it walks
 *    back to the highest scanned block that still is, removes the blocks above it (with the incoming outputs recorded
 *    in them) and queues the payments and grants confirmed in them again; then it reads at most `MAX_BLOCKS_PER_RUN`
 *    new blocks, each checked against its parent, confirms every queued payment and grant whose txid is in one of
 *    them and records every output to a live address (`waystone_incoming`). Nothing else confirms, not the queue's
 *    `mined`;
 * 5. chooses the payments and grants of step 6, then, with the operator reserve (`reserve`, only while the welcome
 *    grant is on) and once the scan has caught up, signs pending grants (README.md, "Welcome grant"): at most
 *    `GRANT_SIGN_BATCH` per run, `GRANTS_PER_HOUR` per hour and `GRANTS_OPEN` that wait for their block, each from
 *    mature reserve outputs no other grant holds (the change is split until the reserve has `RESERVE_OUTPUTS`);
 *    a reserve too small leaves them pending (logged). A grant signed in a run is handed out only by a later run, after
 *    its bytes and its reserve inputs were committed: a rollback can never sign one grant twice with other inputs;
 * 6. hands each chosen payment and grant to the queue: a first submission, or the identical hex again when the queue
 *    does not know it (any more), at most 10 of each per run, never asked first and then least recently answered first
 *    (a row stuck in one answer goes to the back); after a 429 of the queue no call before its `Retry-After` has
 *    passed (`queue-full`, `rate-limited`). A payment the queue rejected (final: the node refused it alone with a
 *    consensus reason) or whose submission it refused (400 or 413) becomes `rejected` with its reason, a grant
 *    `failed` (never signed again), but only once the scan has caught up with the node, so a transaction that is in a
 *    block not yet read is never rejected;
 * 7. makes the stored UTXOs of the live addresses those of `scantxoutset` (the node's best chain, so a reorg rebuilds
 *    them), `SCAN_CHUNK` scripts per call, and writes only what changed (`storeUtxos`). Each answer is stored before the
 *    next call, so a run holds one at a time; one that is too large is asked for again in halves. Outputs that move
 *    between two calls of one run are right after the next run.
 *
 * The node runs one scan at a time, for all of its callers together. While it is busy the run asks again, at most
 * `SCAN_ATTEMPTS` times; then, and when a scan is late, the step that needs it is left out: pending grants stay pending,
 * the stored UTXOs that were not read stay as they are, everything else of the run is kept, and the node stays
 * available. How the scan of the live addresses ended is recorded in the same transaction (`recordUtxoScan`), so
 * wallet-api marks a balance that may be old as such. A run without its UTXOs also fails after its commit, so the state
 * of the job shows UTXOs that stay old. Only a full run counts as a success of the job.
 *
 * An unreachable node or an error answer ends the run with the node unavailable and rolls its transaction back; the
 * next run does the same work again (a submission again is the identical hex, which the queue takes once, and a grant
 * mined after a rolled-back submission is confirmed by the scan: it stays queued, and its `attempt_height` from the
 * signing starts the scan low enough also after a restart; a grant signed in a rolled-back run was never handed out
 * and is signed again). An unreachable queue leaves the payments and
 * grants queued and is logged; the node stays available.
 *
 * A run takes at most `limitMs` in all, however slowly the node, the queue and the database answer: with half of it used
 * the scan begins no further block (what it read is kept, the rest follows in the next run), with three quarters used
 * no further call goes to the queue (the rows stay queued), with nine tenths used a scan ends, and with all of it used
 * the run rolls back and fails. The node answered at the start of such a run, so it stays available: a long run is the
 * job's trouble, which its state shows, and no reason for the routes to refuse everyone. Each statement of the run is
 * bounded besides (`boundedStatements`); one that takes longer fails the run.
 *
 * `wake` is the event path of the grants (waystone-grant-wake.ts): once a run that signed grants is committed, the next
 * run starts shortly after it and hands them out. A run less than `FULL_PAUSE_MS` after the last full one does only the
 * work of the grants: steps 1 and 2, the first submission of signed grants, and the signing, which needs the scan at the
 * node's tip. It reads no block, scans no live address and leaves payments alone. When the node has a block no full run
 * has met yet, it becomes a full run, so a new block costs at most one more. It asks the node for the outputs of the
 * reserve only when the limits allow a grant to be signed, and not again at a height at which the reserve was too small.
 *
 * `grantsEnabled` is the switch `waystoneWelcomeGrant`. While it is off the job signs no grant and hands none to the
 * producer (steps 5 and 6 leave the grants out). It still follows a grant whose transaction an earlier run handed out
 * to its block (step 4: confirmation and reorg), so the reserve outputs of a transaction that may still be mined stay
 * held and its status stays true (README.md, "Welcome grant", the declared exception of the switch).
 */
export function waystoneSharedJob(
  db: SyncDatabase,
  nodeClient: WaystoneNodeClient,
  queueClient: WaystoneSubmitClient,
  log: SyncLogger,
  now: () => number = Date.now,
  reserve: GrantReserve | null = null,
  grantsEnabled = reserve !== null,
  {
    limitMs = WAYSTONE_RUN_LIMIT_MS,
    clock = () => performance.now(),
    scanChunk = SCAN_CHUNK,
    scanPauseMs = SCAN_PAUSE_MS,
  }: SharedJobBounds = {},
  wake = new WaystoneGrantWake(),
): SyncJob {
  /** The start of the current run (`clock`); the runs of a job never overlap. */
  let startedAt = 0;
  /** What is left of a share of the run's time, in milliseconds. */
  const left = (share: number) => startedAt + limitMs * share - clock();
  const node = nodeClient.within(() => left(1));
  const scanner = nodeClient.within(() => left(UTXO_SHARE));
  const queue = queueClient.within(() => left(QUEUE_SHARE));
  const state = new WaystoneSyncStore(db);
  /** No call to the queue before this time (ms): the `Retry-After` of its last 429. */
  let queueNotBefore = 0;
  /** Whether the current run does everything, or only the work of the grants. */
  let full = true;
  /** Whether the current run did nothing because another run holds the lock. */
  let skipped = false;
  /** The end of the last full run (`clock`). */
  let fullEndedAt = -Infinity;
  /** The node's tip the last full run met. */
  let fullHeight: number | null = null;
  /** The node's tip at which the reserve was too small for the next grant: only a block or a full run changes that. */
  let lowHeight: number | null = null;

  /** The one write after a run, in a bounded transaction of its own. */
  const record = (status: 'ok' | 'unavailable', height: number | null, reason: string | null) =>
    db.transaction((tx) => state.writeNodeState(status, height, reason, boundedStatements(tx)));

  const unavailable = async (reason: string) => {
    log.warn('waystone shared node unavailable', { reason });
    await record('unavailable', null, reason);
  };

  /** The unspent outputs of the scripts, or `ScanLeftOut` when the node stays busy, is late or answers too much. */
  const scan = async (scripts: readonly string[]): Promise<NodeUnspent[]> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await scanner.scanScripts(scripts);
      } catch (error) {
        const busy = error instanceof ScanBusyError;
        if (busy && attempt < SCAN_ATTEMPTS && left(UTXO_SHARE) > scanPauseMs) {
          await pause(scanPauseMs);
        } else if (busy || error instanceof NodeLateError || error instanceof RunOverError) {
          throw new ScanLeftOut((error as Error).message);
        } else if (error instanceof NodeAnswerTooLargeError) {
          throw new ScanTooLarge(error.message);
        } else {
          throw error;
        }
      }
    }
  };

  /** Does a step that needs a scan; answers the reason when it was left out, else null. */
  const unlessLeftOut = async (step: string, action: () => Promise<void>): Promise<string | null> => {
    try {
      await action();
      return null;
    } catch (error) {
      if (!(error instanceof ScanLeftOut)) {
        throw error;
      }
      log.warn('waystone shared scan left out: the node is busy or slow', { step, reason: error.message });
      return error.message;
    }
  };

  /** The height to start the first scan at: the earliest queued submission, else the node's tip. */
  const startHeight = async (
    store: WaystoneSharedStore,
    grants: WaystoneGrantStore,
    nodeTip: number,
  ): Promise<number> => {
    const attempts = [await store.earliestAttempt(), await grants.earliestAttempt()].filter(
      (height): height is number => height !== null,
    );
    return attempts.length === 0 ? nodeTip : Math.min(Math.min(...attempts) + 1, nodeTip);
  };

  /** Removes the scanned blocks above `height` and queues their payments and grants again. */
  const rollback = async (store: WaystoneSharedStore, grants: WaystoneGrantStore, height: number) => [
    ...(await store.rollbackAbove(height)),
    ...(await grants.rollbackAbove(height)),
  ];

  /**
   * The highest scanned block the node still has at its height, after removing the ones above it; when none is left,
   * everything scanned is removed and the scan starts again `KEEP_BLOCKS` below the lowest scanned block.
   */
  const followBestChain = async (
    store: WaystoneSharedStore,
    grants: WaystoneGrantStore,
    nodeTip: number,
  ): Promise<{ parent: StoredBlock } | { restart: number }> => {
    const stored = await store.blocks();
    for (const block of stored) {
      if (block.height <= nodeTip && (await node.getBlockHash(block.height)) === block.hash) {
        const requeued = await rollback(store, grants, block.height);
        if (requeued.length > 0) {
          log.warn('waystone shared reorg: payments queued again', { height: block.height, payments: requeued });
        }
        return { parent: block };
      }
    }
    const requeued = await rollback(store, grants, -1);
    log.warn('waystone shared reorg below every scanned block: scanning again', { payments: requeued });
    const lowest = (stored.at(-1) as StoredBlock).height;
    return { restart: Math.max(0, Math.min(lowest, nodeTip) - KEEP_BLOCKS) };
  };

  /** Reads the new blocks of the best chain; answers the height up to which the chain is scanned. */
  const scanChain = async (
    store: WaystoneSharedStore,
    grants: WaystoneGrantStore,
    nodeTip: number,
    scripts: readonly string[],
  ) => {
    let parent = await store.tip();
    let first: number;
    if (parent && (parent.height > nodeTip || (await node.getBlockHash(parent.height)) !== parent.hash)) {
      const followed = await followBestChain(store, grants, nodeTip);
      parent = 'parent' in followed ? followed.parent : undefined;
      first = 'parent' in followed ? followed.parent.height + 1 : followed.restart;
    } else {
      first = parent ? parent.height + 1 : await startHeight(store, grants, nodeTip);
    }
    const last = Math.min(nodeTip, first + MAX_BLOCKS_PER_RUN - 1);
    const queued = new Map<string, QueuedRow>();
    for (const [txid, id] of await store.queuedTxids()) {
      queued.set(txid, { kind: 'payment', id });
    }
    for (const [txid, id] of await grants.queuedTxids()) {
      queued.set(txid, { kind: 'grant', id });
    }
    const live = new Set(scripts);
    let scanned = first - 1;
    for (let height = first; height <= last; height++) {
      if (left(SCAN_SHARE) <= 0) {
        log.warn('waystone shared scan stopped early: the node is slow', { scanned, tip: nodeTip });
        break;
      }
      const hash = await node.getBlockHash(height);
      const block = await node.getBlock(hash);
      if (parent && block.previousblockhash !== parent.hash) {
        // The chain moved while it was read: the next run follows it from the stored blocks.
        log.warn('waystone shared chain moved during the scan', { height });
        break;
      }
      await store.addBlock(height, hash);
      for (const tx of block.tx) {
        const row = queued.get(tx.txid);
        if (row !== undefined) {
          await (row.kind === 'payment'
            ? store.confirmed(row.id, hash, height)
            : grants.confirmed(row.id, hash, height));
          queued.delete(tx.txid);
        }
        for (const [vout, output] of tx.vout.entries()) {
          if (live.has(output.scriptPubKey.hex)) {
            await store.addIncoming({
              txid: tx.txid,
              vout,
              scriptPubKey: output.scriptPubKey.hex,
              amountSats: satsOf(output.value),
              blockHash: hash,
              height,
            });
          }
        }
      }
      parent = { height, hash };
      scanned = height;
    }
    await store.pruneBelow(scanned - KEEP_BLOCKS + 1);
    return scanned;
  };

  /**
   * Signs pending grants from the reserve: mature outputs of the reserve script (a coinbase output with at least
   * `GRANT_COINBASE_MATURITY` confirmations, any other output once it is in a block), not held by a queued or confirmed
   * grant, largest first, at most `GRANT_MAX_INPUTS` per grant. While the reserve has fewer mature outputs than
   * `RESERVE_OUTPUTS`, the change of the next grants makes up for the missing ones. Answers how many it signed.
   */
  const signGrants = async (grants: WaystoneGrantStore, signer: GrantReserve, nodeTip: number): Promise<number> => {
    await grants.failOrphans();
    const hourly = GRANTS_PER_HOUR - (await grants.signedWithin(3600));
    if (hourly <= 0) {
      log.warn('waystone grant hourly budget used: grants stay pending', { perHour: GRANTS_PER_HOUR });
      return 0;
    }
    const budget = Math.min(GRANT_SIGN_BATCH, hourly, GRANTS_OPEN - (await grants.openWithin(3600)));
    // With `GRANTS_OPEN` waiting for their block the next ones are signed once it is read.
    const pending = budget > 0 ? await grants.pending(budget) : [];
    if (pending.length === 0) {
      return 0;
    }
    const locked = await grants.lockedOutpoints();
    const mature = (await scan([signer.scriptPubKey])).filter(
      (unspent) =>
        unspent.scriptPubKey === signer.scriptPubKey &&
        (unspent.coinbase !== true || nodeTip - unspent.height + 1 >= GRANT_COINBASE_MATURITY),
    );
    let missing = Math.max(0, RESERVE_OUTPUTS - mature.length);
    const spendable: ReserveOutput[] = mature
      .filter((unspent) => !locked.has(`${unspent.txid}:${unspent.vout}`))
      .map((unspent) => ({ txid: unspent.txid, vout: unspent.vout, amountSats: satsOf(unspent.amount) }))
      .sort((a, b) => b.amountSats - a.amountSats || a.txid.localeCompare(b.txid) || a.vout - b.vout);
    const need = GRANT_AMOUNT_SATS + GRANT_FEE_SATS;
    for (const [count, grant] of pending.entries()) {
      const chosen: ReserveOutput[] = [];
      let total = 0;
      while (total < need && chosen.length < GRANT_MAX_INPUTS && spendable.length > 0) {
        const next = spendable.shift() as ReserveOutput;
        chosen.push(next);
        total += next.amountSats;
      }
      if (total < need) {
        log.warn('waystone grant reserve low: grants stay pending', {
          reserve: signer.address,
          spendableSats: total + spendable.reduce((sum, output) => sum + output.amountSats, 0),
          pending: pending.length,
        });
        lowHeight = nodeTip;
        return count;
      }
      const signed = signer.sign(chosen, grant.script_pubkey, missing + 1);
      missing = 0;
      // The row is locked for the run, so it cannot have changed; if it did, nothing of the run is kept.
      if (!(await grants.signed(grant.id, grant.script_pubkey, signed, chosen, nodeTip))) {
        throw new Error('a pending grant changed while it was signed');
      }
      log.info('waystone grant signed', { grant: grant.id, txid: signed.txid });
    }
    return pending.length;
  };

  const submit = async (item: Submittable, nodeTip: number, caughtUp: boolean) => {
    const payment = item.row;
    if (payment.submitted_at !== null) {
      const known = await queue.status(payment.txid);
      if (known?.status === 'rejected') {
        if (caughtUp) {
          await item.rejected(known.reason ?? 'rejected by the block producer');
        }
        return;
      }
      if (known !== null) {
        // Queued or mined: only a block of the node confirms it. A `mined` the scan cannot see: the queue's block left
        // the best chain (a reorg); the queue does not mine a finished txid again, so the operator must act.
        if (known.status === 'mined' && caughtUp && known.height !== null && known.height <= nodeTip) {
          log.warn('waystone queue reports a payment mined in a block outside the best chain', {
            txid: payment.txid,
            blockhash: known.blockhash,
            height: known.height,
          });
        }
        return;
      }
    }
    // A first submission, or the queue does not know it (any more): the identical hex again.
    let answer;
    try {
      answer = await queue.submit(payment.txid, payment.signed_tx);
    } catch (error) {
      if (!(error instanceof SubmitRefusedError)) {
        throw error;
      }
      // The queue refuses this transaction itself; it was never taken, so it is in no block of the queue's producer.
      if (caughtUp) {
        await item.rejected(error.message);
      }
      return;
    }
    await item.submitted(nodeTip);
    if (answer.status === 'rejected' && caughtUp) {
      await item.rejected(answer.reason ?? 'rejected by the block producer');
    }
  };

  /** The queued grants, all of them in a full run, else only those the producer never got. */
  const queuedGrants = async (grants: WaystoneGrantStore): Promise<SharedPayment[]> =>
    grantsEnabled ? (await grants.queued()).filter((row) => full || row.submitted_at === null) : [];

  /** The queued payments (only in a full run), then the queued grants, each with the writes of its table. */
  const submittables = async (store: WaystoneSharedStore, grants: WaystoneGrantStore): Promise<Submittable[]> => [
    ...(full ? await store.queuedPayments() : []).map((row) => ({
      row,
      submitted: (height: number) => store.submitted(row.id, height),
      rejected: (reason: string) => store.rejected(row.id, reason),
      checked: () => store.queueChecked(row.id),
    })),
    ...(await queuedGrants(grants)).map((row) => ({
      row,
      submitted: (height: number) => grants.submitted(row.id, height),
      rejected: async (reason: string) => {
        log.warn('waystone grant refused by the block producer: failed, never paid again', {
          grant: row.id,
          txid: row.txid,
          reason,
        });
        await grants.failed(row.id, reason);
      },
      checked: () => grants.queueChecked(row.id),
    })),
  ];

  /**
   * Makes the stored outputs of `scripts` those of one scan, or of one for each half when its answer is too large. What
   * is read is stored before the next scan, so a run never holds more than one answer. Answers the reason when a single
   * script has too many outputs: its rows stay as they are, and the other scripts go on.
   */
  const scanPart = async (store: WaystoneSharedStore, scripts: readonly string[]): Promise<ScanTooLarge | null> => {
    let unspents: NodeUnspent[];
    try {
      unspents = await scan(scripts);
    } catch (error) {
      if (!(error instanceof ScanTooLarge)) {
        throw error;
      }
      if (scripts.length === 1) {
        return error;
      }
      const half = Math.ceil(scripts.length / 2);
      const first = await scanPart(store, scripts.slice(0, half));
      return (await scanPart(store, scripts.slice(half))) ?? first;
    }
    await store.replaceUtxos(
      unspents.map((unspent) => ({
        txid: unspent.txid,
        vout: unspent.vout,
        scriptPubKey: unspent.scriptPubKey,
        amountSats: satsOf(unspent.amount),
        height: unspent.height,
        coinbase: unspent.coinbase === true,
      })),
      scripts,
    );
    return null;
  };

  const scanUtxos = async (store: WaystoneSharedStore, scripts: readonly string[]) => {
    await store.forgetUtxos();
    let tooLarge: ScanTooLarge | null = null;
    for (let first = 0; first < scripts.length; first += scanChunk) {
      tooLarge = (await scanPart(store, scripts.slice(first, first + scanChunk))) ?? tooLarge;
    }
    if (tooLarge !== null) {
      throw tooLarge;
    }
  };

  /** Whether the scan stands at the node's best block, without reading one. */
  const scannedToTip = async (store: WaystoneSharedStore, nodeTip: number): Promise<boolean> => {
    const tip = await store.tip();
    return tip?.height === nodeTip && (await node.getBlockHash(nodeTip)) === tip.hash;
  };

  /**
   * One run in the locked transaction; answers its grants, the node's tip and why the UTXOs were left out (null when they
   * were not), or null when another run holds the lock.
   */
  const work = async (store: WaystoneSharedStore, grants: WaystoneGrantStore): Promise<SharedRun | null> => {
    try {
      if (!(await store.tryLock())) {
        return null;
      }
      const nodeTip = await node.getBlockCount();
      let caughtUp = !full && (await scannedToTip(store, nodeTip));
      // A block no full run has met: read it now, it may confirm the grants the next ones wait for.
      full ||= !caughtUp && nodeTip !== fullHeight;
      let scripts: readonly string[] = [];
      if (full) {
        fullHeight = nodeTip;
        lowHeight = null;
        await store.failQueuedFaucetRequests(NO_SHARED_FAUCET);
        scripts = await store.liveScripts();
        caughtUp = (await scanChain(store, grants, nodeTip, scripts)) >= nodeTip;
      }
      // What goes to the producer is chosen before anything is signed: a grant signed in this run waits for the next
      // run, so only a transaction whose bytes an earlier run committed is ever handed out (the store's query says the
      // same). When this run rolls back after a submission, the grant stays queued with the identical bytes.
      const items = await submittables(store, grants);
      const newestPending = grantsEnabled && reserve ? await grants.newestPending() : null;
      const signer = grantsEnabled && caughtUp && nodeTip !== lowHeight ? reserve : null;
      let signed = 0;
      let waits = caughtUp ? null : 'the scan has not caught up with the node';
      if (signer) {
        waits = await unlessLeftOut('grants', async () => {
          signed = await signGrants(grants, signer, nodeTip);
        });
      }
      if (now() < queueNotBefore) {
        log.info('waystone submission queue asked to wait: payments stay queued', {
          until: new Date(queueNotBefore).toISOString(),
        });
      } else {
        try {
          for (const item of items) {
            await submit(item, nodeTip, caughtUp);
            // Answered: to the back of the slots, so a row stuck in one answer never holds back newer ones.
            await item.checked();
          }
        } catch (error) {
          if (error instanceof SubmitBusyError) {
            queueNotBefore = now() + error.retryAfterSeconds * 1000;
            log.warn('waystone submission queue busy: payments stay queued', {
              reason: error.message,
              retryAfterSeconds: error.retryAfterSeconds,
            });
          } else if (error instanceof SubmitUnreachableError) {
            log.warn('waystone submission queue unavailable: payments stay queued', { reason: error.message });
          } else {
            throw error;
          }
        }
      }
      let utxosLeftOut: string | null = null;
      if (full) {
        utxosLeftOut = await unlessLeftOut('utxos', () => scanUtxos(store, scripts));
        // Committed with the payments this run confirmed: a balance that still counts what they spent is marked old.
        await store.utxosScanned(utxosLeftOut);
      }
      return { nodeTip, utxosLeftOut, newestPending, signed, waits: newestPending === null ? null : waits };
    } catch (error) {
      if (error instanceof RunOverError) {
        throw error;
      }
      if (error instanceof NodeUnreachableError || error instanceof NodeRpcError) {
        throw new NodeGone(error.message);
      }
      throw error;
    }
  };

  /**
   * One run; answers what it did once it is committed, or null when it did not get through. What failed after the commit
   * is added to `failures`: the grants the run signed are stored, so their next run must not wait for the interval.
   */
  const once = async (failures: unknown[]): Promise<SharedRun | null> => {
    startedAt = clock();
    let info: { chain: string; blocks: number; waystone_experimental?: unknown };
    try {
      info = await node.getBlockchainInfo();
    } catch (error) {
      if (error instanceof NodeUnreachableError || error instanceof NodeRpcError) {
        await unavailable(error.message);
        return null;
      }
      throw error;
    }
    const mismatch = nodeMismatch(info);
    if (mismatch) {
      await unavailable(mismatch);
      return null;
    }
    let done: SharedRun | null;
    try {
      done = await db.transaction((tx) => {
        const bounded = boundedStatements(tx, () => left(1));
        return work(new WaystoneSharedStore(bounded), new WaystoneGrantStore(bounded));
      });
    } catch (error) {
      if (error instanceof NodeGone) {
        await unavailable(error.message);
        return null;
      }
      if (error instanceof RunOverError) {
        // The node answered in this run; the height stays that of the last run that was kept.
        await record('ok', null, null);
      }
      throw error;
    }
    if (done === null) {
      log.info('waystone shared run skipped: another run holds the lock');
      skipped = true;
      return null;
    }
    try {
      await record('ok', done.nodeTip, null);
    } catch (error) {
      failures.push(error);
    }
    if (done.utxosLeftOut !== null) {
      failures.push(new Error(`the UTXOs of the live addresses were not read: ${done.utxosLeftOut}`));
    }
    return done;
  };

  return {
    name: WAYSTONE_SHARED_JOB,
    intervalMs: WAYSTONE_INTERVAL_MS,
    run: async () => {
      const failures: unknown[] = [];
      skipped = false;
      await wake.run(async () => {
        full = !wake.paced || clock() - fullEndedAt >= FULL_PAUSE_MS;
        try {
          return await once(failures);
        } finally {
          // Also after a run that failed: steady events never repeat it before its time either.
          if (full) {
            fullEndedAt = clock();
          }
        }
      });
      // Only after the wake: the run is committed, and the grants it signed are handed out whatever failed after it.
      if (failures.length > 0) {
        throw failures[0];
      }
      // Only a full run is a success of the job: the runs of the grants in between never hide that the full ones fail.
      // Nor does a run that did nothing because another process holds the lock: it read no block and no address, so the
      // last success and the last error of the job stay those of the last run that worked.
      return { partial: !full || skipped };
    },
  };
}
