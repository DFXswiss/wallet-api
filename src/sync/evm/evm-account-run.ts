import type { EvmNetwork } from '../../evm/evm-networks';
import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import type { EvmAccountStore } from './evm-account-store';
import type { EvmBlocks } from './evm-blocks';
import { EvmBlock, EvmBlockUnknown, EvmBudgetUsedUp, EvmProvider, EvmProviderUnavailable } from './evm-provider';

export type EvmAccountDependencies = {
  network: EvmNetwork;
  store: EvmAccountStore;
  /** Takes the share of the job's own use of the budget. */
  provider: EvmProvider;
  /** Takes the share of the head, so what was read can still be confirmed when the job's own share is used up. */
  headProvider: EvmProvider;
  /** One for all jobs of the network. */
  blocks: EvmBlocks;
  /** Whether the chain id is confirmed; until then a job asks nothing. The head job reports why. */
  isConfirmed(): boolean;
  metrics: SyncMetrics;
  log: SyncLogger;
  wait?: (ms: number) => Promise<void>;
};

/**
 * The pauses before asking again for a block the subscription told of and the asked node does not have yet: the provider
 * has many nodes, and one of them is a moment behind. Together less than a second.
 */
export const NODE_BEHIND_PAUSES_MS = [100, 250, 500] as const;

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The block a run read at is not on the chain anymore. Nothing more of the run is stored; the head that replaced it
 * starts it again.
 */
export class EvmHeadMoved extends Error {}

/** The asked node does not have the block a run reads at, or not yet. Nothing more of the run is stored. */
export class EvmHeadMissing extends Error {}

/**
 * Runs a job up to the end of its budget or of its block. Both end the run early and are no failure: what is left stays
 * due and comes first in the next run. While a node does not have the block yet, the run begins again after a moment.
 */
export async function untilStopped(deps: EvmAccountDependencies, work: () => Promise<void>): Promise<void> {
  if (!deps.isConfirmed()) {
    return;
  }
  const network = deps.network.id;
  for (const ms of [...NODE_BEHIND_PAUSES_MS, null]) {
    try {
      return await work();
    } catch (error) {
      if (error instanceof EvmBudgetUsedUp) {
        deps.metrics.inc(
          'wallet_sync_evm_budget_stops_total',
          'Runs that ended early because the budget was used up.',
          { network },
        );
        return;
      }
      if (error instanceof EvmHeadMoved) {
        return;
      }
      if (!(error instanceof EvmHeadMissing)) {
        throw error;
      }
      // After the last attempt the next head starts the job again.
      deps.log.warn('evm block not at the node yet', { network, retryMs: ms });
      if (ms !== null) {
        await (deps.wait ?? pause)(ms);
      }
    }
  }
}

/** Whether the provider failed at what it was asked, and not for its budget. */
export const isFailure = (error: unknown): error is EvmProviderUnavailable =>
  error instanceof EvmProviderUnavailable && !(error instanceof EvmBudgetUsedUp);

/** For what a run can do without: null when the provider failed at it. A block that is gone is no such failure. */
export async function answerOrNull<T>(asked: Promise<T | null>): Promise<T | null> {
  try {
    return await asked;
  } catch (error) {
    if (!isFailure(error) || error instanceof EvmBlockUnknown) {
      throw error;
    }
    return null;
  }
}

/**
 * Tells one address the provider cannot answer for from a provider that answers nothing at all: throws in the second
 * case, so an outage is a failure of the job and never of an address. A node that does not have the block is no failure
 * of either: a new block is told the moment one node has it, and another one can be a little behind. Another block at the
 * height of the head is a reorg. While the nodes do not agree on it yet, `error` alone says that one of them does not
 * have the block: then the run begins again after a moment.
 */
export async function requireAnswer(
  deps: EvmAccountDependencies,
  head: EvmBlock,
  error?: EvmProviderUnavailable,
): Promise<void> {
  const block = await deps.headProvider.block(head.height);
  if (block !== null && block.hash !== head.hash) {
    throw new EvmHeadMoved();
  }
  if (block === null || error instanceof EvmBlockUnknown) {
    throw new EvmHeadMissing();
  }
}

/**
 * Runs `work` for all rows together. When the provider cannot answer, it goes on with halves, so one address with too
 * much for an answer never holds up the others; for that one `alone` is called. `requireAnswer` comes first: in an
 * outage nothing is split.
 */
export async function inHalves<T>(
  rows: readonly T[],
  work: (rows: readonly T[]) => Promise<void>,
  alone: (row: T, error: EvmProviderUnavailable) => Promise<void>,
  answers: (error: EvmProviderUnavailable) => Promise<void>,
): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  try {
    await work(rows);
  } catch (error) {
    if (!isFailure(error)) {
      throw error;
    }
    await answers(error);
    if (rows.length === 1) {
      return alone(rows[0], error);
    }
    const middle = rows.length >> 1;
    await inHalves(rows.slice(0, middle), work, alone, answers);
    await inHalves(rows.slice(middle), work, alone, answers);
  }
}
