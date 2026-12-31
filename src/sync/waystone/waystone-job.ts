import { BURN_ADDRESS, p2mrScriptOfAddress } from '../../waystone/live/live-keys';
import { WAYSTONE_GENESIS_HASH, WAYSTONE_RULES_VERSION, waystoneSubsidySats } from '../../waystone/drafts';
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

/** A refusal that a later block can lift, whatever the transaction is: a coinbase output that is not mature, a new tip. */
const REFUSED_FOR_NOW = /premature-spend-of-coinbase|inconclusive/;
/** The refusal of an input the chain of the node does not have: spent, or not there yet (again). */
const INPUT_MISSING = /inputs-missingorspent/;

/** Whether the raw transaction spends an output of the transaction `txid`: an input names it with its bytes reversed. */
const spends = (rawTx: string, txid: string): boolean =>
  rawTx.toLowerCase().includes(Buffer.from(txid, 'hex').reverse().toString('hex'));

const holds = (block: NodeBlock, txid: string): boolean => block.tx.some((tx) => tx.txid === txid);

const sum = (outputs: NodeBlock['tx'][number]['vout']): number =>
  outputs.reduce((total, output) => total + output.valueSats, 0);

/**
 * Whether the block is a payout to the P2MR address. Its coinbase then pays the address the whole reward, and the reward
 * is the subsidy the standard gives a block of that height (with other transactions in the block also their fees). A
 * coinbase that names the address and pays it anything else is no payout and no other block either: the answer
 * contradicts itself, so nothing may be claimed, closed or mined by it.
 */
function isPayout(block: NodeBlock, address: string): boolean {
  const script = toHex(p2mrScriptOfAddress(address) as Uint8Array);
  const coinbase = block.tx[0].vout;
  const own = coinbase.filter((output) => output.script === script);
  if (own.length === 0) {
    return false;
  }
  const reward = sum(coinbase);
  const subsidy = waystoneSubsidySats(block.height);
  if (sum(own) !== reward || (block.tx.length === 1 ? reward !== subsidy : reward < subsidy)) {
    throw new NodeResultError(`the coinbase of the block ${block.hash} does not pay the request its whole reward`);
  }
  return true;
}

