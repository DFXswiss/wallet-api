import { BURN_ADDRESS, p2mrScriptOfAddress } from '../../waystone/live/live-keys';
import { WAYSTONE_GENESIS_HASH, WAYSTONE_RULES_VERSION } from '../../waystone/drafts';
import { toHex } from '../../waystone/p2mr';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import { NodeInfo, NodeRpcError, NodeUnreachableError, WaystoneNodeClient } from './waystone-node-client';
import { QueuedFaucetRequest, QueuedPayment, WaystoneSyncStore } from './waystone-store';

export const WAYSTONE_JOB = 'waystone.regtest';
export const WAYSTONE_INTERVAL_MS = 10_000;
/** Blocks mined to the burn address after a faucet payment, so its coinbase output can be spent. */
export const FAUCET_MATURING_BLOCKS = 100;
/** The reason of a faucet request whose coinbase pays nothing: regtest halves the subsidy every 150 blocks. */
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
 */
export function waystoneJob(store: WaystoneSyncStore, node: WaystoneNodeClient, log: SyncLogger): SyncJob {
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

  /** Runs the work of one request or payment; an error answer of the node leaves it queued for the next run. */
  const keepQueuedOnNodeError = async (kind: string, id: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      if (!(error instanceof NodeRpcError)) {
        throw error;
      }
      log.warn(`waystone ${kind} stays queued`, { id, reason: error.message });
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

  const payFaucet = async (request: QueuedFaucetRequest) => {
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
        if (!(error instanceof NodeRpcError)) {
          throw error;
        }
        // Nothing was mined: the node refused the request.
        await store.faucetFailed(request.id, error.message);
        return;
      }
      await store.faucetMined(request.id, hash);
    }
    const block = await node.getBlock(hash);
    const coinbase = block.tx[0];
    if (coinbase.vout.every((output) => satsOf(output.value) === 0)) {
      await store.faucetFailed(request.id, SUBSIDY_EXHAUSTED);
      return;
    }
    await node.generateToAddress(FAUCET_MATURING_BLOCKS, BURN_ADDRESS);
    await store.faucetPaid(request.id, coinbase.txid, hash, block.height);
  };

  const relayPayment = async (payment: QueuedPayment) => {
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
      if (!(error instanceof NodeRpcError)) {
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
    const block = await node.getBlock(hash);
    await store.paymentConfirmed(payment.id, hash, block.height);
  };

  const scan = async () => {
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

  return {
    name: WAYSTONE_JOB,
    intervalMs: WAYSTONE_INTERVAL_MS,
    run: async () => {
      try {
        const info = await node.getBlockchainInfo();
        const mismatch = await nodeMismatch(node, info);
        if (mismatch) {
          await unavailable(mismatch);
          return;
        }
        await store.writeNodeState('ok', info.blocks, null);
        for (const request of await store.queuedFaucetRequests()) {
          await keepQueuedOnNodeError('faucet request', request.id, () => payFaucet(request));
        }
        for (const payment of await store.queuedPayments()) {
          await keepQueuedOnNodeError('payment', payment.id, () => relayPayment(payment));
        }
        await scan();
        await store.writeNodeState('ok', await node.getBlockCount(), null);
      } catch (error) {
        if (error instanceof NodeUnreachableError || error instanceof NodeRpcError) {
          await unavailable(error.message);
          return;
        }
        throw error;
      }
    },
  };
}
