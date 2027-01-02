import { REGTEST_PARAMS } from '../../src/bitcoin/bitcoin-network';
import * as walletDescriptor from '../../src/bitcoin/chain/wallet-descriptor';
import { XPUB_GAP_LIMIT } from '../../src/bitcoin/chain/xpub-wallet';
import { MOST_LACKING, ReceiveAddressState, deriveLacking, receiveAddress } from '../../src/wallets/receive-address';
import { CORE, deviceAddress } from './device.fixtures';

const descriptor = walletDescriptor.parseWalletDescriptor(CORE.descriptor, {
  blockchain: 'BitcoinRegtest',
  params: REGTEST_PARAMS,
});

const state = (index: number, overrides: Partial<ReceiveAddressState> = {}): ReceiveAddressState => ({
  address: deviceAddress(0, index),
  status: 'synced',
  visible: true,
  refused: false,
  used: false,
  ...overrides,
});

/** A wallet with the indexes 0 to `length - 1`, synced and unused but for `overrides`. */
const own = (length: number, overrides: Record<number, Partial<ReceiveAddressState> | null> = {}) =>
  new Map(
    Array.from({ length }, (_v, index) => index)
      .filter((index) => overrides[index] !== null)
      .map((index) => [index, state(index, overrides[index] ?? {})]),
  );

const wallet = (overrides: Partial<Parameters<typeof receiveAddress>[0]> = {}) =>
  receiveAddress({
    descriptor,
    own: own(XPUB_GAP_LIMIT),
    change: [],
    elsewhere: () => undefined,
    stopped: false,
    scanned: true,
    bound: false,
    ...overrides,
  });

const named = (index: number, scanEnded = false) => ({
  receive: { index, address: deviceAddress(0, index) },
  receiveMissing: null,
  scanEnded,
});
const missing = (receiveMissing: string) => ({ receive: null, receiveMissing, scanEnded: false });

describe('the receive address of an xpub wallet', () => {
  it('is the address Bitcoin Core derives at the first index after the highest used one', () => {
    expect(wallet()).toEqual(named(0));
    expect(wallet().receive?.address).toBe(CORE.addresses[0][0]);
    expect(wallet({ own: own(23, { 0: { used: true } }) }).receive).toEqual({
      index: 1,
      address: CORE.addresses[0][1],
    });
    // Out of order: 1 stays unused, 3 is used.
    expect(wallet({ own: own(24, { 0: { used: true }, 3: { used: true } }) })).toEqual(named(4));
  });

  it('counts an index another wallet of the account holds, used or not', () => {
    const elsewhere = (used: boolean) => (address: string) =>
      address === deviceAddress(0, 0) ? state(0, { used }) : undefined;
    expect(wallet({ own: own(20, { 0: null }), elsewhere: elsewhere(false) })).toEqual(named(0));
    expect(wallet({ own: own(21, { 0: null }), elsewhere: elsewhere(true) })).toEqual(named(1));
    // A used one the wallet lacks beyond its own window moves the window on.
    const far = (address: string) => (address === deviceAddress(0, 19) ? state(19, { used: true }) : undefined);
    expect(wallet({ own: own(39, { 19: null }), elsewhere: far })).toEqual(named(20));
  });

  it('is unnamed until the whole gap was read once, and then tells that the scan ended', () => {
    const pending = own(20, { 19: { status: 'pending', visible: false } });
    expect(wallet({ scanned: false, own: pending })).toEqual(missing('scanning'));
    expect(wallet({ scanned: false, own: own(20, { 7: null }) })).toEqual(missing('scanning'));
    expect(wallet({ scanned: false, own: own(20, { 7: { status: 'pending' } }) })).toEqual(missing('scanning'));
    expect(wallet({ scanned: false })).toEqual(named(0, true));
    // Later a grown gap does not take the address away.
    expect(wallet({ own: pending })).toEqual(named(0));
    expect(wallet({ own: own(20, { 0: null }) })).toEqual(named(0));
  });

  it('is unnamed when the cap of addresses stops it', () => {
    expect(wallet({ stopped: true })).toEqual(named(0));
    expect(wallet({ stopped: true, own: own(20, { 0: null }) })).toEqual(missing('address-cap'));
    expect(wallet({ stopped: true, scanned: false })).toEqual(named(0, true));
    expect(wallet({ stopped: true, scanned: false, own: own(20, { 9: null }) })).toEqual(missing('address-cap'));
  });

  it('is unnamed after a failed read, for a watch-only wallet only of an address the account sees', () => {
    const failed = (overrides: Partial<ReceiveAddressState>) => own(20, { 5: { status: 'error', ...overrides } });
    expect(wallet({ own: failed({}) })).toEqual(missing('sync-error'));
    expect(wallet({ own: failed({ visible: false, refused: true }) })).toEqual(missing('sync-error'));
    expect(wallet({ scanned: false, own: failed({ visible: false }) })).toEqual(missing('scanning'));
    expect(wallet({ scanned: false, bound: true, own: failed({ visible: false }) })).toEqual(missing('sync-error'));
    // Also at an index before the highest used one, behind the gap, on the change chain, and in another wallet.
    const used = { 6: { used: true } };
    const error = { status: 'error' as const };
    expect(wallet({ own: own(27, used) })).toEqual(named(7));
    expect(wallet({ own: own(27, { ...used, 5: error }) })).toEqual(missing('sync-error'));
    expect(wallet({ own: own(40, { ...used, 39: error }) })).toEqual(missing('sync-error'));
    expect(wallet({ change: [state(0), state(1, error)] })).toEqual(missing('sync-error'));
    expect(wallet({ change: [state(1, { ...error, visible: false })] })).toEqual(named(0));
    expect(wallet({ own: own(20, { 4: null }), elsewhere: () => state(4, error) })).toEqual(missing('sync-error'));
  });

  it('gives a failed read before the cap, and the cap before the scan', () => {
    const rows = (overrides: Parameters<typeof own>[1] = {}) =>
      own(20, { 9: null, 3: { visible: false }, ...overrides });
    expect(wallet({ scanned: false, own: rows() })).toEqual(missing('scanning'));
    expect(wallet({ scanned: false, stopped: true, own: rows() })).toEqual(missing('address-cap'));
    expect(wallet({ scanned: false, stopped: true, own: rows({ 4: { status: 'error' } }) })).toEqual(
      missing('sync-error'),
    );
  });

  it('counts an index another wallet holds up to its own last address, also after the gap went back', () => {
    const elsewhere = (index: number) => (address: string) =>
      address === deviceAddress(0, index) ? state(index, { used: true }) : undefined;
    expect(wallet({ own: own(40, { 20: null }), elsewhere: elsewhere(20) })).toEqual(named(21));
    expect(wallet({ own: own(40, { 19: { used: true }, 20: null }), elsewhere: elsewhere(20) })).toEqual(named(21));
    // Neither within the gap nor before its own last address.
    expect(wallet({ elsewhere: elsewhere(20) })).toEqual(named(0));
    // The first scan waits for the gap alone.
    expect(wallet({ scanned: false, own: own(40, { 30: { status: 'pending' } }) })).toEqual(named(0, true));
  });

  it('derives an address it lacks once, and none the request derived before', () => {
    const derive = jest.spyOn(walletDescriptor, 'deriveAddress');
    const lacking = { derived: new Map(), own: own(20, { 0: null, 5: null }) };
    for (let step = 0; step < 2; step++) {
      expect(wallet(lacking)).toEqual(named(0));
      expect(derive.mock.calls.map(([, chain, index]) => [chain, index])).toEqual([
        [0, 0],
        [0, 5],
      ]);
    }
    derive.mockRestore();
  });
});

