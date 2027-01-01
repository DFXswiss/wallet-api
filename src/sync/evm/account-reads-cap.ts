import { SlidingWindow } from './compute-budget';
import { EvmBudgetUsedUp } from './evm-provider';

/** Whom the state per address of `dEUROFrankencoin` is read for. The later ones leave room for the earlier ones. */
export type AccountReadUse = 'reload' | 'open' | 'closed';

const SHARES: Readonly<Record<AccountReadUse, number>> = { reload: 1, open: 0.8, closed: 0.5 };
const MINUTE = 60_000;

/**
 * The reads of the state per address in any minute, for all uses together. Each one is an `eth_call` of 26 compute units
 * for up to 40 addresses, so they take at most 10,400 of the 30,600 units the jobs of the accounts may use in a minute
 * (`ComputeBudget`): 20,200 always stay for `changes` and `addresses`, however many wallets are open. The open wallets
 * alone have 320 reads, 12,800 addresses a minute.
 */
export const ACCOUNT_READS_PER_MINUTE = 400;

/** The cap of these reads, one per process, in memory. Beyond it a read fails at once as one without budget. */
export class AccountReadsCap {
  private readonly window = new SlidingWindow(ACCOUNT_READS_PER_MINUTE, MINUTE);

  constructor(private readonly now: () => number = Date.now) {}

  take(use: AccountReadUse): void {
    const now = this.now();
    if (this.window.waitFor(1, SHARES[use], now) > 0) {
      throw new EvmBudgetUsedUp('Ethereum: the reads of the state per address of the minute are used up');
    }
    this.window.take(1, now);
  }
}
