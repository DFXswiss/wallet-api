import {
  AddressReloads,
  RELOADS_PER_PASS,
  RELOAD_ADDRESSES_PER_PASS,
  WAITING_RELOADS_PER_PASS,
} from '../../../src/sync/bitcoin/address-reloads';
import type { BalanceAddress } from '../../../src/sync/bitcoin/bitcoin-store';
import type { PendingReload } from '../../../src/sync/balances/balance-reloads';

const rows = (accountId: string, count: number, confirmed = true): BalanceAddress[] =>
  Array.from({ length: count }, (_, index) => ({
    accountId,
    address: `${accountId}-${index}`,
    scripthash: `hash-${accountId}-${index}`,
    confirmed,
  }));

function setup(addresses: BalanceAddress[], ...accounts: string[]) {
  const pending: PendingReload[] = accounts.map((accountId) => ({ key: `${accountId}:1`, accountId }));
  const answered: string[] = [];
  const source = {
    pending: () => pending.filter(({ key }) => !answered.includes(key)),
    answered: (key: string) => void answered.push(key),
  };
  // As the database: a clock, when each address was last stored, and only those not stored since the reload was taken up.
  let clock = 0;
  const syncedAt = new Map<string, number>();
  const store = {
    databaseTime: jest.fn(async () => String((clock += 1))),
    balanceAddresses: jest.fn(async (asked: readonly { accountId: string; takenAt: string }[], limit: number) =>
      asked.flatMap(({ accountId, takenAt }) =>
        addresses
          .filter((row) => row.accountId === accountId && !(syncedAt.get(row.address) > Number(takenAt)))
          .sort((a, b) => Number(b.confirmed) - Number(a.confirmed))
          .slice(0, limit),
      ),
    ),
  };
  const reloads = new AddressReloads(store, source);
  /** Begins a read of the address; the answer stores it. */
  const begin = (address: string) => {
    const done = reloads.begin(address);
    return () => {
      syncedAt.set(address, (clock += 1));
      done();
    };
  };
  return { pending, answered, store, reloads, begin };
}

