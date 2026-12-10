import { FiatCurrency, FiatMovementType, formatCents } from './fiat-model';

/** A stored movement of a fiat balance (`fiat_balance_movement`), amounts in cents. */
export type StoredFiatMovement = {
  id: string;
  type: FiatMovementType;
  currency: FiatCurrency;
  amount: bigint;
  orderId: string | null;
  transactionUid: string | null;
  created: Date;
};

/** The entry types of the fiat balance in the merged DFX history. */
export type FiatEntryType = 'FiatDeposit' | 'FiatBuy' | 'FiatSell' | 'FiatPayout';

/**
 * One entry for the merged DFX history made of fiat balance movements: the list fields of the history's entry
 * (`HistoryEntry` of src/dfx-history/history-entry.ts), plus `type`, which names the fiat entry, and `movementIds`, the
 * movements it is made of. `id` is the group key `fiat:<key>`; the matching of the merged history
 * (src/sync/dfx/history-matcher.ts) maps each entry to a row of `wallet_history_entry`: the id `f-<hash of the key>`,
 * the detail with the movements (`fiatMovements`), and `dfxReference` as here, the order id or the transaction uid.
 */
export type FiatHistoryEntry = {
  id: string;
  type: FiatEntryType;
  kind: 'deposit' | 'buy' | 'sell' | 'payout';
  state: 'processing' | 'completed' | 'failed' | 'returned';
  time: string;
  legs: [];
  fiatLegs: { currency: FiatCurrency; amount: string; direction: 'in' | 'out' }[];
  chainTxIds: [];
  dfxReference: string | null;
  movementIds: string[];
};

const ENTRY: Readonly<Record<FiatMovementType, { type: FiatEntryType; kind: FiatHistoryEntry['kind'] }>> = {
  DepositCredited: { type: 'FiatDeposit', kind: 'deposit' },
  BuyReserved: { type: 'FiatBuy', kind: 'buy' },
  BuyReservationReleased: { type: 'FiatBuy', kind: 'buy' },
  BuySettled: { type: 'FiatBuy', kind: 'buy' },
  SaleProceedsCredited: { type: 'FiatSell', kind: 'sell' },
  PayoutReserved: { type: 'FiatPayout', kind: 'payout' },
  PayoutSent: { type: 'FiatPayout', kind: 'payout' },
  PayoutReturned: { type: 'FiatPayout', kind: 'payout' },
};

/** The state a movement gives its entry; a later movement of the same order decides (`settled` over `reserved`). */
const STATE: Readonly<Record<FiatMovementType, FiatHistoryEntry['state']>> = {
  DepositCredited: 'completed',
  BuyReserved: 'processing',
  BuyReservationReleased: 'failed',
  BuySettled: 'completed',
  SaleProceedsCredited: 'completed',
  PayoutReserved: 'processing',
  PayoutSent: 'completed',
  PayoutReturned: 'returned',
};

/** The movements that move the money of an order out of the balance: a settled buy, a sent payout. */
const SETTLING: ReadonlySet<FiatMovementType> = new Set<FiatMovementType>(['BuySettled', 'PayoutSent']);

const DIRECTION: Readonly<Record<FiatEntryType, 'in' | 'out'>> = {
  FiatDeposit: 'in',
  FiatBuy: 'out',
  FiatSell: 'in',
  FiatPayout: 'out',
};

/** Whether a movement adds to (`in`) or takes from (`out`) the available balance. */
const MOVEMENT_DIRECTION: Readonly<Record<FiatMovementType, 'in' | 'out'>> = {
  DepositCredited: 'in',
  BuyReserved: 'out',
  BuyReservationReleased: 'in',
  BuySettled: 'out',
  SaleProceedsCredited: 'in',
  PayoutReserved: 'out',
  PayoutSent: 'out',
  PayoutReturned: 'in',
};

const absolute = (value: bigint) => (value < 0n ? -value : value);

/**
 * A movement as the detail of a history entry shows it (`HistoryFiatMovement` of src/dfx-history/history-entry.ts): the
 * amount it moved as a positive decimal with two places, and its direction by its type.
 */
