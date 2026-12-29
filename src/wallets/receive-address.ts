import { XPUB_GAP_LIMIT } from '../bitcoin/chain/xpub-wallet';
import { WalletDescriptor, deriveAddress } from '../bitcoin/chain/wallet-descriptor';

/** The next receive address of a wallet: chain 0 at `index`. */
export type ReceiveAddress = { index: number; address: string };

/**
 * Why a wallet has no receive address: `scanning` until its first scan ended, `address-cap` when the account's cap of
 * requested addresses stops its missing addresses, `sync-error` when the sync service could not read one of its
 * addresses or reads it no more.
 */
export type ReceiveMissing = 'scanning' | 'address-cap' | 'sync-error';

export type ReceiveView = { receive: ReceiveAddress | null; receiveMissing: ReceiveMissing | null };

/** What the account sees of one address. */
export type ReceiveAddressState = {
  address: string;
  status: 'pending' | 'synced' | 'error' | null;
  visible: boolean;
  refused: boolean;
  used: boolean;
};

/**
 * The receive address of an `xpub` wallet (README, "Wallets"): chain 0 at the first index after the highest one with a
 * transaction the account sees, in the mempool or in a block, also where another wallet of the account holds the address
 * (`elsewhere`). `own` holds the wallet's addresses of chain 0 by index. Until the first scan ended (`scanned`), the
 * address is named only once the whole gap after that index is synced; `scanEnded` tells the caller to store that. Later
 * it stays named while a grown gap syncs.
 *
 * An address the account does not see yet and whose read failed counts as unread for a watch-only wallet, as in the
 * wallet's `syncState`: the answer must not tell what another account's watch brought. The account of a bound wallet owns
 * its addresses, so there it is a `sync-error`.
 */
export function receiveAddress(wallet: {
  descriptor: WalletDescriptor;
  own: ReadonlyMap<number, ReceiveAddressState>;
  elsewhere: (address: string) => ReceiveAddressState | undefined;
  stopped: boolean;
  scanned: boolean;
  bound: boolean;
}): ReceiveView & { scanEnded: boolean } {
  const { descriptor, own, elsewhere, stopped, scanned, bound } = wallet;
  let highest = Math.max(-1, ...[...own].filter(([, row]) => row.used).map(([index]) => index));
  const gap = new Map<number, ReceiveAddressState | undefined>();
  // Every index the wallet lacks is looked up at the account's other wallets, from 0 to the end of the gap.
  for (let index = 0; index <= highest + XPUB_GAP_LIMIT; index++) {
    const row = own.get(index) ?? elsewhere(deriveAddress(descriptor, 0, index).address);
    gap.set(index, row);
    if (row?.used && index > highest) {
      highest = index;
    }
  }
  const after = [...gap].filter(([index]) => index > highest).map(([, row]) => row);
  const missing = (receiveMissing: ReceiveMissing) => ({ receive: null, receiveMissing, scanEnded: false });
  if (after.some((row) => row?.status === 'error' && (row.visible || row.refused || bound))) {
    return missing('sync-error');
  }
  const index = highest + 1;
  const next = gap.get(index);
  if (stopped && (scanned ? !next : after.some((row) => !row))) {
    return missing('address-cap');
  }
  if (!scanned && !after.every((row) => row?.visible && row.status === 'synced')) {
    return missing('scanning');
  }
  return {
    receive: { index, address: next?.address ?? deriveAddress(descriptor, 0, index).address },
    receiveMissing: null,
    scanEnded: !scanned,
  };
}
