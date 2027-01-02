import type { Hex } from '../../evm/evm-hex';
import { NODE_BEHIND_PAUSES_MS, pause } from './evm-account-run';
import type { EvmPaymentDependencies } from './evm-estimates.job';
import { EvmFlights } from './evm-flights';
import { EvmBlock, EvmBlockUnknown, EvmBudgetUsedUp, EvmProvider, EvmProviderUnavailable } from './evm-provider';

/** Addresses whose nonce is asked for at the same time. */
export const NONCES_AT_ONCE = 10;
/** The pause after the requests were used up; then the ones that wait longest are asked for. */
export const NONCES_AGAIN_MS = 1_000;

export type EvmNonceReadsDependencies = Pick<EvmPaymentDependencies, 'network' | 'store' | 'log' | 'wake'> & {
  provider: Pick<EvmProvider, 'nonce'>;
  /** The requests were used up. */
  onBudgetStop(): void;
  wait?: (ms: number) => Promise<void>;
};

/**
 * Reads what the chain counts of each address with a payment that is in no block yet, once per head
 * (docs/evm-foundation.md, section 9, "Follower"). Code an address delegated to can use its nonce without a transaction
 * of its own, a transfer or an authorization, and then no other read of the address has news of it. What is stored makes
 * the payment due (`followBlocks`); it ends nothing. Each read is a flight of its own, so a slow answer holds neither the
 * payments nor the other addresses, and the one that landed starts the job again.
 */
export class EvmNonceReads {
  readonly flights: EvmFlights;
  /** The head the reads belong to, and whom it was asked for: a failed read is made again with the next head. */
  private head: Hex | null = null;
  private readonly asked = new Set<Hex>();
  private stoppedUntil = 0;

  constructor(private readonly deps: EvmNonceReadsDependencies) {
    this.flights = new EvmFlights(NONCES_AT_ONCE, () => deps.wake.in(0));
  }

  /** Starts the reads at this head that have room now, of those that were not read for the longest time. */
  async start(head: EvmBlock): Promise<void> {
    const { network, store, wake } = this.deps;
    if (head.hash !== this.head) {
      this.head = head.hash;
      this.asked.clear();
    }
    const { free } = this.flights;
    if (free <= 0) {
      return;
    }
    const pauseMs = this.stoppedUntil - Date.now();
    if (pauseMs > 0) {
      wake.in(pauseMs);
      return;
    }
    const without = [...new Set([...this.asked, ...(this.flights.ids as Hex[])])];
    for (const address of await store.unreadNonces(network.id, head.height, free, without)) {
      this.asked.add(address);
      this.flights.launch(address, () => this.read(head, address));
    }
  }

  private async read(head: EvmBlock, address: Hex): Promise<void> {
    const { network, store, log, onBudgetStop } = this.deps;
    try {
      await store.saveNonce(network.id, head, address, await this.nonceAt(head, address));
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable)) {
        throw error;
      }
      if (!(error instanceof EvmBudgetUsedUp)) {
        // Without the address, which belongs to a customer.
        log.warn('evm nonce of a payment not read', { network: network.id, error });
        return;
      }
      if (this.head === head.hash) {
        this.asked.delete(address);
      }
      if (this.stoppedUntil <= Date.now()) {
        this.stoppedUntil = Date.now() + NONCES_AGAIN_MS;
        onBudgetStop();
      }
    }
  }

  /** A node that does not have the block yet is only a moment behind. */
  private async nonceAt(head: EvmBlock, address: Hex): Promise<number> {
    for (const ms of NODE_BEHIND_PAUSES_MS) {
      try {
        return await this.deps.provider.nonce(address, head.hash);
      } catch (error) {
        if (!(error instanceof EvmBlockUnknown)) {
          throw error;
        }
      }
      await (this.deps.wait ?? pause)(ms);
    }
    return this.deps.provider.nonce(address, head.hash);
  }
}
