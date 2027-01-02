import type { EvmNetwork } from '../../evm/evm-networks';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import { NODE_BEHIND_PAUSES_MS, pause } from './evm-account-run';
import { MAX_READ_BLOCKS } from './evm-blocks';
import { EvmHeadChain } from './evm-head-chain';
import type { EvmHeadSubscription } from './evm-head-subscription';
import { EvmBlock, EvmBlockUnknown, EvmFeeData, EvmHead, EvmProvider } from './evm-provider';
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
/**
 * How far below a head of Ethereum its chain is proven block by block, 80 minutes: what the contracts hold of an address
 * is kept only on a proven chain. The requests, 20 compute units each, are at most 8,000 after a stop, and none while the
 * service runs. On the other networks the chain is proven for `MAX_READ_BLOCKS`.
 */
const PROVEN_BLOCKS = 400;
/** Size of the unsigned transaction and gas of a plain transfer of the native coin, for its L1 data fee. */
const TRANSFER_BYTES = 120;
const TRANSFER_GAS = 21_000n;

export type EvmHeadDependencies = {
  network: EvmNetwork;
  chainId: bigint;
  provider: EvmProvider;
  store: EvmStore;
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
 * a reorg by comparing the last checkpoint with the chain the head itself names (`EvmHeadChain`), and stores the fees.
 * It asks nothing before the chain id of the provider was confirmed.
 */
export class EvmHeadJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = HEAD_INTERVAL_MS;
  private readonly now: () => number;
  private prunedAt = -Infinity;
  private askAgainMs = ASK_AGAIN_MS;
  /** A run has seen the request that waits now, so only a later one can be a request nobody told of. */
  private isRequestKnown = false;

  constructor(private readonly deps: EvmHeadDependencies) {
    this.name = `evm.${deps.network.id}.head`;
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
      if (this.now() - this.prunedAt >= PRUNE_MS) {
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
  private async takeHead(head: EvmHead, isTold: boolean, checkedAt: string | null): Promise<boolean> {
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
  private async newestBlock(told: EvmHead | null): Promise<EvmHead | null> {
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
  private async askNewest(told: EvmHead | null): Promise<EvmHead | null> {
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
    head: EvmHead,
    last: EvmCheckpoint | null,
    isTold: boolean,
    checkedAt: string | null,
  ): Promise<boolean> {
    const { network, chainId, provider, store, metrics, log } = this.deps;
    let forkHeight: number | null = null;
    let anchor: EvmBlock | null = null;
    if (last === null) {
      // The first head gets a checkpoint of confirmed depth below it, so a reorg right after it has a block to end at.
      anchor = await provider.block(Math.max(0, head.height - network.confirmations));
      if (anchor === null) {
        // Another node that does not have it yet. Without it the head is not stored; the next run asks again.
        throw new Error(`${network.id}: the provider has no block of confirmed depth below the first head`);
      }
    } else {
      const isEthereum = network.id === 'Ethereum';
      const chain = new EvmHeadChain(provider, head, isEthereum ? PROVEN_BLOCKS : MAX_READ_BLOCKS);
      const isProvable = chain.reaches(last.height);
      if (isEthereum && !isProvable) {
        // After a long stop nothing proves that the last checkpoint is of this chain, and one answer for its height does
        // not either. So it counts as gone, and what was read at it is read again.
        forkHeight = await this.lastValidHeight(chain);
        log.warn('evm checkpoint not proven', { network: network.id, from: last.height, fork: forkHeight });
      } else {
        const ask = async () =>
          isProvable ? chain.hashAt(last.height) : ((await provider.block(last.height))?.hash ?? null);
        let known = await ask();
        // A told block has its parents below it: a node without them, or with replaced ones, is only a moment behind.
        for (const ms of isTold && head.height > last.height ? NODE_BEHIND_PAUSES_MS : []) {
          if (known === null) {
            await (this.deps.wait ?? pause)(ms);
            known = await ask();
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
        if (known !== last.hash) {
          forkHeight = await this.lastValidHeight(chain);
          metrics.inc('wallet_sync_evm_reorgs_total', 'Reorgs found on an EVM network.', { network: network.id });
          log.warn('evm reorg', { network: network.id, from: last.height, fork: forkHeight });
        }
      }
    }
    await store.saveHead(network.id, chainId, head, { forkHeight, anchor, checkedAt });
    metrics.set('wallet_sync_evm_head_height', 'Newest stored block.', { network: network.id }, head.height);
    return true;
  }

  private async requireRecentHead(): Promise<void> {
    const { network, store } = this.deps;
    const syncedAt = await store.syncedAt(network.id);
    if (syncedAt === null || this.now() - syncedAt.getTime() > STALE_MS) {
      throw new Error(`${network.id}: the provider is behind the stored head`);
    }
  }

  /**
   * The height of the newest checkpoint that is still on the chain. Below a checkpoint that holds all hold, so a few
   * steps of doubling length and a binary search find it with few requests. When none holds, the job fails and changes
   * nothing: that is another chain, not a reorg.
   *
   * Where the chain of the head proves nothing of a checkpoint, because it is too far below or the nodes of the provider
   * do not agree on the blocks between, the checkpoint holds only when it was of confirmed depth below the last stored
   * block and the provider still answers it: more is read again than needed, but nothing of a replaced block stays. The
   * oldest one was of that depth when it was stored.
   */
  private async lastValidHeight(chain: EvmHeadChain): Promise<number> {
    const { network, provider, store } = this.deps;
    const checkpoints = await store.checkpoints(network.id);
    const confirmed = Math.max(checkpoints[0].height - network.confirmations, checkpoints.at(-1).height);
    const holds = async ({ height, hash }: EvmCheckpoint) => {
      const known = await chain.hashAt(height);
      if (known !== null || height > confirmed) {
        return known === hash;
      }
      return (await provider.block(height))?.hash === hash;
    };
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
    return checkpoints[valid].height;
  }
}