describe('what a wallet lacks, derived for an answer without a top-up', () => {
  const none = new Map<number, ReceiveAddressState>();
  const lacking = (
    chains: readonly [ReadonlyMap<number, ReceiveAddressState>, ReadonlyMap<number, ReceiveAddressState>],
    elsewhere: (address: string) => ReceiveAddressState | undefined = () => undefined,
    most?: number,
  ) => {
    const derived: Parameters<typeof deriveLacking>[3] = new Map();
    return [deriveLacking(descriptor, chains, elsewhere, derived, most), [...derived.keys()]] as const;
  };
  const indexes = (chain: number, length: number) => Array.from({ length }, (_v, index) => `${chain}/${index}`);

  it('is nothing where the windows of both chains are full', () => {
    expect(lacking([own(20), own(20)])).toEqual(['held', []]);
    expect(lacking([own(24, { 3: { used: true } }), own(20)])).toEqual(['held', []]);
  });

  it('waits for a top-up where no wallet of the account holds it', () => {
    expect(lacking([own(20, { 3: { used: true } }), own(20)])).toEqual(['waiting', ['0/20', '0/21', '0/22', '0/23']]);
    expect(lacking([own(20), own(20, { 7: null })])).toEqual(['waiting', ['1/7']]);
  });

  it('follows the addresses another wallet of the account holds, and their use moves the window on', () => {
    const elsewhere = (used: boolean) => (address: string) =>
      address === deviceAddress(0, 5) ? state(5, { used }) : undefined;
    expect(lacking([own(20, { 5: null }), own(20)], elsewhere(false))).toEqual(['held', ['0/5']]);
    expect(lacking([own(26, { 5: null }), own(20)], elsewhere(true))).toEqual(['held', ['0/5']]);
    expect(lacking([own(20, { 5: null }), own(20)], elsewhere(true))[0]).toBe('waiting');
  });

  it('stops at its bound', () => {
    const every = () => state(0, { used: true });
    const [answer, keys] = lacking([none, none], every);
    expect([answer, keys]).toEqual(['too-many', indexes(0, MOST_LACKING)]);
    expect(lacking([none, none], undefined, 40)).toEqual(['waiting', [...indexes(0, 20), ...indexes(1, 20)]]);
    expect(lacking([none, none], undefined, 39)[0]).toBe('too-many');
  });
});
