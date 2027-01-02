import { SlidingWindow } from './compute-budget';
import { EvmBudgetUsedUp } from './evm-provider';

/** Whom the state per address of `dEUROFrankencoin` is read for. */
export type AccountReadUse = 'reload' | 'open' | 'closed';

const MINUTE = 60_000;

/**
 * The requests to the provider for the state per address in any minute, for all uses together: each `eth_call` of 26
 * compute units for up to 40 addresses, and each question of 20 units whether a block is still on the chain
 * (`requireAnswer`). So they take at most 10,400 of the 30,600 units the jobs of the accounts may use in a minute
 * (`ComputeBudget`): 20,200 always stay for `changes` and `addresses`, however many wallets are open.
 */
export const ACCOUNT_READS_PER_MINUTE = 400;
/** Of them only for the wallets that are not open, so these never wait for all others: 1,600 addresses a minute. */
export const CLOSED_READS_RESERVED = 40;
/** What the open wallets may take together with the closed ones beyond their reserve. The rest is for reloads alone. */
const OPEN_READS = 320;
/** Beyond their reserve the closed wallets read only while less than this is taken in all. */
const CLOSED_READS = 200;

/**
 * The cap of these requests, one per process, in memory. Each one is taken at the moment it is sent (`charge` of
 * `EvmRpcOptions`), so the provider never gets more of them in any minute. Beyond the cap a request fails at once as one
 * without budget.
 */
export class AccountReadsCap {
  private readonly closed = new SlidingWindow(ACCOUNT_READS_PER_MINUTE, MINUTE);
  private readonly others = new SlidingWindow(ACCOUNT_READS_PER_MINUTE, MINUTE);

  constructor(private readonly now: () => number = Date.now) {}

  take(use: AccountReadUse): void {
    const now = this.now();
    if (!this.fits(use, this.closed.usedAt(now), this.others.usedAt(now))) {
      throw new EvmBudgetUsedUp('Ethereum: the reads of the state per address of the minute are used up');
    }
    (use === 'closed' ? this.closed : this.others).take(1, now);
  }

  private fits(use: AccountReadUse, closed: number, others: number): boolean {
    if (use === 'closed') {
      return closed < CLOSED_READS_RESERVED || closed + others < CLOSED_READS;
    }
    const taken = others + Math.max(0, closed - CLOSED_READS_RESERVED);
    return taken < (use === 'open' ? OPEN_READS : ACCOUNT_READS_PER_MINUTE - CLOSED_READS_RESERVED);
  }
}
