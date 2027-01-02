import type { Hex } from '../../evm/evm-hex';
import type { EvmNetwork } from '../../evm/evm-networks';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import { NODE_BEHIND_PAUSES_MS, pause } from './evm-account-run';
import { EvmAncestry, EvmParents, EvmUnproven } from './evm-ancestry';
import type { EvmHeadSubscription } from './evm-head-subscription';
import { EvmHops, EvmUnfinished } from './evm-hops';
import { EvmBlock, EvmBlockUnknown, EvmFeeData, EvmProvider, EvmProviderUnavailable } from './evm-provider';
import type { EvmCheckpoint, EvmStore } from './evm-store';

/**
 * Each new block and each reload of a user start a run (`EvmHeadSubscription`); the interval is only the safety net for
 * a lost event.
 */
export const HEAD_INTERVAL_MS = 15_000;
/** The first pause before a run starts again for a reload the last one did not answer; it doubles up to the interval. */
export const ASK_AGAIN_MS = 1_000;
/** The pruning reads every checkpoint of the network, and a block can start two runs a second. */
const PRUNE_MS = 15_000;
/** A head that was not confirmed for this long is stale (`prepare` refuses then), so the job says so. */
const STALE_MS = 60_000;
/** Size of the unsigned transaction and gas of a plain transfer of the native coin, for its L1 data fee. */
const TRANSFER_BYTES = 120;
const TRANSFER_GAS = 21_000n;
/**
 * The blocks below a head whose parents one run asks for. The subscription names the parent of every block it tells of,
 * so most of the time none is missing; after a gap each costs a request.
 */
export const LINK_BLOCKS = 50;
/**
 * The same before a head of Ethereum is stored, 80 minutes: what the contracts of `dEUROFrankencoin` hold of an address is
 * kept only on a proven chain. The requests, 20 compute units each, are at most 8,000 after a stop, and none while the
 * service runs.
 */
const PROVEN_BLOCKS = 400;
/** How far below the head the checkpoints are compared by every parent in between; further below by the hops. */
export const MAX_LINKED_BLOCKS = 1_000;
/** The hops (`EvmHops`) one run asks for, of 250 blocks each: as many requests in a row as for the parents above. */
export const LINK_HOPS = 5;

/** A checkpoint on the chain of a head, and whether the parent hashes say so or only the block of its height. */
type EvmLinked = { height: number; isLinked: boolean };

export type EvmHeadDependencies = {
  network: EvmNetwork;
  chainId: bigint;
  provider: EvmProvider;
  store: EvmStore;
  /** The same for every job of the network (`EvmParents`). */
  parents?: EvmParents;
  /** The same for every job of the network that goes far below the head; its requests have a share and a cap of their own. */
  hops?: EvmHops;
  /** Throws until the chain id of the provider is confirmed (`EvmChainGuard`). */
  confirmChain(): Promise<void>;
  /**
   * The subscription to the new blocks: a run takes the block it was told of, reports one it was not, and has itself
   * woken again for a request of a user it did not answer, whatever the reason. It also says whether a request was
   * notified, and is told of one that was not.
   */
  heads?: Pick<EvmHeadSubscription, 'take' | 'found' | 'askAgain' | 'takeAsked' | 'foundRequest'>;
  /** A head of this height is stored; it can be the stored one again, or a lower one after a reorg. */
  onHead?(height: number): void;
  metrics: SyncMetrics;
  log: SyncLogger;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
};

/**
 * The head of one network (docs/evm-foundation.md, sections 7 and 8): stores the newest block with a checkpoint, finds
 * a reorg by comparing the checkpoints with the parents of that block, and stores the fees. It asks nothing before the
 * chain id of the provider was confirmed.
 */
