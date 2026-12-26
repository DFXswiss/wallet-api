import { createHash } from 'node:crypto';
import type { BitcoinSale } from '../../bitcoin/bitcoin-sale';
import type {
  AssetLeg,
  ChainTxRef,
  FiatLeg,
  HistoryChainTransaction,
  HistoryDetail,
  HistoryEntry,
  HistoryFee,
  HistoryKind,
  HistoryRate,
  HistoryState,
} from '../../dfx-history/history-entry';
import {
  FiatHistoryEntry,
  StoredFiatMovement,
  fiatHistoryEntries,
  fiatMovementView,
  fiatMovementsByReference,
  returnedAmounts,
} from '../../fiat/fiat-history';
import { formatCents } from '../../fiat/fiat-model';
import type { DfxRow } from './dfx-parser';

/** One chain transaction of the wallet account, summed over the account's addresses on one network. */
export type ChainTx = {
  networkId: string;
  txId: string;
  /** Satoshis received and sent by the account's addresses in this transaction. */
  received: bigint;
  sent: bigint;
  /** The fee of the whole transaction; the account may have paid only part of its inputs. */
  fee: bigint | null;
  /**
   * A transaction dropped from the mempool is not one of the account's any more: the sync service deletes its address
   * rows before it marks it `dropped` (HistoryStore reads none), so it leaves the history with the next match.
   */
  status: 'mempool' | 'confirmed';
  blockTime: Date | null;
  /** When the sync service last stored the transaction: the time of an unconfirmed one. */
  seenAt: Date;
  /**
   * The DFX sale the account named when it prepared this transaction (README.md "Sales": the `sale` of its outbox row),
   * or none: a payment of a sale is a sale from the first second, never a `send`.
   */
  sale?: BitcoinSale | null;
};

/** One row of `wallet_history_entry`. */
export type MatchedEntry = {
  id: string;
  kind: HistoryKind;
  state: HistoryState;
  time: Date;
  entry: HistoryEntry;
  detail: HistoryDetail;
  dfxUid: string | null;
};

/** The native coin of a network the wallet syncs; every synced network today is a Bitcoin network. */
export const NATIVE_SYMBOL = 'BTC';
const SATS_PER_COIN = 100_000_000n;

/** The state of a DFX business transaction from the DFX state. Unknown states count as processing. */
export function dfxState(state: string): HistoryState {
  switch (state) {
    case 'Completed':
      return 'completed';
    case 'Failed':
    case 'Stopped':
      return 'failed';
    case 'Returned':
      return 'returned';
    case 'Unassigned':
      return 'unassigned';
    case 'Created':
    case 'WaitingForPayment':
      return 'pending';
    default:
      return 'processing';
  }
}

const CHAIN_STATES: Readonly<Record<ChainTx['status'], HistoryState>> = {
  mempool: 'pending',
  confirmed: 'completed',
};

