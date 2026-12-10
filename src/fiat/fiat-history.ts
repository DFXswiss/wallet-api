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

/** The movements that bring the money of an order back to the balance: a released buy, a returned payout. */
const RETURNING: ReadonlySet<FiatMovementType> = new Set<FiatMovementType>([
  'BuyReservationReleased',
  'PayoutReturned',
]);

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
 * remainder follows. The `out` leg carries the settled amount once there is one (a partly settled buy shows what was
 * bought), else the reserved amount. A `failed` buy (its reservation released) and a `returned` payout also show what
 * came back to the balance: an `in` leg of the released or returned amount, so they never show only money leaving.
 *
 * An order that the history already shows as a DFX business transaction keeps that merged entry: when any movement of
 * the order (same `orderId`) has an order id or transaction uid in `mergedReferences`, all its movements make no entry
 * here, and the history shows them in the detail of that entry ({@link fiatMovementsByReference}).
 */
export function fiatHistoryEntries(
  movements: readonly StoredFiatMovement[],
  mergedReferences: ReadonlySet<string>,
): FiatHistoryEntry[] {
  const groups = new Map<string, StoredFiatMovement[]>();
  const merged = mergedReference(movements, mergedReferences);
  for (const movement of byTime(movements)) {
    if (merged(movement) !== undefined) {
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
      const fiatLegs: FiatHistoryEntry['fiatLegs'] = [
        { currency: first.currency, amount: formatCents(amount), direction: DIRECTION[type] },
      ];
      if (state === 'failed' || state === 'returned') {
        // The last movement is the release or the return (the state says so): what came back to the balance.
        const back = group
          .filter((movement) => RETURNING.has(movement.type))
          .reduce((sum, movement) => sum + absolute(movement.amount), 0n);
        fiatLegs.push({ currency: first.currency, amount: formatCents(back), direction: 'in' });
      }
      return {
        id: `fiat:${key}`,
        type,
        kind,
        state,
        time: first.created.toISOString(),
        legs: [],
        fiatLegs,
        chainTxIds: [],
        dfxReference: first.orderId ?? first.transactionUid,
        movementIds: group.map((movement) => movement.id),
      };
    })
    .sort((a, b) => b.time.localeCompare(a.time) || a.id.localeCompare(b.id));
}

/**
 * The movements of the merged DFX entries, by the DFX uid that connects them, oldest first. An order goes as a whole
 * (every movement with its `orderId`) to the DFX uid that one of its movements names, as order id or transaction uid.
 */
export function fiatMovementsByReference(
  movements: readonly StoredFiatMovement[],
  mergedReferences: ReadonlySet<string>,
): Map<string, StoredFiatMovement[]> {
  const byReference = new Map<string, StoredFiatMovement[]>();
  const merged = mergedReference(movements, mergedReferences);
  for (const movement of byTime(movements)) {
    const reference = merged(movement);
    if (reference !== undefined) {
      byReference.set(reference, [...(byReference.get(reference) ?? []), movement]);
    }
  }
  return byReference;
}

const byTime = (movements: readonly StoredFiatMovement[]) =>
  [...movements].sort((a, b) => a.created.getTime() - b.created.getTime());

/** The DFX uid a uid set holds of a movement: its order id first, then its transaction uid. */
function ownReference(movement: StoredFiatMovement, mergedReferences: ReadonlySet<string>): string | undefined {
  return [movement.orderId, movement.transactionUid].find(
    (value): value is string => value !== null && mergedReferences.has(value),
  );
}

/**
 * The DFX uid each movement belongs to, decided per order: a movement of an order (`orderId`) takes the uid that the
 * oldest movement of that order naming one names, so one order is never split into a merged and an own entry; a
 * movement without an order takes its own.
 */
function mergedReference(
  movements: readonly StoredFiatMovement[],
  mergedReferences: ReadonlySet<string>,
): (movement: StoredFiatMovement) => string | undefined {
  const byOrder = new Map<string, string>();
  for (const movement of byTime(movements)) {
    const reference = ownReference(movement, mergedReferences);
    if (movement.orderId !== null && reference !== undefined && !byOrder.has(movement.orderId)) {
      byOrder.set(movement.orderId, reference);
    }
  }
  return (movement) =>
    movement.orderId === null ? ownReference(movement, mergedReferences) : byOrder.get(movement.orderId);
}