/**
 * The job of the Waystone regtest node (docs/sync-service.md, "Waystone regtest node"). Each run checks the node
 * (`nodeMismatch`: else the node is unavailable and nothing else happens), pays the queued faucet requests, mines each
 * queued payment alone into a block to the burn address with `generateblock` (no mempool: the node's consensus judges
 * it), scans the UTXOs of the live addresses with `scantxoutset`, and records the state of the node. While the node
 * cannot be reached, requests and payments stay queued and the next run goes on where this one stopped:
 *
 * - A faucet request records the tip of the node (height and hash) before its payout is mined, then the block of the
 *   payout. A later run, and a refusal of the node, first look for the payout in the blocks the best chain has beyond
 *   that tip (`blocksSince`: from the last block both chains share, wherever the chain ends now): the recorded block,
 *   else a coinbase that pays the request (`isPayout`) in a block no other request recorded. The job mines only when
 *   there is none, so a request is never paid twice. A subsidy that has halved to nothing fails the request
 *   (`SUBSIDY_EXHAUSTED`).
 * - A payment records the tip of the node before its first attempt. A later run, and a refusal of `generateblock`, first
 *   look for its txid in the blocks beyond that tip in the same way: a payment found there is confirmed, never rejected.
 *   An error answer of the node after the payment may have been mined leaves it queued, and so does a refusal that says
 *   something about the chain and not about the payment (`waitsForChain`), such as a coinbase input that a shorter chain
 *   made immature.
 *
 * An answer of the node is a claim, so every write comes after its proof (`prove`): the header of the block has the
 * height the node named, and the best chain has the block at that height. An attempt is proved before it is recorded, a
 * payout by its coinbase before its block is claimed, a block that left before its payments are queued again. A
 * contradiction is an error answer of the node, and nothing of that answer is stored (`BlockFacts`).
 *
 * What closes a row is a block, and a block proves one thing. A faucet request is proved by the coinbase of the one block
 * it claimed (`faucetMined`: no two requests have the same block), a payment by its txid. The job asks for that block on
 * the best chain right before it closes the row, for a payout after it is mature; else the row stays queued. A request
 * whose block leaves the chain before that gets another payout. A payment is confirmed by one block, so each run first
 * queues the ones again whose block left the chain since (`followReorg`). A paid request is final: its payout was
 * mature.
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

  /** The queued payments the node refused for now; a block may lift that, and each block starts a run. */
  const waiting = new Set<string>();

  /** The tip at which every confirmed payment was last found on the best chain: with it every block below is on it. */
  let checked: NodeTip | undefined;
  /** The height above which a payment may have been confirmed since. */
  let checkedAbove = 0;

  /**
   * Queues the payments again whose block left the best chain since the last run, up to `KEEP_BLOCKS` below the tip; the
   * run then looks for them on the chain as it is now and mines what it does not find. A block has left when the chain
   * ends below it, or has another block at its height, whose header must say the same.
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
    checked = tip;
    checkedAbove = tip.height;
  };

  /**
   * Works off the queued requests or payments of a run; an error answer of the node leaves the one it came for queued
   * for the next run. A full batch without such an error may have left more behind, unless all of it only waits.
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
    const more = queued.length === WAYSTONE_BATCH && queued.some((item) => !waiting.has(item.id));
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
    } else if (more) {
      run.again();
    }
  };

  /**
   * The payout of the request in the best chain, recorded as its block, or null: a block after `anchor` that is a payout
   * to its address (`isPayout`) and that no other request recorded. The block the request recorded itself comes first,
   * then the lowest one: a higher one may be the payout of a later request for the same address, which looks only after
   * its own attempt.
   */
  const findPayout = async (request: QueuedFaucetRequest, anchor: NodeTip | undefined): Promise<NodeBlock | null> => {
    const taken = await store.faucetBlocks();
    let lowest: NodeBlock | null = null;
    for await (const block of blocksSince(node, anchor)) {
      facts.block(block);
      if (!isPayout(block, request.address)) {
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
      await claim(request, lowest);
    }
    return lowest;
  };

  /** Records the block as the payout of this request alone; the caller has proved by its coinbase that it is one. */
  const claim = async (request: QueuedFaucetRequest, block: NodeBlock) => {
    await prove(block);
    if (!(await store.faucetMined(request.id, block.hash))) {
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
    // Only a block that came after the attempt is its payout, never an older one that pays the same address.
    const block = await findSince(anchor, (mined) => mined.hash === hash);
    if (block === null || !isPayout(block, request.address)) {
      throw new NodeResultError('the block the node named for the payout does not pay the request');
    }
    await claim(request, block);
    return block;
  };

  /** How many blocks the chain still needs above the payout before it is mature; none when it is 0 or less. */
  const missingAbove = async (payout: NodeBlock): Promise<number> => {
    const tip = await provenTip();
    return payout.height + FAUCET_MATURING_BLOCKS - tip.height;
  };

  const payFaucet = async (request: QueuedFaucetRequest, own: string[]) => {
    let anchor = anchorOf(request);
    let block: NodeBlock | null = null;
    if (request.attempt_height === null) {
      anchor = await provenTip();
      await store.faucetAttempt(request.id, anchor);
    } else {
      block = await findPayout(request, anchor);
    }
    block ??= await minePayout(request, anchor, own);
    if (block === null) {
      return;
    }
    const coinbase = block.tx[0];
    // The whole reward is the request's (`isPayout`), so nothing in it is a subsidy that has halved to nothing.
    if (sum(coinbase.vout) === 0) {
      await prove(block);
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
    await prove(block);
    await store.faucetPaid(request.id, coinbase.txid, block.hash, block.height);
  };

  /**
   * Whether the refusal of a payment no block holds says something about the chain and not about the payment, so that a
   * later block may lift it. An input that is not mature is always one. A missing input is spent for good only on a chain
   * that has everything the payment was made on: one at least as long as at its first attempt (a node that starts again,
   * or lost its chain, has a shorter one), which is still the chain of this run, so that every confirmed payment is on it,
   * and without a queued payment whose change it spends.
   */
  const waitsForChain = async (payment: QueuedPayment, anchor: NodeTip | undefined, reason: string) => {
    if (REFUSED_FOR_NOW.test(reason)) {
      return true;
    }
    if (!INPUT_MISSING.test(reason)) {
      return false;
    }
    const tip = await provenTip();
    return (
      tip.height < Math.max(anchor?.height ?? 0, checked?.height ?? 0) ||
      (checked !== undefined && !(await onBestChain(checked))) ||
      (await store.queuedPaymentTxids()).some((txid) => spends(payment.signed_tx, txid))
    );
  };

  /** Leaves a refused payment queued until a block may have lifted the refusal; it is logged once. */
  const wait = (payment: QueuedPayment, reason: string) => {
    if (!waiting.has(payment.id)) {
      waiting.add(payment.id);
      log.warn('waystone payment waits for the chain', { id: payment.id, reason });
    }
  };

  /** The block the payment is in, found or mined; null when the node refused it and no block holds it. */
  const blockOf = async (payment: QueuedPayment, own: string[]): Promise<NodeBlock | null> => {
    let anchor = anchorOf(payment);
    if (payment.attempt_height === null) {
      anchor = await provenTip();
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
        if (await waitsForChain(payment, anchor, error.message)) {
          wait(payment, error.message);
        } else {
          await store.paymentRejected(payment.id, error.message);
          waiting.delete(payment.id);
        }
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
      await prove(block);
      checkedAbove = Math.min(checkedAbove, block.height - 1);
      await store.paymentConfirmed(payment.id, block.hash, block.height);
      waiting.delete(payment.id);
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

  /** The tip the last finished run ended with. */
  let ended: NodeTip | undefined;

  /** Tells the event path how the blocks above `known` hang together, down to the chain of `known`. */
  const link = async (run: WaystoneRun, known: NodeTip) => {
    for await (const block of blocksSince(node, known)) {
      facts.block(block);
      run.link([block]);
    }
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
      if (ended && ended.hash !== start.hash) {
        await link(run, ended);
      }
      run.open('block', [start.hash]);
      await store.writeNodeState('ok', start.height, null);
      await followReorg(run, start);
      /** The blocks this run mined, in their order. */
      const mined: string[] = [];
      await workOff(run, 'faucet request', await store.queuedFaucetRequests(), (request) => payFaucet(request, mined));
      await workOff(run, 'payment', await store.queuedPayments([...waiting]), (payment) =>
        relayPayment(payment, mined),
      );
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
        if (end.hash !== start.hash) {
          await link(run, start);
        }
        run.late([end.hash]);
      }
      run.left('block', [end.hash]);
      await store.writeNodeState('ok', end.height, null);
      ended = end;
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