/** Satoshis as a decimal coin amount without trailing zeros. */
export function coinAmount(sats: bigint): string {
  const negative = sats < 0n;
  const value = negative ? -sats : sats;
  const whole = value / SATS_PER_COIN;
  const fraction = (value % SATS_PER_COIN).toString().padStart(8, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** Positive when the string is a decimal amount above zero. */
function positive(amount: string | null): amount is string {
  return amount !== null && Number(amount) > 0;
}

const assetId = (network: string, symbol: string) => `${network}:${symbol}`;
const chainKey = (networkId: string, txId: string) => `${networkId}:${txId.toLowerCase()}`;

/** The unit of the input of a DFX transaction: its currency for a buy or a deposit, else its asset id. */
function inputUnit(row: DfxRow): { currency?: string; assetId?: string } | null {
  if (row.inputAsset === null) {
    return null;
  }
  if (row.kind === 'buy' || row.kind === 'deposit' || row.inputNetwork === null) {
    return { currency: row.inputAsset };
  }
  return { assetId: assetId(row.inputNetwork, row.inputAsset) };
}

function outputUnit(row: DfxRow): { currency?: string; assetId?: string } | null {
  if (row.outputAsset === null) {
    return null;
  }
  if (row.kind === 'sell' || row.outputNetwork === null) {
    return { currency: row.outputAsset };
  }
  return { assetId: assetId(row.outputNetwork, row.outputAsset) };
}

function unitName(unit: { currency?: string; assetId?: string }): string {
  return (unit.assetId ?? unit.currency) as string;
}

function leg(
  unit: { currency?: string; assetId?: string } | null,
  amount: string | null,
  direction: 'in' | 'out',
  legs: AssetLeg[],
  fiatLegs: FiatLeg[],
): void {
  if (unit === null || !positive(amount)) {
    return;
  }
  if (unit.assetId !== undefined) {
    legs.push({ assetId: unit.assetId, amount, direction });
  } else {
    fiatLegs.push({ currency: unit.currency as string, amount, direction });
  }
}

const PAYMENT_METHODS: Readonly<Record<string, HistoryDetail['paymentMethod']>> = {
  Bank: 'bank',
  Instant: 'instant',
  Card: 'card',
  Crypto: 'crypto',
};

function paymentMethod(row: DfxRow): HistoryDetail['paymentMethod'] {
  if (row.kind === 'swap' || row.kind === 'referral') {
    return 'crypto';
  }
  const method = row.kind === 'sell' ? row.outputPaymentMethod : row.inputPaymentMethod;
  return (method !== null && PAYMENT_METHODS[method]) || null;
}

/**
 * The network fee the account paid: the fee of the transaction when the account's own outflow exceeds it (it funded the
 * transaction and sent something besides) or when only the fee left the account (`self`), else none. A spend of which
 * the account owns only part of the inputs (a wallet that asked for some of its addresses only, or an address another
 * account owns) gives no share of the fee, which is unknown, so the amount sent stays positive: the whole outflow.
 */
function paidFee(tx: ChainTx): bigint {
  if (tx.fee === null || tx.fee <= 0n) {
    return 0n;
  }
  const outflow = tx.sent - tx.received;
  return outflow > tx.fee || (outflow === tx.fee && tx.received > 0n) ? tx.fee : 0n;
}

function chainView(tx: ChainTx): HistoryChainTransaction {
  const net = tx.received - tx.sent;
  const self = isSelf(tx);
  return {
    networkId: tx.networkId,
    txId: tx.txId,
    direction: self ? 'self' : net >= 0n ? 'in' : 'out',
    assetId: assetId(tx.networkId, NATIVE_SYMBOL),
    amount: coinAmount(self ? 0n : net >= 0n ? net : -net - paidFee(tx)),
    synced: true,
    confirmed: tx.status === 'confirmed',
    blockTime: tx.blockTime?.toISOString() ?? null,
  };
}

/**
 * Every satoshi the account sent came back to it, except the fee or exactly all of it: a transfer between its own
 * addresses. With nothing net leaving the account (another party paid the fee of a spend of partly owned inputs), it is
 * a `self` without a fee, never a `receive` of nothing.
 */
function isSelf(tx: ChainTx): boolean {
  if (tx.sent === 0n || tx.received === 0n) {
    return false;
  }
  const net = tx.received - tx.sent;
  return net === 0n || (tx.fee !== null && net === -tx.fee);
}

function networkFee(tx: ChainTx): HistoryFee[] {
  const fee = paidFee(tx);
  return fee > 0n ? [{ kind: 'network', amount: coinAmount(fee), assetId: assetId(tx.networkId, NATIVE_SYMBOL) }] : [];
}

/** The chain transactions a DFX transaction names: its pay-in, its payout, and its chargeback. */
function dfxReferences(row: DfxRow): { ref: ChainTxRef; amount: string | null; unit: string | null; out: boolean }[] {
  const refs: { ref: ChainTxRef; amount: string | null; unit: string | null; out: boolean }[] = [];
  const add = (
    network: string | null,
    txId: string | null,
    amount: string | null,
    symbol: string | null,
    out: boolean,
  ) => {
    if (network !== null && txId !== null) {
      refs.push({
        ref: { networkId: network, txId },
        amount,
        unit: symbol === null ? null : assetId(network, symbol),
        out,
      });
    }
  };
  if (row.kind !== 'buy' && row.kind !== 'deposit') {
    add(row.inputNetwork, row.inputTxId, row.inputAmount, row.inputAsset, true);
  }
  if (row.kind !== 'sell') {
    add(row.outputNetwork, row.outputTxId, row.outputAmount, row.outputAsset, false);
  }
  // A crypto chargeback goes back on the network it came from.
  if (row.kind !== 'buy' && row.kind !== 'deposit') {
    add(row.inputNetwork, row.chargebackTxId, row.chargebackAmount, row.chargebackAsset, false);
  }
  return refs;
}

/** Satoshis of a positive decimal coin amount with at most 8 fraction digits, else null. */
function sats(amount: string | null): bigint | null {
  const match = amount === null ? null : /^(\d+)(?:\.(\d{1,8}))?$/.exec(amount);
  const value = match ? BigInt(match[1]) * SATS_PER_COIN + BigInt((match[2] ?? '').padEnd(8, '0')) : 0n;
  return value > 0n ? value : null;
}

const seen = (tx: ChainTx) => (tx.blockTime ?? tx.seenAt).getTime();

/**
 * Payouts that reached the wallet before DFX named them. The wallet stores an incoming transaction within seconds, DFX
 * names it in a later sync of the link; meanwhile it must not count twice. The open business transactions (buys, swaps
 * and referral rewards being paid out or completed, with a native-coin payout not named yet) are taken oldest first,
 * the incoming chain transactions that no DFX transaction names earliest first, so the result never depends on the
 * order of the stored rows:
 *
 * 1. A transaction on the payout network, seen at or after the business transaction was created, with exactly its
 *    amount, is its payout.
 * 2. A remaining transaction that pays exactly the oldest remaining business transactions on its network created up to
 *    it (their amounts add up to its amount) is the payout of each of them: one payout of several buys.
 */
function unnamedPayouts(chain: ReadonlyMap<string, ChainTx>, rows: readonly DfxRow[]): Map<string, ChainTx> {
  const named = new Set(rows.flatMap((row) => dfxReferences(row).map(({ ref }) => chainKey(ref.networkId, ref.txId))));
  const candidates = [...chain]
    .filter(([key, tx]) => !named.has(key) && tx.received > tx.sent)
    .sort(([keyA, a], [keyB, b]) => seen(a) - seen(b) || keyA.localeCompare(keyB));
  const amounts = new Map(rows.map((row) => [row.uid, sats(row.outputAmount)]));
  const open = rows
    .filter(
      (row) =>
        row.kind !== 'sell' &&
        row.kind !== 'deposit' &&
        row.outputTxId === null &&
        row.outputAsset === NATIVE_SYMBOL &&
        amounts.get(row.uid) !== null &&
        ['processing', 'completed'].includes(dfxState(row.state)),
    )
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.uid.localeCompare(b.uid));
  const payouts = new Map<string, ChainTx>();
  const taken = new Set<string>();
  for (const row of open) {
    const found = candidates.find(
      ([key, tx]) =>
        !taken.has(key) &&
        tx.networkId === row.outputNetwork &&
        tx.received - tx.sent === amounts.get(row.uid) &&
        seen(tx) >= row.createdAt.getTime(),
    );
    if (found) {
      taken.add(found[0]);
      payouts.set(row.uid, found[1]);
    }
  }
  for (const [key, tx] of candidates) {
    if (taken.has(key)) {
      continue;
    }
    const batch: DfxRow[] = [];
    let sum = 0n;
    for (const row of open) {
      if (payouts.has(row.uid) || row.outputNetwork !== tx.networkId || row.createdAt.getTime() > seen(tx)) {
        continue;
      }
      batch.push(row);
      sum += amounts.get(row.uid) as bigint;
      if (sum >= tx.received - tx.sent) {
        break;
      }
    }
    if (sum === tx.received - tx.sent) {
      taken.add(key);
      batch.forEach((row) => payouts.set(row.uid, tx));
    }
  }
  return payouts;
}

/** The satoshis a transaction of the account paid away: its outflow without the network fee the account paid. */
function paidAway(tx: ChainTx): bigint {
  return tx.sent - tx.received - paidFee(tx);
}

/**
 * Pay-ins of sales the wallet paid (README.md "Sales") that DFX lists without naming them yet. The wallet names the
 * sale when it pays it, DFX names the chain transaction in a later sync of the link; meanwhile the two must make one
 * entry, not a sale of the wallet next to a sale of DFX. The open sells of DFX (a native-coin input on a network, no
 * pay-in named, not failed or returned) are taken oldest first, the sale payments of the wallet that no DFX transaction
 * names earliest first: a payment on the input network that paid away exactly the input amount is the pay-in of that
 * sell.
 */
function unnamedPayIns(chain: ReadonlyMap<string, ChainTx>, rows: readonly DfxRow[]): Map<string, ChainTx> {
  const named = new Set(rows.flatMap((row) => dfxReferences(row).map(({ ref }) => chainKey(ref.networkId, ref.txId))));
  const candidates = [...chain]
    .filter(([key, tx]) => !named.has(key) && tx.sale && !isSelf(tx) && tx.sent > tx.received)
    .sort(([keyA, a], [keyB, b]) => seen(a) - seen(b) || keyA.localeCompare(keyB));
  const open = rows
    .filter(
      (row) =>
        row.kind === 'sell' &&
        row.inputTxId === null &&
        row.inputNetwork !== null &&
        row.inputAsset === NATIVE_SYMBOL &&
        sats(row.inputAmount) !== null &&
        !['failed', 'returned'].includes(dfxState(row.state)),
    )
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.uid.localeCompare(b.uid));
  const payIns = new Map<string, ChainTx>();
  const taken = new Set<string>();
  for (const row of open) {
    const found = candidates.find(
      ([key, tx]) => !taken.has(key) && tx.networkId === row.inputNetwork && paidAway(tx) === sats(row.inputAmount),
    );
    if (found) {
      taken.add(found[0]);
      payIns.set(row.uid, found[1]);
    }
  }
  return payIns;
}

