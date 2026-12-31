import type { HealthCheck } from '../health-server';
import type { EvmNetworkId } from '../../evm/evm-networks';
import type { EvmProvider } from './evm-provider';

/** The provider answered the chain id of another chain: no setting of this service can be right then. */
export class EvmWrongChain extends Error {
  constructor(network: EvmNetworkId, expected: bigint, answered: bigint) {
    super(`${network}: the provider answers chain id ${answered}, this environment needs ${expected}`);
    this.name = 'EvmWrongChain';
  }
}

/**
 * The start check of one network by the provider (docs/evm-foundation.md, section 5). Nothing else is asked of a
 * network before its chain id was confirmed once. A wrong one is an `EvmWrongChain`, which ends the service; without an
 * answer the next run asks again.
 */
export class EvmChainGuard {
  private confirmed = false;

  constructor(
    private readonly network: EvmNetworkId,
    private readonly expected: bigint,
    private readonly provider: Pick<EvmProvider, 'chainId'>,
  ) {}

  async confirm(): Promise<void> {
    if (this.confirmed) {
      return;
    }
    const answered = await this.provider.chainId();
    if (answered !== this.expected) {
      throw new EvmWrongChain(this.network, this.expected, answered);
    }
    this.confirmed = true;
  }

  /** Whether the chain id was confirmed. Every job but the head waits for it. */
  get isConfirmed(): boolean {
    return this.confirmed;
  }

  check(): HealthCheck {
    const name = `evm.${this.network}`;
    return this.confirmed
      ? { name, status: 'ok' }
      : { name, status: 'unhealthy', reason: 'the chain id of the provider is not confirmed' };
  }
}
