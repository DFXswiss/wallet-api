import { ACCOUNT_READS_PER_MINUTE, AccountReadsCap } from '../../../src/sync/evm/account-reads-cap';
import { ComputeBudget, UNITS_PER_MINUTE } from '../../../src/sync/evm/compute-budget';
import { ADDRESSES_PER_READ } from '../../../src/sync/evm/deuro-frankencoin-accounts.job';
import { EvmBudgetUsedUp } from '../../../src/sync/evm/evm-provider';

const READ = { units: 26, throughput: 26 };

describe('the cap of the reads of the state per address', () => {
  /** How many reads of a use fit now. */
  const taken = (cap: AccountReadsCap, use: 'reload' | 'open' | 'closed') => {
    for (let count = 0; ; count += 1) {
      try {
        cap.take(use);
      } catch (error) {
        expect(error).toBeInstanceOf(EvmBudgetUsedUp);
        return count;
      }
    }
  };

  it('leaves room for the open wallets beside the closed ones, and for reloads beside both', () => {
    let now = 0;
    const cap = new AccountReadsCap(() => now);
    expect([taken(cap, 'closed'), taken(cap, 'open'), taken(cap, 'reload')]).toEqual([200, 120, 80]);
    // The window slides: a minute later all of it is free again.
    now += 59_999;
    expect(taken(cap, 'reload')).toBe(0);
    now += 1;
    expect(taken(cap, 'reload')).toBe(ACCOUNT_READS_PER_MINUTE);
    expect(() => cap.take('reload')).toThrow('of the minute are used up');
  });

  it('leaves the jobs of the balances more than half of the budget of a minute, with 4,000 open wallets', async () => {
    let now = 0;
    const clock = () => now;
    const sleep = async (ms: number) => void (now += ms);
    const budget = new ComputeBudget(clock, sleep);
    const cap = new AccountReadsCap(clock);
    const perHead = 4_000 / ADDRESSES_PER_READ;
    let reads = 0;
    // Five heads within a minute, each of which wants every open wallet read again.
    for (let head = 0; head < 5; head += 1) {
      now = Math.max(now, head * 11_000);
      for (let read = 0; read < perHead; read += 1) {
        try {
          cap.take('open');
        } catch {
          break;
        }
        await budget.take('Ethereum', READ, 'accounts');
        reads += 1;
      }
    }
    expect(now).toBeLessThan(60_000);
    // 12,800 addresses: each of the 4,000 wallets three times within the minute.
    expect(reads).toBe(320);
    for (; reads < ACCOUNT_READS_PER_MINUTE; reads += 1) {
      cap.take('reload');
      await budget.take('Ethereum', READ, 'accounts');
    }
    // What the jobs of the balances still get within the same minute.
    let left = 0;
    for (;;) {
      try {
        await budget.take('Ethereum', { units: 20, throughput: 0 }, 'accounts');
      } catch {
        break;
      }
      left += 20;
    }
    expect(now).toBeLessThan(60_000);
    expect(left).toBe(UNITS_PER_MINUTE * 0.85 - ACCOUNT_READS_PER_MINUTE * READ.units);
    expect(left).toBe(20_200);
  });
});