function dfxEntry(
  row: DfxRow,
  chain: ReadonlyMap<string, ChainTx>,
  used: Set<string>,
  payout: ChainTx | undefined,
  payIn?: ChainTx,
): MatchedEntry {
  const state = dfxState(row.state);
  const legs: AssetLeg[] = [];
  const fiatLegs: FiatLeg[] = [];
  const input = inputUnit(row);
  const output = outputUnit(row);
  if (row.kind === 'deposit') {
    leg(input, row.inputAmount, 'in', legs, fiatLegs);
  } else if (row.kind === 'referral') {
    leg(output, row.outputAmount, 'in', legs, fiatLegs);
  } else {
    // The crypto pay-in of a sell or a swap counts once DFX names its chain transaction, or once the wallet's own payment
    // of that sale is found (`payIn`, {@link unnamedPayIns}). Before that, the wallet's payment (if it was sent) is an
    // entry of its own (a `sell` when the wallet named the sale, else a `send`), so the amount is never shown twice, and
    // a request that was never paid shows no coins leaving.
    if (input?.assetId === undefined || row.inputTxId !== null || payIn !== undefined) {
      leg(input, row.inputAmount, 'out', legs, fiatLegs);
    }
    // Nothing arrives from a business transaction that failed or went back; its chargeback is what comes back.
    if (state !== 'failed' && state !== 'returned') {
      leg(output, row.outputAmount, 'in', legs, fiatLegs);
    }
  }
  // What went back: to the user's bank account for a buy, to the sender for a deposit (it leaves the DFX account), to
  // the wallet for a sell or a swap.
  if (row.chargebackAsset !== null && state === 'returned') {
    const unit = row.kind === 'buy' || row.kind === 'deposit' ? { currency: row.chargebackAsset } : input;
    leg(unit, row.chargebackAmount, row.kind === 'deposit' ? 'out' : 'in', legs, fiatLegs);
  }

  const chainTransactions: HistoryChainTransaction[] = [];
  const fees: HistoryFee[] = [];
  const references = dfxReferences(row);
  if (payIn !== undefined) {
    references.unshift({ ref: { networkId: payIn.networkId, txId: payIn.txId }, amount: null, unit: null, out: true });
  }
  if (payout !== undefined) {
    references.push({ ref: { networkId: payout.networkId, txId: payout.txId }, amount: null, unit: null, out: false });
  }
  // The sale the wallet named for its pay-in of a sell (README.md "Sales"): its payout account goes into the detail.
  let sale: BitcoinSale | undefined;
  for (const reference of references) {
    const key = chainKey(reference.ref.networkId, reference.ref.txId);
    const tx = chain.get(key);
    if (chainTransactions.some((known) => chainKey(known.networkId, known.txId) === key)) {
      continue;
    }
    if (tx) {
      if (row.kind === 'sell' && reference.out && tx.sale && sale === undefined) {
        sale = tx.sale;
      }
      used.add(key);
      chainTransactions.push(chainView(tx));
      fees.push(...networkFee(tx));
    } else {
      chainTransactions.push({
        ...reference.ref,
        direction: reference.out ? 'out' : 'in',
        assetId: reference.unit ?? assetId(reference.ref.networkId, '?'),
        amount: reference.amount,
        synced: false,
        confirmed: false,
        blockTime: null,
      });
    }
  }

  const feeUnit = input ?? {};
  for (const [kind, key] of [
    ['dfx', 'dfx'],
    ['payoutNetwork', 'network'],
    ['bank', 'bank'],
    ['platform', 'platform'],
  ] as const) {
    const fee = row.fees?.[key] ?? null;
    if (positive(fee)) {
      fees.push({ kind, amount: fee, ...feeUnit });
    }
  }

  const rates: HistoryRate[] = [];
  if (input !== null && output !== null) {
    if (positive(row.exchangeRate)) {
      rates.push({ from: unitName(input), to: unitName(output), rate: row.exchangeRate, kind: 'exchange' });
    }
    if (positive(row.rate)) {
      rates.push({ from: unitName(input), to: unitName(output), rate: row.rate, kind: 'final' });
    }
  }

  const confirmedTimes = chainTransactions
    .map((tx) => tx.blockTime)
    .filter((time): time is string => time !== null)
    .sort();
  const completed =
    state === 'completed'
      ? (row.outputDate?.toISOString() ?? confirmedTimes[confirmedTimes.length - 1] ?? null)
      : state === 'returned'
        ? (row.chargebackDate?.toISOString() ?? null)
        : null;
  const updated = [row.createdAt, row.outputDate, row.chargebackDate]
    .filter((time): time is Date => time !== null)
    .reduce((latest, time) => (time > latest ? time : latest));
  const id = `d-${row.uid}`;
  return {
    id,
    kind: row.kind,
    state,
    time: row.createdAt,
    dfxUid: row.uid,
    entry: {
      id,
      kind: row.kind,
      state,
      time: row.createdAt.toISOString(),
      legs,
      fiatLegs,
      chainTxIds: chainTransactions.map(({ networkId, txId }) => ({ networkId, txId })),
      dfxReference: row.uid,
    },
    detail: {
      fees,
      rates,
      paymentMethod: paymentMethod(row),
      times: { created: row.createdAt.toISOString(), updated: updated.toISOString(), completed },
      chainTransactions,
      dfx: { uid: row.uid, state: row.state, reason: row.reason },
      ...(sale ? { payoutAccount: sale.payoutAccount } : {}),
    },
  };
}

