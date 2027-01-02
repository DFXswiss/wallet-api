import type { Hex } from '../../evm/evm-hex';
import type { EvmNetworkId } from '../../evm/evm-networks';
import type { BalanceReloadSource } from '../balances/balance-reloads';
import type { EvmAccountStore } from './evm-account-store';

/**
 * An address whose reload is still open this long after it was made due is made due once more. Its own retries come first
 * (`EvmAccountStore.fail`, `incomplete_reads`); this covers one that has none, as when its wallet is closed.
 */
export const RELOAD_AGAIN_MS = 5 * 60_000;

/**
 * The reloads of the balances on one EVM network (docs/sync-service.md, "Reload of the balances"). The address of an
 * account that asked becomes due, so the address job reads it at the newest block, or at the next one when it was read
 * at that already: at the same block the chain has nothing else to say. The reload is answered by a read that began
 * after that and is stored with every balance; one whose token did not answer stays open.
 */
export class EvmAddressReloads {
  /** The reloads whose address was made due, and when. */
  private readonly asked = new Map<string, { address: Hex; at: number }>();

  constructor(
    private readonly network: EvmNetworkId,
    private readonly store: Pick<EvmAccountStore, 'addressesOf' | 'makeDue'>,
    private readonly source: BalanceReloadSource | undefined,
    private readonly now: () => number,
  ) {}

  /** Takes the open reloads up and makes their addresses due, which it answers. Without an address one is answered. */
  async take(): Promise<Hex[]> {
    const pending = this.source?.pending() ?? [];
    const isPending = new Set(pending.map(({ key }) => key));
    [...this.asked.keys()].filter((key) => !isPending.has(key)).forEach((key) => this.asked.delete(key));
    const now = this.now();
    const wanted = pending.filter(({ key }) => !(now - this.asked.get(key)?.at < RELOAD_AGAIN_MS));
    if (wanted.length === 0) {
      return [];
    }
    const addresses = await this.store.addressesOf(wanted.map(({ accountId }) => accountId));
    wanted.filter(({ accountId }) => !addresses.has(accountId)).forEach(({ key }) => this.source.answered(key));
    const found = wanted.filter(({ accountId }) => addresses.has(accountId));
    const due = [...new Set(found.map(({ accountId }) => addresses.get(accountId)))];
    if (due.length > 0) {
      await this.store.makeDue(this.network, due);
    }
    found.forEach(({ key, accountId }) => this.asked.set(key, { address: addresses.get(accountId), at: now }));
    return due;
  }

  /** A read of addresses begins; call the answer with those whose every balance is stored. */
  begin(): (stored: ReadonlySet<Hex>) => void {
    const keys = [...this.asked];
    return (stored) =>
      keys.filter(([, { address }]) => stored.has(address)).forEach(([key]) => this.source.answered(key));
  }
}