export class EvmHeadJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = HEAD_INTERVAL_MS;
  private readonly now: () => number;
  private prunedAt = -Infinity;
  private askAgainMs = ASK_AGAIN_MS;
  /** A run has seen the request that waits now, so only a later one can be a request nobody told of. */
  private isRequestKnown = false;
  /**
   * The checkpoints from this height up were not all compared with the chain by the hashes yet; null when they were,
   * undefined before the first head of this service. Each head stores it, so a start goes on with what was left.
   */
  private unlinkedTo: number | null | undefined = undefined;
  /** Where the hops to the checkpoints far below begin. A later head leads to it by the parents. */
  private linkTop: EvmBlock | null = null;
  /** The head that was stored last ended a reorg. */
  private hasForked = false;
  private readonly ancestry: EvmAncestry;
  private readonly hops: EvmHops;
  /**
   * Nothing of a checkpoint is kept here by its height alone: a closed wallet of `dEUROFrankencoin` is not read again by
   * itself, so what a replaced block said of it would stay until the hashes were compared.
   */
  private readonly isStrict: boolean;
  /** How far below a head the parents are followed before it is stored. */
  private readonly linkedBlocks: number;

  constructor(private readonly deps: EvmHeadDependencies) {
    this.name = `evm.${deps.network.id}.head`;
    this.ancestry = new EvmAncestry(deps.network, deps.provider, deps.parents);
    this.hops = deps.hops ?? new EvmHops(deps.network, deps.provider);
    this.isStrict = deps.network.id === 'Ethereum';
    this.linkedBlocks = this.isStrict ? PROVEN_BLOCKS : LINK_BLOCKS;
    this.now = deps.now ?? Date.now;
  }

  async run(): Promise<{ lagSeconds?: number }> {
    const { network, confirmChain, heads, store } = this.deps;
    // A request of a user is open until a head answers it. While that is not known it counts as open.
    let isOpen = true;
    try {
      // Before the look at the requests, so a notification that comes during it is not taken for an old one.
      const isNotified = heads?.takeAsked() ?? true;
      // A told block can be from before the request of a user, so for one the provider itself is asked. The time is
      // taken before that: the head answers every request noted until then.
      const { now, isWaiting } = await store.waitingRequests(network.id);
      isOpen = isWaiting;
      // A request nobody told of, found by a run a block or the interval started: its notification was lost, unless it
      // is still on the way. Once per request: the runs that ask again for it know it already.
      if (heads && isWaiting && !isNotified && !this.isRequestKnown) {
        heads.foundRequest();
      }
      this.isRequestKnown = isWaiting;
      await confirmChain();
      const told = heads?.take() ?? null;
      if (told !== null) {
        // First of all: the request below can take long or fail, and nobody tells of this block again.
        await this.takeHead(told, true, null);
      }
      const newest = told === null || isWaiting ? await this.newestBlock(told) : null;
      if (newest !== null && (await this.takeHead(newest, newest.hash === told?.hash, now))) {
        isOpen = false;
      }
      const head = newest ?? told;
      if (head === null) {
        throw new Error(`${network.id}: the provider has no newest block`);
      }
      const read = await this.feesOf(head);
      // Another newest checkpoint means that this head came from a node that is behind: its fees are as old as its
      // block.
      const stored = await store.newestCheckpoint(network.id);
      if (read !== null && (stored === null || stored.hash === head.hash)) {
        await store.saveFees(network.id, read.fees, read.l1Fee);
      }
      // Not in the run that found a reorg, and neither the head nor the fees wait for it.
      if (stored?.hash === head.hash && !this.hasForked) {
        await this.linkRest(head);
      }
      // Only once the hashes lead to every checkpoint: until then nobody knows which of them a reorg ends at, and the one
      // that is pruned could be the only one left on the chain.
      if (this.unlinkedTo === null && this.now() - this.prunedAt >= PRUNE_MS) {
        await store.pruneCheckpoints(network.id, network.confirmations);
        this.prunedAt = this.now();
      }
      return { lagSeconds: Math.max(0, Math.round((this.now() - head.time.getTime()) / 1000)) };
    } finally {
      // However the run ends, with a result or a failure: a request that no head of this run answered is asked for
      // again from here, after a growing pause, and waits neither for the next block nor for the interval.
      if (isOpen) {
        heads?.askAgain(this.askAgainMs);
        this.askAgainMs = Math.min(this.askAgainMs * 2, HEAD_INTERVAL_MS);
      } else {
        this.askAgainMs = ASK_AGAIN_MS;
        // Answered: the next request is another one.
        this.isRequestKnown = false;
      }
    }
  }

  /** Stores a head and tells of it; false when it was not stored. `checkedAt`: see `EvmStore.saveHead`. */
  private async takeHead(head: EvmBlock, isTold: boolean, checkedAt: string | null): Promise<boolean> {
    const { network, heads, store, onHead } = this.deps;
    const last = await store.newestCheckpoint(network.id);
    const isStored = await this.saveHead(head, last, isTold, checkedAt);
    if (isStored) {
      // Also another block of the same height, after a reorg.
      if (!isTold && head.hash !== last?.hash) {
        heads?.found(head);
      }
      onHead?.(head.height);
    }
    return isStored;
  }

  /**
   * The newest block of the provider, null when its answer says nothing beyond the told block. A failure ends the run
   * only when there is no told block to go on with.
   */
  private async newestBlock(told: EvmBlock | null): Promise<EvmBlock | null> {
    const { network, metrics, log } = this.deps;
    try {
      return await this.askNewest(told);
    } catch (error) {
      if (told === null) {
        throw error;
      }
      const help = 'Requests for the newest block that failed while a reload waited and a told block was stored.';
      metrics.inc('wallet_sync_evm_reload_head_failures_total', help, { network: network.id });
      log.warn('evm newest block not answered', { network: network.id, height: told.height, error });
      return null;
    }
  }

  /**
   * A node that is behind the told block says nothing new. Another block of the same height can be the one the told
   * block replaced, so it is asked for again after a moment; while the two still differ the told block stays.
   */
  private async askNewest(told: EvmBlock | null): Promise<EvmBlock | null> {
    const { network, provider, log } = this.deps;
    for (const ms of [...NODE_BEHIND_PAUSES_MS, null]) {
      const newest = await provider.block('latest');
      if (told === null || newest === null || newest.height > told.height || newest.hash === told.hash) {
        return newest;
      }
      if (newest.height < told.height) {
        return null;
      }
      if (ms !== null) {
        await (this.deps.wait ?? pause)(ms);
      }
    }
    log.warn('evm newest block differs from the told one', { network: network.id, height: told.height });
    return null;
  }

  /**
   * The fees at this head or a newer block, and the L1 data fee at the head itself. Each request can reach another node of
   * the provider, and one that does not have the head yet would name older fees: it is asked again after a moment. Null
   * when that does not help; the fees and their time stay as they are, and the next head asks for its own.
   */
  private async feesOf(head: EvmBlock): Promise<{ fees: EvmFeeData; l1Fee: bigint } | null> {
    const { network, provider, log } = this.deps;
    for (const ms of [...NODE_BEHIND_PAUSES_MS, null]) {
      try {
        const fees = await provider.fees();
        if (fees.height === null || fees.height >= head.height) {
          return { fees, l1Fee: await provider.l1DataFee(TRANSFER_BYTES, TRANSFER_GAS, head.hash) };
        }
      } catch (error) {
        if (!(error instanceof EvmBlockUnknown)) {
          throw error;
        }
      }
      if (ms !== null) {
        await (this.deps.wait ?? pause)(ms);
      }
    }
    log.warn('evm fees not stored', { network: network.id, height: head.height });
    return null;
  }

  /** Whether the head was stored; false for a node that is behind. */
  private async saveHead(
    head: EvmBlock,
    last: EvmCheckpoint | null,
    isTold: boolean,
    checkedAt: string | null,
  ): Promise<boolean> {
    const { network, chainId, provider, store, metrics, log } = this.deps;
    this.hasForked = false;
    let forkHeight: number | null = null;
    let anchor: EvmBlock | null = null;
    let isProven = true;
    if (last === null) {
      // The first head gets a checkpoint of confirmed depth below it, so a reorg right after it has a block to end at.
      anchor = await provider.block(Math.max(0, head.height - network.confirmations));
      if (anchor === null) {
        // Another node that does not have it yet. Without it the head is not stored; the next run asks again.
        throw new Error(`${network.id}: the provider has no block of confirmed depth below the first head`);
      }
      this.unlinkedTo = anchor.height;
    } else {
      if (this.unlinkedTo === undefined) {
        const left = await store.unlinkedHeight(network.id);
        this.unlinkedTo = Math.min(await this.confirmedBelow(last), left ?? Infinity);
      }
      let known = await this.compare(head, last);
      // The told block has the stored one below it: a node without that is only a moment behind.
      for (const ms of isTold && head.height > last.height ? NODE_BEHIND_PAUSES_MS : []) {
        if (known === null) {
          await (this.deps.wait ?? pause)(ms);
          known = await this.compare(head, last);
        }
      }
      if (known === null) {
        // Another node of the provider that is behind. Nothing it says is newer than what is stored. A told block below
        // the stored one is only late and no loss; above it, news were dropped.
        if (isTold && head.height > last.height) {
          log.warn('evm told head not stored', { network: network.id, height: head.height, stored: last.height });
        }
        await this.requireRecentHead();
        return false;
      }
      if (!known.isLinked) {
        // Still to be compared by the parents, whether it holds or is gone.
        this.unlinkedTo = Math.min(this.unlinkedTo ?? known.height, known.height);
      }
      if (known.height < last.height) {
        forkHeight = known.height;
        isProven = known.isLinked;
        if (this.isStrict && head.height - last.height > this.linkedBlocks) {
          log.warn('evm checkpoint not proven', { network: network.id, from: last.height, fork: forkHeight });
        } else {
          this.noteReorg(last.height, forkHeight);
        }
      }
    }
    const unlinkedTo = this.unlinkedTo;
    await store.saveHead(network.id, chainId, head, { forkHeight, anchor, checkedAt, unlinkedTo, isProven });
    metrics.set('wallet_sync_evm_head_height', 'Newest stored block.', { network: network.id }, head.height);
    this.hasForked = forkHeight !== null;
    return true;
  }

  private noteReorg(from: number, fork: number): void {
    const { network, metrics, log } = this.deps;
    metrics.inc('wallet_sync_evm_reorgs_total', 'Reorgs found on an EVM network.', { network: network.id });
    log.warn('evm reorg', { network: network.id, from, fork });
  }

  private async blockAt(head: EvmBlock, height: number): Promise<EvmBlock | null> {
    return height > head.height ? null : this.deps.provider.block(height);
  }

  /** The height of the newest checkpoint of confirmed depth below this one, or of the lowest there is. */
  private async confirmedBelow(last: EvmCheckpoint): Promise<number> {
    const { network, store } = this.deps;
    const checkpoints = await store.checkpoints(network.id);
    const found = checkpoints.find(({ height }) => height <= last.height - network.confirmations) ?? checkpoints.at(-1);
    return found?.height ?? last.height;
  }

  /**
   * The newest checkpoint the chain of this head has, which is the last one unless a reorg came. The parent hashes decide
   * (`EvmAncestry`), whatever a node that is behind says of the height; `isLinked` is false where they are too many for
   * one run, and then the height decides until `linkRest` has compared them. On Ethereum it does not (`isStrict`): there
   * the last checkpoint counts as gone then. Null when the asked node does not have the last checkpoint's height, or its
   * answers do not lead there: it is behind, and its head is not stored.
   */
  private async compare(head: EvmBlock, last: EvmCheckpoint): Promise<EvmLinked | null> {
    const isNear = head.height - last.height <= this.linkedBlocks;
    if (this.isStrict && !isNear) {
      return this.lastValid(head);
    }
    const known = head.height === last.height ? head : await this.blockAt(head, last.height);
    if (known === null) {
      return null;
    }
    try {
      const hash = isNear ? await this.ancestry.hashAt(head, last.height, PROVEN_BLOCKS) : known.hash;
      return hash === last.hash ? { height: last.height, isLinked: isNear } : await this.lastValid(head);
    } catch (error) {
      if (error instanceof EvmUnproven) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Compares the checkpoints nobody has compared by the hashes yet with the chain of the stored head, a part of the way in
   * each run: those of before the start of this service, those below a gap, however long it was, and below a deep reorg.
   * They are compared from the lowest one up, so each that holds is done for good. One that is not on the chain is removed
   * like in a reorg, with everything above it, so nothing that was read there stays. None is taken for valid by its height:
   * a node that is behind would keep a block a reorg took, and with it a payment in that block.
   */
  private async linkRest(head: EvmBlock): Promise<void> {
    const { network, chainId, store, log, onHead } = this.deps;
    if (this.unlinkedTo === null) {
      return;
    }
    const hops = { left: LINK_HOPS };
    try {
      if ((await this.hashBelow(head, this.unlinkedTo, hops)) === null) {
        return;
      }
      const checkpoints = (await store.checkpoints(network.id)).filter(({ height }) => height <= head.height);
      const from = this.unlinkedTo;
      let at = checkpoints.filter(({ height }) => height >= from).length - 1;
      let isBelowProven = false;
      for (; at >= 0; at -= 1) {
        const { height, hash } = checkpoints[at];
        const found = await this.hashBelow(head, height, hops);
        if (found === null) {
          return;
        }
        if (found !== hash) {
          break;
        }
        isBelowProven = true;
        this.unlinkedTo = checkpoints[at - 1]?.height ?? null;
      }
      if (at < 0) {
        this.unlinkedTo = null;
        return;
      }
      const below = checkpoints[at + 1];
      if (below === undefined) {
        throw new Error(`${network.id}: no stored block is on the chain of the provider`);
      }
      // Below the lowest that was compared more can be gone. The heights say how many, and the next run compares that one.
      const valid = isBelowProven ? { height: below.height, isLinked: true } : await this.lastValid(head);
      const forkHeight = Math.min(below.height, valid.height);
      // A proven one above the lowest that was compared proves nothing of that one.
      const isProven = valid.isLinked && valid.height === forkHeight;
      this.noteReorg(checkpoints[at].height, forkHeight);
      const unlinkedTo = Math.min(this.unlinkedTo, forkHeight);
      const change = { forkHeight, anchor: null, checkedAt: null, unlinkedTo, isProven };
      await store.saveHead(network.id, chainId, head, change);
      this.unlinkedTo = unlinkedTo;
      onHead?.(head.height);
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable)) {
        throw error;
      }
      // A long way goes on with the next run.
      if (!(error instanceof EvmUnfinished)) {
        log.warn('evm checkpoints not compared', { network: network.id, error });
      }
    }
  }

  /**
   * The hash of the block of this height on the chain of the head; null when more parents are missing than one run asks
   * for. Far below the head the hops lead there, all from one block, so a new head costs none of them again.
   */
  private async hashBelow(head: EvmBlock, height: number, hops: { left: number }): Promise<Hex | null> {
    if (head.height - height <= MAX_LINKED_BLOCKS) {
      return this.ancestry.hashAt(head, height, LINK_BLOCKS);
    }
    // What the heads since the gap have shown is known without a request.
    const known = await this.ancestry.hashAt(head, height, 0);
    if (known !== null) {
      return known;
    }
    const top = this.linkTop;
    const isBelowHead =
      top !== null &&
      top.height >= Math.max(height, head.height - MAX_LINKED_BLOCKS) &&
      top.height <= head.height &&
      (await this.ancestry.hashAt(head, top.height, LINK_BLOCKS)) === top.hash;
    if (!isBelowHead) {
      this.linkTop = head;
    }
    return this.hops.hashAt(this.linkTop, height, hops);
  }

  private async requireRecentHead(): Promise<void> {
    const { network, store } = this.deps;
    const syncedAt = await store.syncedAt(network.id);
    if (syncedAt === null || this.now() - syncedAt.getTime() > STALE_MS) {
      throw new Error(`${network.id}: the provider is behind the stored head`);
    }
  }

  /**
   * The newest checkpoint that is still on the chain. A few steps of doubling length and a binary search over the heights
   * find it with few requests. Each of them can reach another node, so near the head the parent hashes confirm it, or
   * lead to the next one below. When none holds, the job fails and changes nothing: that is another chain, not a reorg.
   *
   * On Ethereum (`isStrict`) one the hashes do not reach, because it is too far below or the nodes do not agree on the
   * blocks between, holds only when it was of confirmed depth below the last stored block and the answer for its height
   * agrees: more is read again than needed. The oldest one was of that depth when it was stored. That answer is no proof,
   * because the node can still be on a replaced chain. So `isLinked` is false, no state of `dEUROFrankencoin` stays known
   * (`recordReorg`), and `linkRest` compares the checkpoint by the hashes later.
   */
  private async lastValid(head: EvmBlock): Promise<EvmLinked> {
    const { network, store } = this.deps;
    const checkpoints = await store.checkpoints(network.id);
    const holds = async ({ height, hash }: EvmCheckpoint) => (await this.blockAt(head, height))?.hash === hash;
    // `broken` is a checkpoint known to be gone (at first the newest one), `valid` one known to hold.
    let broken = 0;
    let valid = 0;
    for (let step = 1; valid === 0; step *= 2) {
      const next = Math.min(broken + step, checkpoints.length - 1);
      if (next === broken) {
        throw new Error(`${network.id}: no stored block is on the chain of the provider`);
      }
      if (await holds(checkpoints[next])) {
        valid = next;
      } else {
        broken = next;
      }
    }
    while (valid - broken > 1) {
      const middle = (valid + broken) >> 1;
      if (await holds(checkpoints[middle])) {
        valid = middle;
      } else {
        broken = middle;
      }
    }
    const trusted = Math.max(checkpoints[0].height - network.confirmations, checkpoints.at(-1).height);
    let isLinked = true;
    for (const checkpoint of checkpoints.slice(valid)) {
      const { height, hash } = checkpoint;
      const found = isLinked && head.height - height <= this.linkedBlocks ? await this.linkedHash(head, height) : null;
      isLinked = found !== null;
      if (found === hash) {
        return { height, isLinked };
      }
      if (!isLinked && (!this.isStrict || (height <= trusted && (await holds(checkpoint))))) {
        return { height, isLinked };
      }
    }
    throw new Error(`${network.id}: no stored block is on the chain of the provider`);
  }

  /** The hash of the block of this height by the parents; null on Ethereum when the nodes do not lead there. */
  private async linkedHash(head: EvmBlock, height: number): Promise<Hex | null> {
    try {
      return await this.ancestry.hashAt(head, height, PROVEN_BLOCKS);
    } catch (error) {
      if (this.isStrict && error instanceof EvmUnproven) {
        return null;
      }
      throw error;
    }
  }
}