/**
 * A payment of a DFX sale the wallet named (README.md "Sales") that no DFX transaction names yet: a `sell` from the
 * first second, never a `send`. Its legs are the coins it paid away and the proceeds DFX quoted, marked `estimated`
 * until DFX processes the sale (then the DFX entry, with DFX's amounts and state, takes the transaction); its state is
 * `pending` while the transaction waits for a block and `processing` once it is in one (DFX has not processed it yet).
 * It keeps the id of the chain transaction, so the payment's history id stays the same until DFX names it.
 */
function saleEntry(tx: ChainTx, sale: BitcoinSale): MatchedEntry {
  const view = chainView(tx);
  const state: HistoryState = tx.status === 'confirmed' ? 'processing' : 'pending';
  const time = tx.blockTime ?? tx.seenAt;
  const id = `c-${tx.networkId}-${tx.txId}`;
  return {
    id,
    kind: 'sell',
    state,
    time,
    dfxUid: null,
    entry: {
      id,
      kind: 'sell',
      state,
      time: time.toISOString(),
      legs: [{ assetId: view.assetId, amount: view.amount as string, direction: 'out' }],
      fiatLegs: [{ currency: sale.currency, amount: sale.amount, direction: 'in', estimated: true }],
      chainTxIds: [{ networkId: tx.networkId, txId: tx.txId }],
      dfxReference: null,
    },
    detail: {
      fees: networkFee(tx),
      rates: [],
      paymentMethod: 'bank',
      times: { created: time.toISOString(), updated: tx.seenAt.toISOString(), completed: null },
      chainTransactions: [view],
      dfx: null,
      payoutAccount: sale.payoutAccount,
    },
  };
}

