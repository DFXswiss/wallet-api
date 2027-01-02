import { parseMultisigDescriptor } from '../../src/bitcoin/chain/multisig-descriptor';
import { keySetReceive } from '../../src/bitcoin/ultra/key-set-receive';
import type { UltraAddressRow } from '../../src/bitcoin/ultra/ultra.store';
import { CORE_VECTORS, KEY_ORDER, keySetBody } from '../key-set.fixtures';
import { REGTEST } from '../ultra.fixtures';

const descriptor = parseMultisigDescriptor(keySetBody(KEY_ORDER[1]), REGTEST);

const row = (chain: 0 | 1, index: number, txCount = 0, change: Partial<UltraAddressRow> = {}): UltraAddressRow => ({
  address: `stored-${chain}-${index}`,
  chain,
  index,
  status: 'synced',
  confirmedBalance: 0,
  unconfirmedBalance: 0,
  txCount,
  counted: true,
  ...change,
});

const receiveOf = (rows: UltraAddressRow[]) => keySetReceive(descriptor, rows, true);

// RCV-1 and RCV-2: the first index after the highest used one of chain 0.
describe('the receive address of a key set', () => {
  it.each<[string, UltraAddressRow[], number]>([
    ['an unused key set', [row(0, 0), row(0, 1), row(1, 0)], 0],
    ['index 0 used', [row(0, 0, 1), row(0, 1)], 1],
    ['a gap in front of the highest used one', [row(0, 0), row(0, 1), row(0, 2, 3), row(0, 3)], 3],
    ['used change addresses', [row(0, 0), row(0, 1), row(1, 0, 4), row(1, 1, 4)], 0],
    ['addresses in another order', [row(0, 2), row(0, 1, 1), row(0, 0)], 2],
    // The payment that used index 1 was replaced: its address has no transaction any more.
    ['a replaced payment', [row(0, 0, 1), row(0, 1, 0), row(0, 2)], 1],
    // An address that waits for its first sync says nothing of its use, and names none away.
    ['a grown gap that syncs', [row(0, 0, 1), row(0, 1), row(0, 2, 0, { status: 'pending' })], 1],
  ])('is the next one: %s', (_name, rows, index) => {
    expect(receiveOf(rows)).toEqual({ receive: { index, address: `stored-0-${index}` }, receiveMissing: null });
  });

  it('is derived while the sync service has not added the address after the last one', () => {
    const [, [, index, address]] = CORE_VECTORS[3].addresses;
    const rows = Array.from({ length: index }, (_value, position) => row(0, position, 1));
    expect(receiveOf(rows)).toEqual({ receive: { index, address }, receiveMissing: null });
  });

  it('is null with its cause', () => {
    const missing = (receiveMissing: string) => ({ receive: null, receiveMissing });
    expect(keySetReceive(descriptor, [], false)).toEqual(missing('scanning'));
    expect(keySetReceive(descriptor, [row(0, 0)], false)).toEqual(missing('scanning'));
    expect(receiveOf([row(0, 0, 0, { status: 'pending', counted: false }), row(0, 1)])).toEqual(missing('scanning'));
    // The failed read may be of the highest used address, on either chain and during the first scan as well.
    expect(receiveOf([row(0, 0), row(1, 0, 0, { status: 'error' })])).toEqual(missing('sync-error'));
    expect(keySetReceive(descriptor, [row(0, 0, 0, { status: 'error' })], false)).toEqual(missing('sync-error'));
  });
});
