import type { EvmNetwork } from '../../evm/evm-networks';
import type { EvmBlockRef, EvmPaymentSyncStore } from './evm-payment-store';
import { EvmBlock, EvmProvider, EvmProviderUnavailable } from './evm-provider';

/** Headers one proof asks for; the next one goes on where it ended. More than the blocks between two heads ever are. */
export const ANCESTRY_STEPS = 200;

/**
 * Proves that a block is on the chain of the stored head before a payment is decided by it (docs/evm-foundation.md,
 * section 9, "Broadcaster"). Two answers of the provider that agree with each other prove nothing: both can be of a fork
 * the head is not on. Every checkpoint is on the chain of the head, so the proof is one: the block is a checkpoint, or
 * the parent hashes lead from the next checkpoint above it down to it. What is proven becomes a checkpoint itself, so
 * the store can require one in the transaction that decides, and a reorg takes it away like the others.
 */
export class EvmAncestry {
  constructor(
    private readonly network: EvmNetwork,
    private readonly provider: Pick<EvmProvider, 'header'>,
    private readonly store: Pick<EvmPaymentSyncStore, 'checkpointFrom' | 'saveCheckpoint'>,
  ) {}

  /** Throws `EvmProviderUnavailable` for a block that is not proven, so nothing is decided by it and it is tried again. */
  async prove(head: EvmBlock, block: EvmBlockRef): Promise<void> {
    let proven = await this.store.checkpointFrom(this.network.id, block.height, head.height);
    if (proven === null) {
      throw this.unproven('the head is gone');
    }
    const checkpoint = proven;
    let failure: unknown = null;
    for (let steps = 0; proven.height > block.height && steps < ANCESTRY_STEPS && failure === null; steps += 1) {
      const header = await this.provider.header(proven.height).catch((error) => {
        failure = error;
        return null as null;
      });
      if (header?.hash === proven.hash) {
        proven = { height: proven.height - 1, hash: header.parentHash };
      } else {
        failure ??= this.unproven('the provider has another block');
      }
    }
    // Also after a failure, as when the budget had ended: the next attempt goes on here.
    if (proven !== checkpoint && !(await this.store.saveCheckpoint(this.network.id, head, proven))) {
      throw this.unproven('the head is gone');
    }
    if (failure !== null) {
      throw failure;
    }
    if (proven.height > block.height) {
      throw this.unproven('it is too far below the next checkpoint for one attempt');
    }
    if (proven.hash !== block.hash) {
      throw this.unproven('it is on another chain');
    }
  }

  private unproven(reason: string): EvmProviderUnavailable {
    return new EvmProviderUnavailable(`${this.network.id}: a block is not proven to be below the head: ${reason}`);
  }
}