function chainEntry(tx: ChainTx): MatchedEntry {
  const view = chainView(tx);
  if (tx.sale && view.direction === 'out') {
    return saleEntry(tx, tx.sale);
  }
  const kind: HistoryKind = view.direction === 'self' ? 'self' : view.direction === 'in' ? 'receive' : 'send';
  const state = CHAIN_STATES[tx.status];
  const time = tx.blockTime ?? tx.seenAt;
  const legs: AssetLeg[] =
    kind === 'self'
      ? []
      : [{ assetId: view.assetId, amount: view.amount as string, direction: view.direction as 'in' | 'out' }];
  const id = `c-${tx.networkId}-${tx.txId}`;
  return {
    id,
    kind,
    state,
    time,
    dfxUid: null,
    entry: {
      id,
      kind,
      state,
      time: time.toISOString(),
      legs,
      fiatLegs: [],
      chainTxIds: [{ networkId: tx.networkId, txId: tx.txId }],
      dfxReference: null,
    },
    detail: {
      fees: networkFee(tx),
      rates: [],
      paymentMethod: null,
      times: {
        created: time.toISOString(),
        updated: tx.seenAt.toISOString(),
        completed: tx.status === 'confirmed' ? (tx.blockTime?.toISOString() ?? null) : null,
      },
      chainTransactions: [view],
      dfx: null,
    },
  };
}

