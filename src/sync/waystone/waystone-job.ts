import { BURN_ADDRESS, p2mrScriptOfAddress } from '../../waystone/live/live-keys';
import { WAYSTONE_GENESIS_HASH, WAYSTONE_RULES_VERSION } from '../../waystone/drafts';
import { toHex } from '../../waystone/p2mr';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import { BlockFacts, KEEP_BLOCKS, anchorOf, blocksSince } from './waystone-chain';
import {
  NodeBlock,
  NodeInfo,
  NodeResultError,
  NodeRpcError,
  NodeTip,
  NodeUnreachableError,
  WaystoneNodeClient,
  tipOf,
} from './waystone-node-client';
import { IsolatedWork, QueuedFaucetRequest, QueuedPayment, WAYSTONE_BATCH, WaystoneSyncStore } from './waystone-store';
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

/**
 * The JSON-RPC codes with which `generatetoaddress` and `generateblock` refuse what they were given: an invalid address,
 * a transaction that cannot be decoded, one the consensus of the node refuses (`TestBlockValidity`), one it rejects. Any
 * other code (starting up, an internal error, no block made) says nothing about the request or the payment.
 */
const REFUSALS: readonly (number | undefined)[] = [-5, -22, -25, -26];

/** Whether the node refused to mine; after any other error the block may be mined, so the next run looks for it. */
function isRefusal(error: unknown): error is NodeRpcError {
  return error instanceof NodeRpcError && REFUSALS.includes(error.code);
}

const holds = (block: NodeBlock, txid: string): boolean => block.tx.some((tx) => tx.txid === txid);

/** Whether the coinbase of the block pays the P2MR address. */
function paysTo(block: NodeBlock, address: string): boolean {
  const script = toHex(p2mrScriptOfAddress(address) as Uint8Array);
  return block.tx[0].vout.some((output) => output.script === script);
}

