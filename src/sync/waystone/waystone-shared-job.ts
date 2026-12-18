import type { SyncDatabase } from '../database';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import { WAYSTONE_INTERVAL_MS, nodeMismatch, satsOf } from './waystone-job';
import { NodeRpcError, NodeUnreachableError, WaystoneNodeClient } from './waystone-node-client';
import { SharedPayment, StoredBlock, WaystoneSharedStore } from './waystone-shared-store';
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

/** A run that ended early, with the reason the node state records. */
class NodeGone extends Error {}

/**
 * The job of the shared Waystone DEV network (live-config.ts, mode `shared`; docs/sync-service.md, "Waystone regtest
 * node"). It never mines and never relays through the node's mempool: the node is only read (`getblockchaininfo`,
 * `getblockcount`, `getblockhash`, `getblock`, `scantxoutset`), and signed payments go to the private submission queue
 * of the network's block producer. Each run:
 *
 * 1. checks the node (`chain` `regtest` and `waystone_experimental` true, else unavailable and nothing else);
 * 2. takes the advisory lock of the shared mode in its one database transaction (a second process skips the run);
 * 3. fails queued faucet requests (there is no faucet);
 * 4. follows the best chain: when the highest scanned block is no longer the node's block of its height, it walks
 *    back to the highest scanned block that still is, removes the blocks above it and queues the payments confirmed in
 *    them again; then it reads at most `MAX_BLOCKS_PER_RUN` new blocks, each checked against its parent, and confirms
 *    every queued payment whose txid is in one of them. Nothing else confirms a payment, not the queue's `mined`;
 * 5. hands each queued payment to the queue: a first submission, or the identical hex again when the queue does not
 *    know it (any more), at most 10 per run, never asked first and then least recently answered first (a payment
 *    stuck in one answer goes to the back); after a 429 of the queue no call before its `Retry-After` has passed
 *    (`queue-full`, `rate-limited`). A payment the queue rejected (final: the node refused it alone with a consensus
 *    reason) or whose submission it refused (400 or 413) becomes `rejected` with its reason, but only once the scan
 *    has caught up with the node, so a payment that is in a block not yet read is never rejected;
 * 6. replaces the UTXOs of the live addresses with `scantxoutset` (the node's best chain, so a reorg rebuilds them).
 *
 * An unreachable node or an error answer ends the run with the node unavailable and rolls its transaction back; the
 * next run does the same work again (a submission again is the identical hex, which the queue takes once). An
 * unreachable queue leaves the payments queued and is logged; the node stays available.
 */
