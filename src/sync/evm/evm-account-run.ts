import type { EvmNetwork } from '../../evm/evm-networks';
import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import type { EvmAccountStore } from './evm-account-store';
import { EvmBlock, EvmBudgetUsedUp, EvmProvider, EvmProviderUnavailable } from './evm-provider';

export type EvmAccountDependencies = {
  network: EvmNetwork;
  store: EvmAccountStore;
  /** Takes the share of the job's own use of the budget. */
  provider: EvmProvider;
  /** Takes the share of the head, so what was read can still be confirmed when the job's own share is used up. */
  headProvider: EvmProvider;
  /** Whether the chain id is confirmed; until then a job asks nothing. The head job reports why. */
  isConfirmed(): boolean;
  metrics: SyncMetrics;
  log: SyncLogger;
};

/**
 * The block a run read at is not on the chain anymore, or not yet at every node of the provider. Nothing more of the run
 * is stored; the next head starts it again.
 */
export class EvmHeadMoved extends Error {}

/**
 * Runs a job up to the end of its budget or of its block. Both end the run early and are no failure: what is left stays
 * due and comes first in the next run.
 */
export async function untilStopped(deps: EvmAccountDependencies, work: () => Promise<void>): Promise<void> {
  if (!deps.isConfirmed()) {
    return;
  }
  try {
    await work();
  } catch (error) {
    if (error instanceof EvmBudgetUsedUp) {
      deps.metrics.inc('wallet_sync_evm_budget_stops_total', 'Runs that ended early because the budget was used up.', {
        network: deps.network.id,
      });
    } else if (!(error instanceof EvmHeadMoved)) {
      throw error;
    }
  }
}

/** Whether the provider failed at what it was asked, and not for its budget. */
export const isFailure = (error: unknown): error is EvmProviderUnavailable =>
  error instanceof EvmProviderUnavailable && !(error instanceof EvmBudgetUsedUp);

/**
 * Tells one address the provider cannot answer for from a provider that answers nothing at all: throws in the second
 * case, so an outage is a failure of the job and never of an address. A node that does not have the block is no failure
 * of either: a new block is told the moment one node has it, and another one can be a little behind.
 */
export async function requireAnswer(deps: EvmAccountDependencies, head: EvmBlock): Promise<void> {
  if ((await deps.headProvider.block(head.height)) === null) {
    throw new EvmHeadMoved();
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
  answers: () => Promise<void>,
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
    await answers();
    if (rows.length === 1) {
      return alone(rows[0], error);
    }
    const middle = rows.length >> 1;
    await inHalves(rows.slice(0, middle), work, alone, answers);
    await inHalves(rows.slice(middle), work, alone, answers);
  }
}
