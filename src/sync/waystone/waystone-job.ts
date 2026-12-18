import { BURN_ADDRESS } from '../../waystone/live/live-keys';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import { NodeRpcError, NodeUnreachableError, WaystoneNodeClient } from './waystone-node-client';
import { WaystoneSyncStore } from './waystone-store';

export const WAYSTONE_JOB = 'waystone.regtest';
export const WAYSTONE_INTERVAL_MS = 10_000;
/** Blocks mined to the burn address after a faucet payment, so its coinbase output can be spent. */
export const FAUCET_MATURING_BLOCKS = 100;

/** The node fits only when it is a regtest node and the patched Waystone node of the experiment says so. */
export function nodeMismatch(info: { chain: string; waystone_experimental?: unknown }): string | null {
  if (info.chain !== 'regtest') {
    return `node chain is ${info.chain}, not regtest`;
  }
  return info.waystone_experimental === true ? null : 'node is not the patched Waystone regtest node';
}

/** Sats of an amount in BTC as the node answers it (8 decimals). */
export function satsOf(btc: number): number {
  return Math.round(btc * 100_000_000);
}

/**
 * The job of the Waystone regtest node (docs/sync-service.md, "Waystone regtest node"). Each run checks the node
 * (`getblockchaininfo`: chain `regtest` and `waystone_experimental` true, else the node is unavailable and nothing else
 * happens), pays the queued faucet requests (one block to the address, then 100 blocks to the burn address so the
 * coinbase output matures), mines each queued payment alone into a block to the burn address with `generateblock`
 * (no mempool: the node's consensus judges it, an error rejects it with the node's reason), scans the UTXOs of the live
 * addresses with `scantxoutset`, and records the state of the node. While the node cannot be reached, requests and
 * payments stay queued and the next run tries again.
 */
export function waystoneJob(store: WaystoneSyncStore, node: WaystoneNodeClient, log: SyncLogger): SyncJob {
  const unavailable = async (reason: string) => {
    log.warn('waystone regtest node unavailable', { reason });
    await store.writeNodeState('unavailable', null, reason);
  };

  const payFaucets = async () => {
    for (const request of await store.queuedFaucetRequests()) {
      try {
        const [hash] = await node.generateToAddress(1, request.address);
        const block = await node.getBlock(hash);
        await store.faucetPaid(request.id, block.tx[0].txid, hash, block.height);
        await node.generateToAddress(FAUCET_MATURING_BLOCKS, BURN_ADDRESS);
      } catch (error) {
        if (!(error instanceof NodeRpcError)) {
          throw error;
        }
        await store.faucetFailed(request.id, error.message);
      }
    }
  };

  const relayPayments = async () => {
    for (const payment of await store.queuedPayments()) {
      try {
        const { hash } = await node.generateBlock(BURN_ADDRESS, [payment.signed_tx]);
        const block = await node.getBlock(hash);
        await store.paymentConfirmed(payment.id, hash, block.height);
      } catch (error) {
        if (!(error instanceof NodeRpcError)) {
          throw error;
        }
        await store.paymentRejected(payment.id, error.message);
      }
    }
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
        const mismatch = nodeMismatch(info);
        if (mismatch) {
          await unavailable(mismatch);
          return;
        }
        await store.writeNodeState('ok', info.blocks, null);
        await payFaucets();
        await relayPayments();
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