/**
 * The id of an entry of the fiat balance: `f-` and the SHA-256 of its group key (`fiat:<key>` of `fiatHistoryEntries`,
 * which names the order or the single movement) in base64url, so it is the same in every match and fits the ids of
 * `wallet_history_entry` (`<letter>-` and up to 200 of `[A-Za-z0-9_-]`).
 */
export function fiatEntryId(key: string): string {
  return `f-${createHash('sha256').update(key).digest('base64url')}`;
}

const FIAT_PAYMENT_METHODS: Readonly<Record<FiatHistoryEntry['kind'], HistoryDetail['paymentMethod']>> = {
  deposit: 'bank',
  payout: 'bank',
  buy: null,
  sell: null,
};

/**
 * The row of an entry of the fiat balance (`fiatHistoryEntries`): its legs are the fiat leg only (a buy's crypto
 * arrives as a chain transaction of its own, a sale's crypto left as one), no fees or rates, the payment method `bank`
 * for a deposit and a payout, its times from its first and last movement (completed with the last one once it is
 * `completed` or `returned`), and its movements in the detail.
 */
function fiatEntry(fiat: FiatHistoryEntry, movements: ReadonlyMap<string, StoredFiatMovement>): MatchedEntry {
  const own = fiat.movementIds.map((id) => movements.get(id) as StoredFiatMovement);
  const created = own[0].created.toISOString();
  const updated = own[own.length - 1].created.toISOString();
  const id = fiatEntryId(fiat.id);
  return {
    id,
    kind: fiat.kind,
    state: fiat.state,
    time: own[0].created,
    dfxUid: null,
    entry: {
      id,
      kind: fiat.kind,
      state: fiat.state,
      time: fiat.time,
      legs: [],
      fiatLegs: fiat.fiatLegs,
      chainTxIds: [],
      dfxReference: fiat.dfxReference,
    },
    detail: {
      fees: [],
      rates: [],
      paymentMethod: FIAT_PAYMENT_METHODS[fiat.kind],
      times: {
        created,
        updated,
        completed: fiat.state === 'completed' || fiat.state === 'returned' ? updated : null,
      },
      chainTransactions: [],
      dfx: null,
      fiatMovements: own.map(fiatMovementView),
    },
  };
}

/**
 * A failed or returned DFX business transaction paid from the fiat balance shows what came back to the balance: an
 * `in` leg of the released or returned amount of its movements, per currency, unless the entry has an `in` leg of that
 * currency already (a chargeback DFX reports), so nothing comes back twice.
 */
function addReturned(entry: MatchedEntry, movements: readonly StoredFiatMovement[]): void {
  for (const [currency, amount] of returnedAmounts(movements)) {
    if (!entry.entry.fiatLegs.some((leg) => leg.direction === 'in' && leg.currency === currency)) {
      entry.entry.fiatLegs.push({ currency, amount: formatCents(amount), direction: 'in' });
    }
  }
}

const EVM_ADDRESS = /^0x[0-9a-f]{40}$/i;
const BECH32_ADDRESS = /^[a-z]{1,83}1[02-9ac-hj-np-z]{6,}$/;

/**
 * The form in which two addresses are compared, by the rules of their chain: an EVM address in hex (`0x` and 40 hex
 * digits) without letter case, because its checksum is only the case of its letters; a bech32 or bech32m address
 * (Bitcoin `bc1…`, `tb1…`, `bcrt1…`, Spark) in lower case when it is all lower or all upper case, the two forms BIP-173
 * allows; every other address (base58, Monero, …) exactly as it is, because there the case is part of the address.
 */
