import { ACCOUNT_READS_PER_MINUTE, AccountReadUse, AccountReadsCap } from '../../../src/sync/evm/account-reads-cap';
import { ComputeBudget, UNITS_PER_MINUTE } from '../../../src/sync/evm/compute-budget';
import { ADDRESSES_PER_READ } from '../../../src/sync/evm/deuro-frankencoin-accounts.job';
import { EvmBudgetUsedUp } from '../../../src/sync/evm/evm-provider';

const READ = { units: 26, throughput: 26 };

describe('the cap of the reads of the state per address', () => {
  /** How many reads of a use fit now. */
  const taken = (cap: AccountReadsCap, use: AccountReadUse) => {
    for (let count = 0; ; count += 1) {
      try {
        cap.take(use);
      } catch (error) {
        expect(error).toBeInstanceOf(EvmBudgetUsedUp);
        return count;
      }
    }
  };

  it('is 400 in any minute for all uses together, and free again a minute later', () => {
    let now = 0;
    const cap = new AccountReadsCap(() => now);
    const all = (['closed', 'open', 'reload', 'changed'] as const).map((use) => taken(cap, use));
    expect(all).toEqual([200, 120, 40, 40]);
    now += 59_999;
    expect(taken(cap, 'changed')).toBe(0);
    now += 1;
    expect([taken(cap, 'reload'), taken(cap, 'closed')]).toEqual([320, 40]);
    expect(() => cap.take('reload')).toThrow('of the minute are used up');
  });

  it.each<[string, AccountReadUse[], number[]]>([
    ['the open wallets', ['open', 'closed'], [280, 40]],
    ['the reloads', ['reload', 'closed'], [320, 40]],
    ['what changed', ['changed', 'closed'], [360, 40]],
    ['all of them', ['open', 'reload', 'changed', 'closed'], [280, 40, 40, 40]],
  ])('keeps the reserve of the closed wallets from %s, and never goes beyond 400', (_case, uses, counts) => {
    const cap = new AccountReadsCap(() => 0);
    expect(uses.map((use) => taken(cap, use))).toEqual(counts);
  });

  it('gives the closed wallets what the others do not use, up to a half', () => {
    const cap = new AccountReadsCap(() => 0);
    for (let read = 0; read < 100; read += 1) {
      cap.take('open');
    }
    expect([taken(cap, 'closed'), taken(cap, 'open'), taken(cap, 'reload')]).toEqual([100, 120, 40]);
  });

  it('counts a request that costs more as often as a read fits into it, and only where there is room for all of it', () => {
    const cap = new AccountReadsCap(() => 0);
    expect([taken(cap, 'open'), taken(cap, 'reload')]).toEqual([280, 40]);
    // The events of five blocks and 25 reads, 1,000 addresses, fit whatever the others took.
    for (let block = 0; block < 5; block += 1) {
      cap.take('changed', 60);
    }
    for (let read = 0; read < 24; read += 1) {
      cap.take('changed');
    }
    expect(() => cap.take('changed', 60)).toThrow('of the minute are used up');
    expect(taken(cap, 'changed')).toBe(1);
  });

  it('leaves the jobs of the balances more than half of the budget of a minute, with 4,000 open wallets', async () => {
    let now = 0;
    const clock = () => now;
    const sleep = async (ms: number) => void (now += ms);
    const budget = new ComputeBudget(clock, sleep);
    const cap = new AccountReadsCap(clock);
    const perHead = 4_000 / ADDRESSES_PER_READ;
    const send = (use: AccountReadUse) => budget.take('Ethereum', READ, 'accounts', () => cap.take(use));
    let reads = 0;
    // Five heads within a minute, each of which wants every open wallet read again.
    for (let head = 0; head < 5; head += 1) {
      now = Math.max(now, head * 11_000);
      for (let read = 0; read < perHead; read += 1) {
        try {
          await send('open');
        } catch {
          break;
        }
        reads += 1;
      }
    }
    expect(now).toBeLessThan(60_000);
    // 11,200 addresses: each of the 4,000 wallets nearly three times within the minute.
    expect(reads).toBe(280);
    for (; reads < ACCOUNT_READS_PER_MINUTE; reads += 1) {
      await send(reads < 320 ? 'reload' : reads < 360 ? 'changed' : 'closed');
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