/**
 * The job of the Waystone regtest node (docs/sync-service.md, "Waystone regtest node"). Each run checks the node
 * (`nodeMismatch`: else the node is unavailable and nothing else happens), pays the queued faucet requests, mines each
 * queued payment alone into a block to the burn address with `generateblock` (no mempool: the node's consensus judges
 * it), scans the UTXOs of the live addresses with `scantxoutset`, and records the state of the node. While the node
 * cannot be reached, requests and payments stay queued and the next run goes on where this one stopped:
 *
 * - A faucet request records the tip of the node (height and hash) before its payout is mined, then the block of the
 *   payout as soon as `generatetoaddress` answered it. A later run, and a refusal of the node, first look for the payout
 *   in the blocks the best chain has beyond that tip (`blocksSince`: from the last block both chains share, wherever the
 *   chain ends now): the recorded block, else a coinbase that pays the request's address in a block no other request
 *   recorded. The job mines only when there is none, so a request is never paid twice. A coinbase that pays nothing
 *   fails the request (`SUBSIDY_EXHAUSTED`).
 * - A payment records the tip of the node before its first attempt. A later run, and a refusal of `generateblock`, first
 *   look for its txid in the blocks beyond that tip in the same way: a payment found there is confirmed, never rejected.
 *   An error answer of the node after the payment may have been mined leaves it queued.
 *
 * What closes a row is a block, and a block proves one thing. A faucet request is proved by the coinbase of the one block
 * it claimed (`faucetMined`: no two requests have the same block), a payment by its txid. The job asks for that block on
 * the best chain right before it closes the row, for a payout after it is mature; else the row stays queued. A request
 * whose block leaves the chain before that gets another payout. A payment is confirmed by one block, so each run first
 * queues the ones again whose block left the chain since (`followReorg`). A paid request is final: its payout was
 * mature.
 *
 * Every height it uses is the one the header of that block has (`BlockFacts`); a contradiction is an error answer of the
 * node, and nothing of that answer is stored.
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
  const facts = new BlockFacts(node);
  const unavailable = async (reason: string) => {
    log.warn('waystone regtest node unavailable', { reason });
    await store.writeNodeState('unavailable', null, reason);
  };

  /** The highest block of the best chain that came after `anchor` and is the one looked for, or null. */
  const findSince = async (
    anchor: NodeTip | undefined,
    wanted: (block: NodeBlock) => boolean,
  ): Promise<NodeBlock | null> => {
    for await (const block of blocksSince(node, anchor)) {
      facts.block(block);
      if (wanted(block)) {
        return block;
      }
    }
    return null;
  };

  /** The block of the best chain that came after `anchor` and holds the transaction, or null. */
  const findMined = (txid: string, anchor: NodeTip | undefined) => findSince(anchor, (block) => holds(block, txid));

  /** Whether the best chain has the block at this moment (an error answer when the chain ends below it). */
  const onBestChain = async ({ hash, height }: NodeTip) => (await node.getBlockHash(height)) === hash;

  /** Asked right before a row is closed: the block that proves it is on the best chain, else the row stays queued. */
  const mustProve = async (block: NodeBlock) => {
    if (!(await onBestChain(block))) {
      throw new NodeResultError('the block left the best chain before it could close anything');
    }
  };

  /** The tip at which every confirmed payment was last found on the best chain: with it every block below is on it. */
  let checked: NodeTip | undefined;
  /** The height above which a payment may have been confirmed since. */
  let checkedAbove = 0;

  /**
   * Queues the payments again whose block left the best chain since the last run, up to `KEEP_BLOCKS` below the tip; the
   * run then looks for them on the chain as it is now and mines what it does not find.
   */
  const followReorg = async (run: WaystoneRun, tip: NodeTip) => {
    let above = tip.height - KEEP_BLOCKS;
    if (checked && checked.height <= tip.height && (await onBestChain(checked))) {
      above = checkedAbove;
    } else {
      facts.reorg();
    }
    const lost: string[] = [];
    for (const block of await store.confirmedBlocks(above)) {
      if (block.height > tip.height || !(await onBestChain(block))) {
        lost.push(block.hash);
      }
    }
    if (lost.length > 0) {
      const payments = await store.paymentsQueuedAgain(lost);
      run.opened('payment', payments);
      log.warn('waystone reorg: payments queued again', { payments });
    }
    checked = tip;
    checkedAbove = tip.height;
  };

  /**
   * Works off the queued requests or payments of a run; an error answer of the node leaves the one it came for queued
   * for the next run. A full batch without such an error may have left more behind.
   */
  const workOff = async <T extends { id: string }>(
    run: WaystoneRun,
    kind: IsolatedWork,
    queued: T[],
    work: (item: T) => Promise<void>,
  ) => {
    // Read after the batch, so everything the run may work off is named.
    const open = await store.queuedIds(kind);
    run.open(kind, [...queued.map((item) => item.id), ...open]);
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
   * The payout of the request in the best chain, recorded as its block, or null: a block after `anchor` whose coinbase
   * pays its address and that no other request recorded. The block the request recorded itself comes first, then the
   * lowest one: a higher one may be the payout of a later request for the same address, which looks only after its own
   * attempt.
   */
  const findPayout = async (request: QueuedFaucetRequest, anchor: NodeTip | undefined): Promise<NodeBlock | null> => {
    const taken = await store.faucetBlocks();
    let lowest: NodeBlock | null = null;
    for await (const block of blocksSince(node, anchor)) {
      facts.block(block);
      if (!paysTo(block, request.address)) {
        continue;
      }
      if (block.hash === request.block_hash) {
        return block;
      }
      if (!taken.has(block.hash)) {
        lowest = block;
      }
    }
    if (lowest) {
      await claim(request, lowest.hash);
    }
    return lowest;
  };

  /** Records the block as the payout of this request alone. */
  const claim = async (request: QueuedFaucetRequest, hash: string) => {
    if (!(await store.faucetMined(request.id, hash))) {
      throw new NodeResultError('the block the node named for the payout is the one of another request');
    }
  };

  /** Mines the payout of the request; null when the node refused and no block pays it: then the request has failed. */
  const minePayout = async (
    request: QueuedFaucetRequest,
    anchor: NodeTip | undefined,
    own: string[],
  ): Promise<NodeBlock | null> => {
    let hash: string;
    try {
      [hash] = await node.generateToAddress(1, request.address);
    } catch (error) {
      if (!isRefusal(error)) {
        throw error;
      }
      const found = await findPayout(request, anchor);
      if (found === null) {
        await store.faucetFailed(request.id, error.message);
      }
      return found;
    }
    own.push(hash);
    await claim(request, hash);
    // Only a block that came after the attempt is its payout, never an older one that pays the same address.
    const block = await findSince(anchor, (mined) => mined.hash === hash);
    if (block === null || !paysTo(block, request.address)) {
      throw new NodeResultError('the block the node named for the payout does not pay the request');
    }
    return block;
  };

  /** How many blocks the chain still needs above the payout before it is mature; none when it is 0 or less. */
  const missingAbove = async (payout: NodeBlock): Promise<number> => {
    const tip = tipOf(await node.getBlockchainInfo());
    await facts.tip(tip);
    return payout.height + FAUCET_MATURING_BLOCKS - tip.height;
  };

  const payFaucet = async (request: QueuedFaucetRequest, own: string[]) => {
    let anchor = anchorOf(request);
    let block: NodeBlock | null = null;
    if (request.attempt_height === null) {
      anchor = tipOf(await node.getBlockchainInfo());
      await store.faucetAttempt(request.id, anchor);
    } else {
      block = await findPayout(request, anchor);
    }
    block ??= await minePayout(request, anchor, own);
    if (block === null) {
      return;
    }
    const coinbase = block.tx[0];
    if (coinbase.vout.every((output) => output.valueSats === 0)) {
      await mustProve(block);
      await store.faucetFailed(request.id, SUBSIDY_EXHAUSTED);
      return;
    }
    let missing = await missingAbove(block);
    if (missing > 0) {
      own.push(...(await node.generateToAddress(missing, BURN_ADDRESS)));
      missing = await missingAbove(block);
    }
    if (missing > 0) {
      throw new NodeResultError('the payout is not mature yet');
    }
    await mustProve(block);
    await store.faucetPaid(request.id, coinbase.txid, block.hash, block.height);
  };

  /** The block the payment is in, found or mined; null when the node refused it and no block holds it. */
  const blockOf = async (payment: QueuedPayment, own: string[]): Promise<NodeBlock | null> => {
    let anchor = anchorOf(payment);
    if (payment.attempt_height === null) {
      anchor = tipOf(await node.getBlockchainInfo());
      await store.paymentAttempt(payment.id, anchor);
    } else {
      const mined = await findMined(payment.txid, anchor);
      if (mined) {
        return mined;
      }
    }
    let hash: string;
    try {
      ({ hash } = await node.generateBlock(BURN_ADDRESS, [payment.signed_tx]));
    } catch (error) {
      if (!isRefusal(error)) {
        throw error;
      }
      const mined = await findMined(payment.txid, anchor);
      if (mined === null) {
        await store.paymentRejected(payment.id, error.message);
      }
      return mined;
    }
    own.push(hash);
    const block = await node.getBlock(hash);
    facts.block(block);
    if (!holds(block, payment.txid)) {
      throw new NodeResultError('the block the node named for the payment does not hold it');
    }
    return block;
  };

  const relayPayment = async (payment: QueuedPayment, own: string[]) => {
    const block = await blockOf(payment, own);
    if (block) {
      await mustProve(block);
      checkedAbove = Math.min(checkedAbove, block.height - 1);
      await store.paymentConfirmed(payment.id, block.hash, block.height);
    }
  };

  /** Stores the outputs of the live addresses; answers the tip they were read at (none without an address). */
  const scan = async (run: WaystoneRun): Promise<NodeTip | undefined> => {
    const scripts = await store.liveScripts();
    run.open('address', scripts);
    const scanned = scripts.length === 0 ? undefined : await node.scanScripts(scripts);
    const unspents = scanned ? scanned.unspents : [];
    if (scanned) {
      await facts.tip(scanned);
      await facts.coins(unspents);
    }
    await store.replaceUtxos(
      unspents.map((unspent) => ({
        txid: unspent.txid,
        vout: unspent.vout,
        scriptPubKey: unspent.scriptPubKey,
        amountSats: unspent.amountSats,
        height: unspent.height,
        coinbase: unspent.coinbase,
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
      await facts.tip(start);
      run.open('block', [start.hash]);
      await store.writeNodeState('ok', start.height, null);
      await followReorg(run, start);
      /** The blocks this run mined, in their order. */
      const mined: string[] = [];
      await workOff(run, 'faucet request', await store.queuedFaucetRequests(), (request) => payFaucet(request, mined));
      await workOff(run, 'payment', await store.queuedPayments(), (payment) => relayPayment(payment, mined));
      const scanned = await scan(run);
      const end = tipOf(await node.getBlockchainInfo());
      await facts.tip(end);
      if (scanned && scanned.hash !== end.hash) {
        // The tip changed under the run: the outputs are not the ones of the height it ends with.
        run.late([scanned.hash]);
        run.again();
      }
      // News as well, unless the run mined that tip itself and every block between it and the tip it started with.
      if (mined.at(-1) !== end.hash || end.height !== start.height + mined.length) {
        run.late([end.hash]);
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
