import { MultisigDescriptor, deriveMultisigAddress } from '../chain/multisig-descriptor';
import type { UltraAddressRow } from './ultra.store';

/** Why a key set has no receive address: `scanning` until its first scan ended, `sync-error` when a read failed. */
export type KeySetReceiveMissing = 'scanning' | 'sync-error';

export type KeySetReceive = {
  receive: { index: number; address: string } | null;
  receiveMissing: KeySetReceiveMissing | null;
};

/**
 * The receive address of a key set (README, "DFX Ultra"): chain 0 at the first index after the highest one with a
 * transaction, in the mempool or in a block; after a payment that was replaced its address counts no more. Until the
 * first scan ended (`scanned`) none is named, and later it stays named while a grown gap syncs. A failed read of any
 * address of the key set is a `sync-error` until the address is read again: the highest used index is not known then.
 * The same goes, as `scanning`, for the moment in which the transactions of an address are stored but not counted.
 */
export function keySetReceive(
  descriptor: MultisigDescriptor,
  addresses: readonly UltraAddressRow[],
  scanned: boolean,
): KeySetReceive {
  if (addresses.some((row) => row.status === 'error')) {
    return { receive: null, receiveMissing: 'sync-error' };
  }
  if (!scanned || addresses.some((row) => !row.counted)) {
    return { receive: null, receiveMissing: 'scanning' };
  }
  const own = new Map(addresses.filter((row) => row.chain === 0).map((row) => [row.index, row]));
  const index = Math.max(-1, ...[...own.values()].filter((row) => row.txCount > 0).map((row) => row.index)) + 1;
  // The gap reaches past it, except in the moment after a payment to its last address.
  const address = own.get(index)?.address ?? deriveMultisigAddress(descriptor, 0, index).address;
  return { receive: { index, address }, receiveMissing: null };
}
