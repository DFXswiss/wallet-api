import { DerivedAddresses, XPUB_GAP_LIMIT, deriveOnce } from '../bitcoin/chain/xpub-wallet';
import { WalletDescriptor } from '../bitcoin/chain/wallet-descriptor';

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

/** Whether the read of this address failed, as far as the account of the wallet may know ({@link receiveAddress}). */
export const readFailed = (row: ReceiveAddressState | undefined, bound: boolean): boolean =>
  row?.status === 'error' && (row.visible || row.refused || bound);

/**
 * Addresses {@link deriveLacking} derives at most, about 30 ms of work. A wallet whose gap is full lacks none; one that
 * lacks more has that many addresses in other wallets of its account.
 */
export const MOST_LACKING = 100;

/**
 * Derives into `derived` what the wallet lacks on both chains (`own`, the rows of receive 0 and change 1 by index), by the
 * windows of a top-up (`topUpXpubWallet`): for an answer without one, whose work has a bound. Answers `held` when the
 * wallets of the account hold all of it, `waiting` when a top-up has addresses to add, and `too-many` when it stopped at
 * `most`, so `derived` is not complete.
 */
export function deriveLacking(
  descriptor: WalletDescriptor,
  own: readonly [ReadonlyMap<number, ReceiveAddressState>, ReadonlyMap<number, ReceiveAddressState>],
  elsewhere: (address: string) => ReceiveAddressState | undefined,
  derived: DerivedAddresses,
  most = MOST_LACKING,
): 'held' | 'waiting' | 'too-many' {
  let left = most;
  let held = true;
  for (const chain of [0, 1] as const) {
    const last = Math.max(-1, ...own[chain].keys());
    let highest = -1;
    own[chain].forEach((row, index) => {
      highest = row.used ? Math.max(highest, index) : highest;
    });
    for (let index = 0; index <= Math.max(highest + XPUB_GAP_LIMIT, last); index++) {
      if (own[chain].has(index)) {
        continue;
      }
      if (left === 0) {
        return 'too-many';
      }
      left -= 1;
      const row = elsewhere(deriveOnce(derived, descriptor, chain, index).address);
      held = held && row !== undefined;
      highest = row?.used ? Math.max(highest, index) : highest;
    }
  }
  return held ? 'held' : 'waiting';
}

/**
 * The receive address of an `xpub` wallet (README, "Wallets"): chain 0 at the first index after the highest one with a
 * transaction the account sees, in the mempool or in a block, also where another wallet of the account holds the address
 * (`elsewhere`). `own` holds the wallet's addresses of chain 0 by index, `change` those of chain 1, also the ones another
 * wallet of the account holds; `derived` is what the request derived for the wallet already. Until the first scan
 * ended (`scanned`), the address is named only once the whole gap after that index is synced; `scanEnded` tells the
 * caller to store that. Later it stays named while a grown gap syncs.
 *
 * Of the reasons not to name one, `sync-error` goes before `address-cap`, and that before `scanning`. A failed read of
 * any address of the wallet is a `sync-error`, whatever its index or chain, until the address is read again: what the
 * highest used index is, is not known then.
 *
 * An address the account does not see yet and whose read failed counts as unread for a watch-only wallet, as in the
 * wallet's `syncState`: the answer must not tell what another account's watch brought. The account of a bound wallet owns
 * its addresses, so there it is a `sync-error`.
 */
export function receiveAddress(wallet: {
  descriptor: WalletDescriptor;
  own: ReadonlyMap<number, ReceiveAddressState>;
  change: readonly ReceiveAddressState[];
  elsewhere: (address: string) => ReceiveAddressState | undefined;
  stopped: boolean;
  scanned: boolean;
  bound: boolean;
  derived?: DerivedAddresses;
}): ReceiveView & { scanEnded: boolean } {
  const { descriptor, own, change, elsewhere, stopped, scanned, bound, derived = new Map() } = wallet;
  let highest = -1;
  let last = -1;
  for (const [index, row] of own) {
    last = Math.max(last, index);
    highest = row.used ? Math.max(highest, index) : highest;
  }
  const known = new Map<number, ReceiveAddressState | undefined>();
  // Every index the wallet lacks is looked up at the account's other wallets, from 0 to the end of the gap, and to the
  // wallet's last address: its addresses follow the gap of a payment that was replaced later, and an address another
  // wallet holds among them still counts.
  for (let index = 0; index <= Math.max(highest + XPUB_GAP_LIMIT, last); index++) {
    const row = own.get(index) ?? elsewhere(deriveOnce(derived, descriptor, 0, index).address);
    known.set(index, row);
    if (row?.used && index > highest) {
      highest = index;
    }
  }
  const missing = (receiveMissing: ReceiveMissing) => ({ receive: null, receiveMissing, scanEnded: false });
  const failed = (row: ReceiveAddressState | undefined) => readFailed(row, bound);
  if ([...known.values()].some(failed) || change.some(failed)) {
    return missing('sync-error');
  }
  const index = highest + 1;
  const next = known.get(index);
  const after = Array.from({ length: XPUB_GAP_LIMIT }, (_v, offset) => known.get(index + offset));
  if (stopped && (scanned ? !next : after.some((row) => !row))) {
    return missing('address-cap');
  }
  if (!scanned && !after.every((row) => row?.visible && row.status === 'synced')) {
    return missing('scanning');
  }
  return {
    receive: { index, address: next?.address ?? deriveOnce(derived, descriptor, 0, index).address },
    receiveMissing: null,
    scanEnded: !scanned,
  };
}
