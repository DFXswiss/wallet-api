import { BURN_ADDRESS, p2mrScriptOfAddress } from '../../waystone/live/live-keys';
import { WAYSTONE_GENESIS_HASH, WAYSTONE_RULES_VERSION } from '../../waystone/drafts';
import { toHex } from '../../waystone/p2mr';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import {
  NodeInfo,
  NodeResultError,
  NodeRpcError,
  NodeTip,
  NodeUnreachableError,
  WaystoneNodeClient,
  tipOf,
} from './waystone-node-client';
import { QueuedFaucetRequest, QueuedPayment, WAYSTONE_BATCH, WaystoneSyncStore } from './waystone-store';
import { WaystoneRun, WaystoneWake } from './waystone-wake';

export const WAYSTONE_JOB = 'waystone.regtest';
export const WAYSTONE_INTERVAL_MS = 10_000;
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

/** Whether the node refused to mine; after a malformed result the block may be mined, so the next run looks for it. */
function isRefusal(error: unknown): error is NodeRpcError {
  return error instanceof NodeRpcError && !(error instanceof NodeResultError);
}

/** Sats of an amount in BTC as the node answers it (8 decimals). */
export function satsOf(btc: number): number {
  return Math.round(btc * 100_000_000);
}

/**
 * The job of the Waystone regtest node (docs/sync-service.md, "Waystone regtest node"). Each run checks the node
 * (`nodeMismatch`: else the node is unavailable and nothing else happens), pays the queued faucet requests, mines each
 * queued payment alone into a block to the burn address with `generateblock` (no mempool: the node's consensus judges
 * it), scans the UTXOs of the live addresses with `scantxoutset`, and records the state of the node. While the node cannot be reached, requests and payments stay
 * queued and the next run goes on where this one stopped:
 *
 * - A faucet request records the height of the node before its payout is mined, then the block of the payout as soon
 *   as `generatetoaddress` answered it; a later run reads that block, or, when the run stopped before the block was
 *   written, finds the coinbase that pays the request's address in the blocks after that height (not a block of another
 *   request). It mines only when there is none, so a request is never paid twice. A coinbase that pays nothing fails
 *   the request (`SUBSIDY_EXHAUSTED`).
 * - A payment records the height of the node before its first attempt. A later run, and a refusal of `generateblock`,
 *   first look for its txid in the blocks after that height: a payment found there is confirmed, never rejected. An
 *   error answer of the node after the payment may have been mined leaves it queued.
 *
 * `wake` starts a run on every event: work stored by wallet-api and a new block of the node (docs/sync-service.md,
 * "Events of the Waystone jobs"). A run that worked off a full batch, or whose outputs were read at another block than the
 * tip it ends with, starts the next one itself; one that left work queued after an error answer plans the next.
 */
