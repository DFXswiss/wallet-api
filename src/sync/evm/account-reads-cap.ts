import { SlidingWindow } from './compute-budget';
import { EvmBudgetUsedUp } from './evm-provider';

/**
 * Whom the state per address of `dEUROFrankencoin` is read for: open wallets the events of a block name (`changed`), an
 * account that asked for it (`reload`), the round of all open wallets (`open`) and the wallets that are not open.
 */
export type AccountReadUse = 'changed' | 'reload' | 'open' | 'closed';

const MINUTE = 60_000;

/** The compute units of one read of up to 40 addresses, an `eth_call`. */
const READ_UNITS = 26;
/**
 * The requests to the provider for the state per address in any minute, for all uses together: each `eth_call` of 26
 * compute units for up to 40 addresses, and each question of 20 units whether a block is still on the chain
 * (`requireAnswer`). One that costs more counts as often as it fits into its cost, so the events of a block, 60 units,
 * count as three. So they take at most 10,400 of the 30,600 units the jobs of the accounts may use in a minute
 * (`ComputeBudget`), however many wallets are open. What `changes` and `addresses` have left of these also depends on the
 * payments, whose requests take from the same minute.
 */
export const ACCOUNT_READS_PER_MINUTE = 400;
/** Of them only for the wallets that are not open, so these never wait for all others: 1,600 addresses a minute. */
export const CLOSED_READS_RESERVED = 40;
/**
 * How much may be taken, by these uses together and by the closed wallets beyond their reserve, until a use gets no more.
 * So the last 45 are for what changed alone, whatever the round and the reloads took: 15 for the events of five heads, and
 * 30 reads. A run fills each of its reads but the last, so 1,000 addresses, spread over five heads in any way, need at
 * most 29 of them. The 40 before are for the reloads and for what changed.
 */
const READS_UP_TO = { changed: ACCOUNT_READS_PER_MINUTE - CLOSED_READS_RESERVED, reload: 315, open: 275 } as const;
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

  take(use: AccountReadUse, units: number = READ_UNITS): void {
    const now = this.now();
    const count = Math.ceil(units / READ_UNITS);
    if (!this.fits(use, count, this.closed.usedAt(now), this.others.usedAt(now))) {
      throw new EvmBudgetUsedUp('Ethereum: the reads of the state per address of the minute are used up');
    }
    (use === 'closed' ? this.closed : this.others).take(count, now);
  }

  private fits(use: AccountReadUse, count: number, closed: number, others: number): boolean {
    if (use === 'closed') {
      return closed + count <= CLOSED_READS_RESERVED || closed + others + count <= CLOSED_READS;
    }
    const taken = others + Math.max(0, closed - CLOSED_READS_RESERVED);
    return taken + count <= READS_UP_TO[use];
  }
}
