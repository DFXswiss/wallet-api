import type { Hex } from '../../../src/evm/evm-hex';
import type { PendingReload } from '../../../src/sync/balances/balance-reloads';
import { EvmAddressReloads, RELOAD_AGAIN_MS } from '../../../src/sync/evm/evm-address-reloads';

const ADDRESS: Hex = `0x${'a1'.repeat(20)}`;

function setup(addresses: Record<string, Hex>, ...accounts: string[]) {
  const pending: PendingReload[] = accounts.map((accountId) => ({ key: `${accountId}:1`, accountId }));
  const answered: string[] = [];
  const source = {
    pending: () => pending.filter(({ key }) => !answered.includes(key)),
    answered: (key: string) => void answered.push(key),
  };
  const store = {
    addressesOf: jest.fn(
      async (ids: readonly string[]) =>
        new Map(Object.entries(addresses).filter(([accountId]) => ids.includes(accountId))),
    ),
    makeDue: jest.fn(async () => undefined),
  };
  const clock = { now: 1_000 };
  return {
    pending,
    answered,
    store,
    clock,
    reloads: new EvmAddressReloads('Base', store, source, () => clock.now),
  };
}

describe('the address a reload of the balances reads on an EVM network', () => {
  it('asks the database for nothing while no reload is open, nor without a source of them', async () => {
    const { store, reloads } = setup({});
    await expect(reloads.take()).resolves.toEqual([]);
    const without = new EvmAddressReloads('Base', store, undefined, Date.now);
    await expect(without.take()).resolves.toEqual([]);
    without.begin()(new Set([ADDRESS]));
    expect(store.addressesOf).not.toHaveBeenCalled();
    expect(store.makeDue).not.toHaveBeenCalled();
  });

  it('answers the reload of an account without an address at once', async () => {
    const { answered, store, reloads } = setup({}, 'a');
    await expect(reloads.take()).resolves.toEqual([]);
    expect(answered).toEqual(['a:1']);
    expect(store.makeDue).not.toHaveBeenCalled();
  });

  it('makes an address two accounts share due once, and answers both with one read', async () => {
    const { answered, store, reloads } = setup({ a: ADDRESS, b: ADDRESS }, 'a', 'b');
    const before = reloads.begin();
    await expect(reloads.take()).resolves.toEqual([ADDRESS]);
    expect(store.makeDue.mock.calls).toEqual([['Base', [ADDRESS]]]);
    const read = reloads.begin();
    // A read that began before the reload was taken up says nothing of it, and neither does one of another address.
    before(new Set([ADDRESS]));
    read(new Set());
    expect(answered).toEqual([]);
    read(new Set([ADDRESS]));
    expect(answered).toEqual(['a:1', 'b:1']);
  });

  it('makes the address due again only after a while, or with the next request of the account', async () => {
    const { pending, store, clock, reloads } = setup({ a: ADDRESS }, 'a');
    await reloads.take();
    clock.now += RELOAD_AGAIN_MS - 1;
    await expect(reloads.take()).resolves.toEqual([]);
    expect(store.addressesOf).toHaveBeenCalledTimes(1);
    clock.now += 1;
    await expect(reloads.take()).resolves.toEqual([ADDRESS]);
    pending.splice(0, 1, { key: 'a:2', accountId: 'a' });
    await expect(reloads.take()).resolves.toEqual([ADDRESS]);
    expect(store.makeDue).toHaveBeenCalledTimes(3);
  });

  it('takes the reload up again when the address could not be made due', async () => {
    const { store, reloads } = setup({ a: ADDRESS }, 'a');
    store.makeDue.mockRejectedValueOnce(new Error('database down'));
    await expect(reloads.take()).rejects.toThrow('database down');
    await expect(reloads.take()).resolves.toEqual([ADDRESS]);
  });
});
