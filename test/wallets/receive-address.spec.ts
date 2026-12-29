import { REGTEST_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { parseWalletDescriptor } from '../../src/bitcoin/chain/wallet-descriptor';
import { XPUB_GAP_LIMIT } from '../../src/bitcoin/chain/xpub-wallet';
import { ReceiveAddressState, receiveAddress } from '../../src/wallets/receive-address';
import { CORE, deviceAddress } from './device.fixtures';

const descriptor = parseWalletDescriptor(CORE.descriptor, { blockchain: 'BitcoinRegtest', params: REGTEST_PARAMS }, [
  'wpkh',
]);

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
    // One before the highest used index has no part in the answer.
    expect(wallet({ own: own(27, { 5: { status: 'error' }, 6: { used: true } }) })).toEqual(named(7));
  });
});