describe('the addresses a reload of the balances reads', () => {
  it('asks the database for nothing while no reload is open, nor without a source of them', async () => {
    const { store, reloads } = setup([]);
    const without = new AddressReloads(store, undefined);
    for (const each of [reloads, without]) {
      await each.look();
      expect(each.next()).toEqual([]);
      each.begin('a-0')();
      expect(each.goesOn).toBe(false);
    }
    expect(store.balanceAddresses).not.toHaveBeenCalled();
  });

  it('answers the reload of an account without an address at once', async () => {
    const { answered, reloads } = setup(rows('b', 1), 'a', 'b');
    await reloads.look();
    expect(answered).toEqual(['a:1']);
  });

  it('answers once the last address is read, also over several looks, and reads none twice', async () => {
    const { answered, reloads, begin } = setup(rows('a', 2), 'a');
    await reloads.look();
    expect(reloads.next()).toEqual(['hash-a-0', 'hash-a-1']);
    begin('a-0')();
    expect(answered).toEqual([]);
    await reloads.look();
    expect(reloads.next()).toEqual(['hash-a-1']);
    begin('a-1')();
    expect(answered).toEqual(['a:1']);
    await reloads.look();
    expect(reloads.next()).toEqual([]);
  });

  it('counts no read that began before the reload was taken up', async () => {
    const { answered, reloads, begin } = setup(rows('a', 1), 'a');
    const before = begin('a-0');
    await reloads.look();
    before();
    expect(answered).toEqual([]);
    expect(reloads.next()).toEqual(['hash-a-0']);
  });

  it('starts anew with the next request of the account', async () => {
    const { pending, answered, reloads, begin } = setup(rows('a', 2), 'a');
    await reloads.look();
    begin('a-0')();
    pending.splice(0, 1, { key: 'a:2', accountId: 'a' });
    await reloads.look();
    expect(reloads.next()).toEqual(['hash-a-0', 'hash-a-1']);
    expect(answered).toEqual([]);
  });

  it('leaves an address on probation to the probe and stays open until that has read it', async () => {
    const { answered, reloads, begin } = setup([...rows('a', 1), ...rows('a', 2, false).slice(1)], 'a');
    await reloads.look();
    expect(reloads.next()).toEqual(['hash-a-0']);
    begin('a-0')();
    expect(answered).toEqual([]);
    begin('a-1')();
    expect(answered).toEqual(['a:1']);
  });

  it('takes the addresses of the reloads in turns, and one two of them share only once', async () => {
    const shared = rows('a', 1).map((row) => ({ ...row, accountId: 'b' }));
    const { answered, reloads, begin } = setup([...rows('a', 3), ...rows('b', 1), ...shared], 'a', 'b');
    await reloads.look();
    expect(reloads.next()).toEqual(['hash-a-0', 'hash-b-0', 'hash-a-1', 'hash-a-2']);
    begin('b-0')();
    begin('a-0')();
    expect(answered).toEqual(['b:1']);
  });

  it('reads a bounded number in one pass and goes on only after a pass that read something', async () => {
    const { reloads, begin } = setup(rows('a', RELOAD_ADDRESSES_PER_PASS + 1), 'a');
    await reloads.look();
    expect(reloads.next()).toHaveLength(RELOAD_ADDRESSES_PER_PASS);
    expect(reloads.goesOn).toBe(false);
    begin('a-0')();
    expect(reloads.goesOn).toBe(true);
    await reloads.look();
    expect(reloads.goesOn).toBe(false);
    expect(reloads.next()).toHaveLength(RELOAD_ADDRESSES_PER_PASS);
    begin('a-1')();
    expect(reloads.goesOn).toBe(false);
  });

  it('answers no reload of more addresses than a look asks for before a later look finds none left', async () => {
    const all = rows('a', RELOAD_ADDRESSES_PER_PASS + 2);
    const { answered, reloads, begin } = setup(all, 'a');
    await reloads.look();
    // Changes read further ones than the pass itself: all of this look, not all of the account.
    all.slice(0, RELOAD_ADDRESSES_PER_PASS + 1).forEach(({ address }) => begin(address)());
    expect(answered).toEqual([]);
    await reloads.look();
    expect(reloads.next()).toEqual([all[RELOAD_ADDRESSES_PER_PASS + 1].scripthash]);
    expect(reloads.waitsFor(all[0].address)).toBe(false);
    expect(reloads.waitsFor(all[RELOAD_ADDRESSES_PER_PASS + 1].address)).toBe(true);
    begin(all[RELOAD_ADDRESSES_PER_PASS + 1].address)();
    expect(answered).toEqual(['a:1']);
  });

  it('has the next run follow also when the pass is asked again after it read a part', async () => {
    const all = rows('a', RELOAD_ADDRESSES_PER_PASS + 1);
    const { answered, reloads, begin } = setup(all, 'a');
    await reloads.look();
    expect(reloads.next()).toHaveLength(RELOAD_ADDRESSES_PER_PASS);
    all.slice(0, 50).forEach(({ address }) => begin(address)());
    // As a change in the middle of the pass does.
    reloads.next();
    all.slice(50, RELOAD_ADDRESSES_PER_PASS).forEach(({ address }) => begin(address)());
    expect(answered).toEqual([]);
    expect(reloads.goesOn).toBe(true);
  });

  it('asks for the addresses of a bounded number of reloads per pass, and reaches every one in turns', async () => {
    const accounts = Array.from({ length: 2 * RELOADS_PER_PASS + 1 }, (_, index) => `account${index}`);
    const { answered, store, reloads, begin } = setup(
      accounts.flatMap((account) => rows(account, 2)),
      ...accounts,
    );
    const asked = () => store.balanceAddresses.mock.lastCall[0].map(({ accountId }) => accountId);
    await reloads.look();
    expect(asked()).toEqual(accounts.slice(0, RELOADS_PER_PASS));
    expect(reloads.next()).toHaveLength(2 * RELOADS_PER_PASS);
    expect(reloads.goesOn).toBe(false);
    begin('account0-0')();
    expect(reloads.goesOn).toBe(true);
    await reloads.look();
    expect(asked()).toEqual(accounts.slice(RELOADS_PER_PASS, 2 * RELOADS_PER_PASS));
    // A read outside the pass counts as well, once the reload has its turn again.
    begin('account0-1')();
    await reloads.look();
    expect(asked()).toEqual([accounts[2 * RELOADS_PER_PASS], ...accounts.slice(0, RELOADS_PER_PASS - 1)]);
    expect(answered).toEqual(['account0:1']);
    // All taken up with one time of the database.
    expect(store.databaseTime).toHaveBeenCalledTimes(1);
  });

  it('gives the turn of reloads that wait for the probe to the others, and hears of the read of the probe', async () => {
    const waiting = Array.from({ length: RELOADS_PER_PASS }, (_, index) => `waiting${index}`);
    const addresses = [...waiting.flatMap((account) => rows(account, 1, false)), ...rows('a', 1)];
    const { answered, store, reloads, begin } = setup(addresses, ...waiting, 'a');
    await reloads.look();
    expect(reloads.next()).toEqual([]);
    // Nothing was read, but the next run reaches the reload behind them.
    expect(reloads.goesOn).toBe(true);
    await reloads.look();
    expect(reloads.next()).toEqual(['hash-a-0']);
    expect(store.balanceAddresses.mock.lastCall[0]).toHaveLength(1 + WAITING_RELOADS_PER_PASS);
    begin('a-0')();
    await reloads.look();
    // Only waiting ones are left: no run after the other.
    expect(reloads.next()).toEqual([]);
    expect(reloads.goesOn).toBe(false);
    begin('waiting7-0')();
    expect(answered).toEqual(['a:1', 'waiting7:1']);
    // One whose address no longer counts (refused, or no longer of the account) is found in turns.
    addresses.splice(0);
    for (let look = 0; look < RELOADS_PER_PASS / WAITING_RELOADS_PER_PASS; look += 1) {
      await reloads.look();
    }
    expect(answered).toHaveLength(RELOADS_PER_PASS + 1);
  });
});