export function waystoneSharedJob(
  db: SyncDatabase,
  node: WaystoneNodeClient,
  queue: WaystoneSubmitClient,
  log: SyncLogger,
  now: () => number = Date.now,
): SyncJob {
  const state = new WaystoneSyncStore(db);
  /** No call to the queue before this time (ms): the `Retry-After` of its last 429. */
  let queueNotBefore = 0;

  const unavailable = async (reason: string) => {
    log.warn('waystone shared node unavailable', { reason });
    await state.writeNodeState('unavailable', null, reason);
  };

  /** The height to start the first scan at: the earliest queued submission, else the node's tip. */
  const startHeight = async (store: WaystoneSharedStore, nodeTip: number): Promise<number> => {
    const earliest = await store.earliestAttempt();
    return earliest === null ? nodeTip : Math.min(earliest + 1, nodeTip);
  };

  /**
   * The highest scanned block the node still has at its height, after removing the ones above it; when none is left,
   * everything scanned is removed and the scan starts again `KEEP_BLOCKS` below the lowest scanned block.
   */
  const followBestChain = async (
    store: WaystoneSharedStore,
    nodeTip: number,
  ): Promise<{ parent: StoredBlock } | { restart: number }> => {
    const stored = await store.blocks();
    for (const block of stored) {
      if (block.height <= nodeTip && (await node.getBlockHash(block.height)) === block.hash) {
        const requeued = await store.rollbackAbove(block.height);
        if (requeued.length > 0) {
          log.warn('waystone shared reorg: payments queued again', { height: block.height, payments: requeued });
        }
        return { parent: block };
      }
    }
    const requeued = await store.rollbackAbove(-1);
    log.warn('waystone shared reorg below every scanned block: scanning again', { payments: requeued });
    const lowest = (stored.at(-1) as StoredBlock).height;
    return { restart: Math.max(0, Math.min(lowest, nodeTip) - KEEP_BLOCKS) };
  };

  /** Reads the new blocks of the best chain; answers the height up to which the chain is scanned. */
  const scanChain = async (store: WaystoneSharedStore, nodeTip: number): Promise<number> => {
    let parent = await store.tip();
    let first: number;
    if (parent && (parent.height > nodeTip || (await node.getBlockHash(parent.height)) !== parent.hash)) {
      const followed = await followBestChain(store, nodeTip);
      parent = 'parent' in followed ? followed.parent : undefined;
      first = 'parent' in followed ? followed.parent.height + 1 : followed.restart;
    } else {
      first = parent ? parent.height + 1 : await startHeight(store, nodeTip);
    }
    const last = Math.min(nodeTip, first + MAX_BLOCKS_PER_RUN - 1);
    const queued = await store.queuedTxids();
    let scanned = first - 1;
    for (let height = first; height <= last; height++) {
      const hash = await node.getBlockHash(height);
      const block = await node.getBlock(hash);
      if (parent && block.previousblockhash !== parent.hash) {
        // The chain moved while it was read: the next run follows it from the stored blocks.
        log.warn('waystone shared chain moved during the scan', { height });
        break;
      }
      await store.addBlock(height, hash);
      for (const tx of block.tx) {
        const id = queued.get(tx.txid);
        if (id !== undefined) {
          await store.confirmed(id, hash, height);
          queued.delete(tx.txid);
        }
      }
      parent = { height, hash };
      scanned = height;
    }
    await store.pruneBelow(scanned - KEEP_BLOCKS + 1);
    return scanned;
  };

  const submit = async (store: WaystoneSharedStore, payment: SharedPayment, nodeTip: number, caughtUp: boolean) => {
    if (payment.submitted_at !== null) {
      const known = await queue.status(payment.txid);
      if (known?.status === 'rejected') {
        if (caughtUp) {
          await store.rejected(payment.id, known.reason ?? 'rejected by the block producer');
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
        await store.rejected(payment.id, error.message);
      }
      return;
    }
    await store.submitted(payment.id, nodeTip);
    if (answer.status === 'rejected' && caughtUp) {
      await store.rejected(payment.id, answer.reason ?? 'rejected by the block producer');
    }
  };

  const scanUtxos = async (store: WaystoneSharedStore) => {
    const scripts = await store.liveScripts();
    const unspents = scripts.length === 0 ? [] : await node.scanScripts(scripts);
    await store.replaceUtxos(
      unspents.map((unspent) => ({
        txid: unspent.txid,
        vout: unspent.vout,
        scriptPubKey: unspent.scriptPubKey,
        amountSats: satsOf(unspent.amount),
        height: unspent.height,
        coinbase: unspent.coinbase === true,
      })),
    );
  };

  /** One run in the locked transaction; answers the node's tip, or null when another run holds the lock. */
  const work = async (store: WaystoneSharedStore): Promise<number | null> => {
    if (!(await store.tryLock())) {
      return null;
    }
    try {
      await store.failQueuedFaucetRequests(NO_SHARED_FAUCET);
      const nodeTip = await node.getBlockCount();
      const scanned = await scanChain(store, nodeTip);
      if (now() < queueNotBefore) {
        log.info('waystone submission queue asked to wait: payments stay queued', {
          until: new Date(queueNotBefore).toISOString(),
        });
      } else {
        try {
          for (const payment of await store.queuedPayments()) {
            await submit(store, payment, nodeTip, scanned >= nodeTip);
            // Answered: to the back of the slots, so a payment stuck in one answer never holds back newer ones.
            await store.queueChecked(payment.id);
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
      await scanUtxos(store);
      return nodeTip;
    } catch (error) {
      if (error instanceof NodeUnreachableError || error instanceof NodeRpcError) {
        throw new NodeGone(error.message);
      }
      throw error;
    }
  };

  return {
    name: WAYSTONE_SHARED_JOB,
    intervalMs: WAYSTONE_INTERVAL_MS,
    run: async () => {
      let info: { chain: string; blocks: number; waystone_experimental?: unknown };
      try {
        info = await node.getBlockchainInfo();
      } catch (error) {
        if (error instanceof NodeUnreachableError || error instanceof NodeRpcError) {
          await unavailable(error.message);
          return;
        }
        throw error;
      }
      const mismatch = nodeMismatch(info);
      if (mismatch) {
        await unavailable(mismatch);
        return;
      }
      let height: number | null;
      try {
        height = await db.transaction((tx) => work(new WaystoneSharedStore(tx)));
      } catch (error) {
        if (error instanceof NodeGone) {
          await unavailable(error.message);
          return;
        }
        throw error;
      }
      if (height === null) {
        log.info('waystone shared run skipped: another run holds the lock');
        return;
      }
      await state.writeNodeState('ok', height, null);
    },
  };
}