export function waystoneJob(
  store: WaystoneSyncStore,
  node: WaystoneNodeClient,
  log: SyncLogger,
  wake = new WaystoneWake(),
): SyncJob {
  const unavailable = async (reason: string) => {
    log.warn('waystone regtest node unavailable', { reason });
    await store.writeNodeState('unavailable', null, reason);
  };

  /** The block after `afterHeight` that holds the transaction, or null. */
  const findMined = async (txid: string, afterHeight: number): Promise<{ hash: string; height: number } | null> => {
    const tip = await node.getBlockCount();
    for (let height = afterHeight + 1; height <= tip; height++) {
      const hash = await node.getBlockHash(height);
      const block = await node.getBlock(hash);
      if (block.tx.some((tx) => tx.txid === txid)) {
        return { hash, height: block.height };
      }
    }
    return null;
  };

  /**
   * Works off the queued requests or payments of a run; an error answer of the node leaves the one it came for queued
   * for the next run. A full batch without such an error may have left more behind.
   */
  const workOff = async <T extends { id: string }>(
    run: WaystoneRun,
    kind: string,
    queued: T[],
    work: (item: T) => Promise<void>,
  ) => {
    run.open(
      kind,
      queued.map((item) => item.id),
    );
    let kept = false;
    for (const item of queued) {
      try {
        await work(item);
      } catch (error) {
        if (!(error instanceof NodeRpcError)) {
          throw error;
        }
        kept = true;
        log.warn(`waystone ${kind} stays queued`, { id: item.id, reason: error.message });
      }
    }
    if (kept) {
      run.retry();
    } else if (queued.length === WAYSTONE_BATCH) {
      run.again();
    }
  };

  /**
   * The block after `afterHeight` whose coinbase pays the request's address and that no other request recorded as its
   * payout, or null: a payout mined before its block hash could be written.
   */
  const findPayout = async (request: QueuedFaucetRequest, afterHeight: number): Promise<string | null> => {
    const script = toHex(p2mrScriptOfAddress(request.address) as Uint8Array);
    const taken = await store.faucetBlocks();
    const tip = await node.getBlockCount();
    for (let height = afterHeight + 1; height <= tip; height++) {
      const hash = await node.getBlockHash(height);
      if (taken.has(hash)) {
        continue;
      }
      const block = await node.getBlock(hash);
      if (block.tx[0].vout.some((output) => output.scriptPubKey.hex === script)) {
        return hash;
      }
    }
    return null;
  };

  const payFaucet = async (request: QueuedFaucetRequest, own: string[]) => {
    let hash = request.block_hash;
    if (hash === null && request.attempt_height !== null) {
      hash = await findPayout(request, request.attempt_height);
      if (hash !== null) {
        await store.faucetMined(request.id, hash);
      }
    }
    if (hash === null) {
      if (request.attempt_height === null) {
        await store.faucetAttempt(request.id, await node.getBlockCount());
      }
      try {
        [hash] = await node.generateToAddress(1, request.address);
      } catch (error) {
        if (!isRefusal(error)) {
          throw error;
        }
        // Nothing was mined: the node refused the request.
        await store.faucetFailed(request.id, error.message);
        return;
      }
      own.push(hash);
      await store.faucetMined(request.id, hash);
    }
    const block = await node.getBlock(hash);
    const coinbase = block.tx[0];
    if (coinbase.vout.every((output) => satsOf(output.value) === 0)) {
      await store.faucetFailed(request.id, SUBSIDY_EXHAUSTED);
      return;
    }
    own.push(...(await node.generateToAddress(FAUCET_MATURING_BLOCKS, BURN_ADDRESS)));
    await store.faucetPaid(request.id, coinbase.txid, hash, block.height);
  };

  const relayPayment = async (payment: QueuedPayment, own: string[]) => {
    let attempt = payment.attempt_height;
    if (attempt === null) {
      attempt = await node.getBlockCount();
      await store.paymentAttempt(payment.id, attempt);
    } else {
      const mined = await findMined(payment.txid, attempt);
      if (mined) {
        await store.paymentConfirmed(payment.id, mined.hash, mined.height);
        return;
      }
    }
    let hash: string;
    try {
      ({ hash } = await node.generateBlock(BURN_ADDRESS, [payment.signed_tx]));
    } catch (error) {
      if (!isRefusal(error)) {
        throw error;
      }
      const mined = await findMined(payment.txid, attempt);
      if (mined) {
        await store.paymentConfirmed(payment.id, mined.hash, mined.height);
      } else {
        await store.paymentRejected(payment.id, error.message);
      }
      return;
    }
    own.push(hash);
    const block = await node.getBlock(hash);
    await store.paymentConfirmed(payment.id, hash, block.height);
  };

  /** Stores the outputs of the live addresses; answers the tip they were read at (none without an address). */
  const scan = async (run: WaystoneRun): Promise<NodeTip | undefined> => {
    const scripts = await store.liveScripts();
    run.open('address', scripts);
    const scanned = scripts.length === 0 ? undefined : await node.scanScripts(scripts);
    const unspents = scanned ? scanned.unspents : [];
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
    return scanned;
  };

  /** One run of the job; answers whether it got through. */
  const once = async (run: WaystoneRun): Promise<boolean> => {
    try {
      const info = await node.getBlockchainInfo();
      const mismatch = await nodeMismatch(node, info);
      if (mismatch) {
        await unavailable(mismatch);
        return false;
      }
      const start = tipOf(info);
      run.open('block', [start.hash]);
      await store.writeNodeState('ok', start.height, null);
      /** The blocks this run mined, in their order. */
      const mined: string[] = [];
      await workOff(run, 'faucet request', await store.queuedFaucetRequests(), (request) => payFaucet(request, mined));
      await workOff(run, 'payment', await store.queuedPayments(), (payment) => relayPayment(payment, mined));
      const scanned = await scan(run);
      const end = tipOf(await node.getBlockchainInfo());
      if (scanned && scanned.hash !== end.hash) {
        // The tip changed under the run: the outputs are not the ones of the height it ends with.
        run.found('block', [scanned.hash]);
        run.again();
      }
      // News as well, unless the run mined that tip itself and every block between it and the tip it started with.
      if (mined.at(-1) !== end.hash || end.height !== start.height + mined.length) {
        run.found('block', [end.hash]);
      }
      run.left('block', [end.hash]);
      await store.writeNodeState('ok', end.height, null);
      return true;
    } catch (error) {
      if (error instanceof NodeUnreachableError || error instanceof NodeRpcError) {
        await unavailable(error.message);
        return false;
      }
      throw error;
    }
  };

  return {
    name: WAYSTONE_JOB,
    intervalMs: WAYSTONE_INTERVAL_MS,
    run: () => wake.run(once),
  };
}
