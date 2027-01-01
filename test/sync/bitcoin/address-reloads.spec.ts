import { AddressReloads, RELOAD_ADDRESSES_PER_PASS } from '../../../src/sync/bitcoin/address-reloads';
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
  const store = {
    balanceAddresses: jest.fn(async (ids: readonly string[]) =>
      addresses.filter(({ accountId }) => ids.includes(accountId)),
    ),
  };
  return { pending, answered, store, reloads: new AddressReloads(store, source) };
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
    const { answered, reloads } = setup(rows('a', 2), 'a');
    await reloads.look();
    expect(reloads.next()).toEqual(['hash-a-0', 'hash-a-1']);
    reloads.begin('a-0')();
    expect(answered).toEqual([]);
    await reloads.look();
    expect(reloads.next()).toEqual(['hash-a-1']);
    reloads.begin('a-1')();
    expect(answered).toEqual(['a:1']);
    await reloads.look();
    expect(reloads.next()).toEqual([]);
  });

  it('counts no read that began before the reload was taken up', async () => {
    const { answered, reloads } = setup(rows('a', 1), 'a');
    const before = reloads.begin('a-0');
    await reloads.look();
    before();
    expect(answered).toEqual([]);
    expect(reloads.next()).toEqual(['hash-a-0']);
  });

  it('starts anew with the next request of the account', async () => {
    const { pending, answered, reloads } = setup(rows('a', 2), 'a');
    await reloads.look();
    reloads.begin('a-0')();
    pending.splice(0, 1, { key: 'a:2', accountId: 'a' });
    await reloads.look();
    expect(reloads.next()).toEqual(['hash-a-0', 'hash-a-1']);
    expect(answered).toEqual([]);
  });

  it('leaves an address on probation to the probe and stays open until that has read it', async () => {
    const { answered, reloads } = setup([...rows('a', 1), ...rows('a', 2, false).slice(1)], 'a');
    await reloads.look();
    expect(reloads.next()).toEqual(['hash-a-0']);
    reloads.begin('a-0')();
    expect(answered).toEqual([]);
    reloads.begin('a-1')();
    expect(answered).toEqual(['a:1']);
  });

  it('takes the addresses of the reloads in turns, and one two of them share only once', async () => {
    const shared = rows('a', 1).map((row) => ({ ...row, accountId: 'b' }));
    const { answered, reloads } = setup([...rows('a', 3), ...rows('b', 1), ...shared], 'a', 'b');
    await reloads.look();
    expect(reloads.next()).toEqual(['hash-a-0', 'hash-b-0', 'hash-a-1', 'hash-a-2']);
    reloads.begin('b-0')();
    reloads.begin('a-0')();
    expect(answered).toEqual(['b:1']);
  });

  it('reads a bounded number in one pass and goes on only after a pass that read something', async () => {
    const { reloads } = setup(rows('a', RELOAD_ADDRESSES_PER_PASS + 1), 'a');
    await reloads.look();
    expect(reloads.next()).toHaveLength(RELOAD_ADDRESSES_PER_PASS);
    expect(reloads.goesOn).toBe(false);
    reloads.begin('a-0')();
    expect(reloads.goesOn).toBe(true);
    await reloads.look();
    expect(reloads.goesOn).toBe(false);
    expect(reloads.next()).toHaveLength(RELOAD_ADDRESSES_PER_PASS);
    reloads.begin('a-1')();
    expect(reloads.goesOn).toBe(false);
  });
});