export function addressKey(address: string): string {
  const trimmed = address.trim();
  if (EVM_ADDRESS.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const lower = trimmed.toLowerCase();
  if ((trimmed === lower || trimmed === trimmed.toUpperCase()) && BECH32_ADDRESS.test(lower)) {
    return lower;
  }
  return trimmed;
}

/**
 * The DFX rows of the wallet account: a row whose crypto input came from one of the account's `addresses` or whose
 * crypto output went to one of them (`inputAddress`, `outputAddress`, compared by {@link addressKey}), or that names one
 * of the account's chain transactions (its pay-in, its payout or its chargeback). A DFX account may serve several
 * wallets and addresses (another wallet, another asset such as XMR, an address outside the DFX Wallet); their business
 * transactions are none of this account's and are left out. A row without either address (a bank deposit, a row stored
 * before the addresses were, until the next sync of the link stores them) that names none of the account's chain
 * transactions is left out as well: a row is shown only when it provably belongs to the wallet.
 *
 * One exception keeps the fiat balance whole: the fiat balance belongs to the account's own DFX link, so a row on no
 * blockchain at all (neither `inputNetwork` nor `outputNetwork`: a bank deposit to the balance, for example) that a
 * movement of the account's fiat balance names (as order id or transaction uid, `fiatMovements`) is the wallet's too.
 * A row with a crypto side (a buy of XMR paid from the balance) still needs an address or a chain transaction of the
 * wallet.
 */
export function ownDfxRows(
  dfxRows: readonly DfxRow[],
  chainTxs: readonly ChainTx[],
  addresses: readonly string[],
  fiatMovements: readonly StoredFiatMovement[] = [],
): DfxRow[] {
  const own = new Set(addresses.map(addressKey));
  const chain = new Set(chainTxs.map((tx) => chainKey(tx.networkId, tx.txId)));
  const named = new Set(
    fiatMovements.flatMap((movement) =>
      [movement.orderId, movement.transactionUid].filter((uid): uid is string => uid !== null),
    ),
  );
  return dfxRows.filter(
    (row) =>
      [row.inputAddress, row.outputAddress].some((field) => listedAddresses(field).some((one) => own.has(one))) ||
      dfxReferences(row).some(({ ref }) => chain.has(chainKey(ref.networkId, ref.txId))) ||
      (row.inputNetwork === null && row.outputNetwork === null && named.has(row.uid)),
  );
}

/** The addresses of an address field, by {@link addressKey}: DFX may list several senders, separated by commas. */
function listedAddresses(field: string | null): string[] {
  return field === null
    ? []
    : field
        .split(/[,;\s]+/)
        .filter((one) => one !== '')
        .map(addressKey);
}

/**
 * The merged history of one wallet account: one entry per DFX business transaction, carrying every chain transaction
 * of the wallet it names (its pay-in, its payout, its chargeback), and one entry per chain transaction that no DFX
 * business transaction names. A chain transaction is never counted twice: once a DFX transaction names it, it has no
 * entry of its own, and its amount counts in the DFX entry's legs only (several DFX transactions paid out in one chain
 * transaction each name it). The DFX amounts are the amounts of the business transaction; the wallet's chain amount of
 * each named transaction is in the detail.
 *
 * `fiatMovements` are the movements of the fiat balances of the account's active DFX link (empty while the fiat
 * balances are off). An order (its movements with one order id) of which a movement names the uid of one of the DFX
 * rows, as order id or transaction uid, belongs as a whole to that business transaction: it adds no entry and no
 * amount, and the DFX entry lists its movements in its detail (`fiatMovements`); a movement that names a uid itself
 * goes to that entry. A failed or returned DFX entry also shows what of its movements came back
 * ({@link addReturned}). The other movements are entries of
 * their own (`fiatHistoryEntries`): a deposit, a buy from the balance, a sale into the
 * balance, a payout, one per order. An entry without movements has no `fiatMovements` in its detail.
 *
 * Only the DFX rows of the wallet count ({@link ownDfxRows}: of the account's `addresses` or chain transactions, or a
 * row on no blockchain that a movement of its fiat balance names); the others make no entry, and the movements of the
 * fiat balance that belong to them make none either (they are business transactions of another wallet).
 *
 * `sparkPayments` are the payments of the account's Spark wallet (empty while the spark family is off): each is an
 * entry of its own ({@link sparkEntry}), so Lightning and Spark payments are in the same list as everything else, in
 * time order. No DFX business transaction names one today, so none is merged into a DFX entry.
 */
export function matchHistory(
  chainTxs: readonly ChainTx[],
  allDfxRows: readonly DfxRow[],
  fiatMovements: readonly StoredFiatMovement[],
  addresses: readonly string[],
  sparkPayments: readonly StoredSparkPayment[] = [],
): MatchedEntry[] {
  const chain = new Map(chainTxs.map((tx) => [chainKey(tx.networkId, tx.txId), tx]));
  const used = new Set<string>();
  const dfxRows = ownDfxRows(allDfxRows, chainTxs, addresses, fiatMovements);
  const payouts = unnamedPayouts(chain, dfxRows);
  const payIns = unnamedPayIns(chain, dfxRows);
  const merged = new Set(allDfxRows.map((row) => row.uid));
  const byReference = fiatMovementsByReference(fiatMovements, merged);
  const entries = dfxRows.map((row) => {
    const entry = dfxEntry(row, chain, used, payouts.get(row.uid), payIns.get(row.uid));
    const movements = byReference.get(row.uid);
    if (movements !== undefined) {
      entry.detail.fiatMovements = movements.map(fiatMovementView);
      if (entry.state === 'failed' || entry.state === 'returned') {
        addReturned(entry, movements);
      }
    }
    return entry;
  });
  for (const [key, tx] of chain) {
    if (!used.has(key)) {
      entries.push(chainEntry(tx));
    }
  }
  const byId = new Map(fiatMovements.map((movement) => [movement.id, movement]));
  for (const fiat of fiatHistoryEntries(fiatMovements, merged)) {
    entries.push(fiatEntry(fiat, byId));
  }
  for (const payment of sparkPayments) {
    entries.push(sparkEntry(payment));
  }
  return entries.sort((a, b) => b.time.getTime() - a.time.getTime() || (a.id < b.id ? 1 : -1));
}

/**
 * One payment of the account's Spark wallet as the sync service stored it (`spark_payment`), with what the account's
 * send that made it names (README.md, "Spark payments"): a Lightning payment (`lightning`, over a BOLT11 invoice) or a
 * transfer between Spark wallets (`spark`). Amount and fee in sats.
 */
export type StoredSparkPayment = {
  id: string;
  direction: 'send' | 'receive';
  method: 'lightning' | 'spark';
  status: 'pending' | 'completed' | 'failed';
  amountSats: bigint;
  feeSats: bigint;
  paidAt: Date;
  updatedAt: Date;
  invoice: string | null;
  address: string | null;
  description: string | null;
};

/** The asset of the Spark wallet in the registry (src/assets): BTC on the network `Spark`. */
export const SPARK_ASSET_ID = assetId('Spark', NATIVE_SYMBOL);

const SPARK_STATES: Readonly<Record<StoredSparkPayment['status'], HistoryState>> = {
  pending: 'pending',
  completed: 'completed',
  failed: 'failed',
};

/** The id of an entry of a Spark payment: `s-` and the SHA-256 of the payment's id in base64url (any id fits). */
export function sparkEntryId(paymentId: string): string {
  return `s-${createHash('sha256').update(paymentId).digest('base64url')}`;
}

/**
 * The entry of a payment of the Spark wallet: a `receive` or a `send` of BTC on `Spark` with its amount, its fee as the
 * wallet's network fee (a send only), at the time of the payment. A failed payment moved nothing, so it shows no leg
 * and no fee, as every failed entry shows only what moved. No chain transaction belongs to it: the detail names the
 * payment instead (`spark`).
 */
function sparkEntry(payment: StoredSparkPayment): MatchedEntry {
  const kind: HistoryKind = payment.direction === 'send' ? 'send' : 'receive';
  const state = SPARK_STATES[payment.status];
  const moved = state !== 'failed';
  const legs: AssetLeg[] =
    moved && payment.amountSats > 0n
      ? [{ assetId: SPARK_ASSET_ID, amount: coinAmount(payment.amountSats), direction: kind === 'send' ? 'out' : 'in' }]
      : [];
  const fees: HistoryFee[] =
    moved && kind === 'send' && payment.feeSats > 0n
      ? [{ kind: 'network', amount: coinAmount(payment.feeSats), assetId: SPARK_ASSET_ID }]
      : [];
  const id = sparkEntryId(payment.id);
  const time = payment.paidAt.toISOString();
  return {
    id,
    kind,
    state,
    time: payment.paidAt,
    dfxUid: null,
    entry: { id, kind, state, time, legs, fiatLegs: [], chainTxIds: [], dfxReference: null },
    detail: {
      fees,
      rates: [],
      paymentMethod: null,
      times: {
        created: time,
        updated: payment.updatedAt.toISOString(),
        completed: state === 'completed' ? time : null,
      },
      chainTransactions: [],
      dfx: null,
      spark: {
        paymentId: payment.id,
        method: payment.method,
        invoice: payment.invoice,
        address: payment.address,
        description: payment.description,
      },
    },
  };
}

/** A fingerprint of the entries; the stored rows are replaced only when it changes. */
export function fingerprint(entries: readonly MatchedEntry[]): string {
  return createHash('sha256')
    .update(JSON.stringify(entries.map(({ entry, detail }) => [entry, detail])))
    .digest('hex');
}