export function fiatMovementView(movement: StoredFiatMovement): {
  id: string;
  type: FiatMovementType;
  currency: FiatCurrency;
  amount: string;
  direction: 'in' | 'out';
  time: string;
} {
  return {
    id: movement.id,
    type: movement.type,
    currency: movement.currency,
    amount: formatCents(absolute(movement.amount)),
    direction: MOVEMENT_DIRECTION[movement.type],
    time: movement.created.toISOString(),
  };
}

/**
 * The fiat entries of the merged DFX history, newest first. The movements of one order (`orderId`) and type of entry
 * are one entry: a buy from the balance is reserved, then settled or released; a payout is reserved, then sent or
 * returned. A movement without an order is an entry of its own.
 *
 * The latest movement decides the state, except that a settled buy stays `completed` when the release of its unused
 * remainder follows. The fiat leg carries the settled amount once there is one (a partly settled buy shows what was
 * bought), and the reserved amount while the order is processing or failed.
 *
 * An order that the history already shows as a DFX business transaction (`mergedReferences` holds its order id or
 * transaction uid) keeps that merged entry: its movements make no entry of their own here; the history shows them in
 * the detail of that entry ({@link fiatMovementsByReference}).
 */
export function fiatHistoryEntries(
  movements: readonly StoredFiatMovement[],
  mergedReferences: ReadonlySet<string>,
): FiatHistoryEntry[] {
  const groups = new Map<string, StoredFiatMovement[]>();
  for (const movement of [...movements].sort((a, b) => a.created.getTime() - b.created.getTime())) {
    if (isMerged(movement, mergedReferences)) {
      continue;
    }
    const key =
      movement.orderId === null ? `movement:${movement.id}` : `order:${ENTRY[movement.type].type}:${movement.orderId}`;
    groups.set(key, [...(groups.get(key) ?? []), movement]);
  }
  return [...groups.entries()]
    .map(([key, group]): FiatHistoryEntry => {
      const first = group[0];
      const last = group[group.length - 1];
      const { type, kind } = ENTRY[first.type];
      const settled = group.filter((movement) => SETTLING.has(movement.type));
      const state = settled.length > 0 && last.type === 'BuyReservationReleased' ? STATE.BuySettled : STATE[last.type];
      const amount =
        settled.length > 0
          ? settled.reduce((sum, movement) => sum + absolute(movement.amount), 0n)
          : absolute(first.amount);
      return {
        id: `fiat:${key}`,
        type,
        kind,
        state,
        time: first.created.toISOString(),
        legs: [],
        fiatLegs: [{ currency: first.currency, amount: formatCents(amount), direction: DIRECTION[type] }],
        chainTxIds: [],
        dfxReference: first.orderId ?? first.transactionUid,
        movementIds: group.map((movement) => movement.id),
      };
    })
    .sort((a, b) => b.time.localeCompare(a.time) || a.id.localeCompare(b.id));
}

/** The movements of the merged DFX entries, by the order id or transaction uid that connects them, oldest first. */
export function fiatMovementsByReference(
  movements: readonly StoredFiatMovement[],
  mergedReferences: ReadonlySet<string>,
): Map<string, StoredFiatMovement[]> {
  const byReference = new Map<string, StoredFiatMovement[]>();
  for (const movement of [...movements].sort((a, b) => a.created.getTime() - b.created.getTime())) {
    const reference = [movement.orderId, movement.transactionUid].find(
      (value): value is string => value !== null && mergedReferences.has(value),
    );
    if (reference !== undefined) {
      byReference.set(reference, [...(byReference.get(reference) ?? []), movement]);
    }
  }
  return byReference;
}

function isMerged(movement: StoredFiatMovement, mergedReferences: ReadonlySet<string>): boolean {
  return (
    (movement.orderId !== null && mergedReferences.has(movement.orderId)) ||
    (movement.transactionUid !== null && mergedReferences.has(movement.transactionUid))
  );
}
