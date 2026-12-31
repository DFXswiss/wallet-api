import { createHash } from 'node:crypto';
import { decodeSparkAddress } from '../../addresses/spark-address';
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
import type { PaymentSwap } from '../../swap/payment-swap';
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
  /**
   * The swap through DFX whose deposit this transaction pays (README.md "Swap": the `swap` of its outbox row), or none;
   * read only while the feature `dfxSwap` is on. A payment of a swap is a swap from the first second, never a `send`.
   */
  swap?: PaymentSwap | null;
  /**
   * The txids of the other versions of this payment of a swap in the outbox: the payment a speed-up replaced and its
   * other speed-ups, never a cancellation; read like `swap`.
   */
  versions?: readonly string[];
};

/**
 * One row of `wallet_history_entry`. `joined`: the ids the entries of the payments of the Spark wallet had before they
 * became part of this swap ({@link sparkEntryId}), stored with the history with the swaps, so an id the app holds still
 * finds the entry.
 */
export type MatchedEntry = {
  id: string;
  kind: HistoryKind;
  state: HistoryState;
  time: Date;
  entry: HistoryEntry;
  detail: HistoryDetail;
  dfxUid: string | null;
  joined?: string[];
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

/**
 * What the customer receives from a swap DFX has not named an amount for yet: the amount DFX estimated for the order,
 * marked `estimated`.
 */
const estimatedLeg = (swap: PaymentSwap): AssetLeg => ({
  assetId: swap.targetAssetId,
  amount: swap.targetAmount,
  direction: 'in',
  estimated: true,
});

/**
 * An entry of a payment of a swap (README.md "Swap") that no DFX transaction names yet, made of the entry the payment
 * would have without it (`send`): a `swap` with the same id, its coins going out and the estimated amount coming in,
 * `pending` while the payment is open and `processing` once it is done, because DFX has not processed it yet. A failed
 * payment moved nothing: it stays `failed` without legs.
 */
function swapEntry(send: MatchedEntry, swap: PaymentSwap): MatchedEntry {
  const kind: HistoryKind = 'swap';
  const state: HistoryState = send.state === 'completed' ? 'processing' : send.state;
  const legs = state === 'failed' ? [] : [...send.entry.legs, estimatedLeg(swap)];
  return {
    ...send,
    kind,
    state,
    entry: { ...send.entry, kind, state, legs },
    detail: { ...send.detail, paymentMethod: 'crypto', times: { ...send.detail.times, completed: null } },
  };
}

/** The entry of a chain transaction no DFX transaction names; `swaps`: the history with the swaps of the wallet. */
function chainEntry(tx: ChainTx, swaps: boolean): MatchedEntry {
  const view = chainView(tx);
  if (tx.sale && view.direction === 'out') {
    return saleEntry(tx, tx.sale);
  }
  const entry = transferEntry(tx, view);
  return swaps && tx.swap && view.direction === 'out' ? swapEntry(entry, tx.swap) : entry;
}

/** A chain transaction that is no payment of a sale or a swap: a `send`, a `receive` or a `self`. */
function transferEntry(tx: ChainTx, view: HistoryChainTransaction): MatchedEntry {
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
 * time order. Only a swap of DFX is joined with one, and only while the feature `dfxSwap` is on.
 *
 * `swap` is given only for the history with the swaps of the wallet (README.md "Swap", {@link matchHistories}). Then a
 * swap of DFX and the wallet's payments it names are one entry ({@link joinSwaps}), and a payment of a swap that DFX has
 * not named yet is a `swap` from the first second ({@link swapEntry}). Without it a swap of DFX is matched by its chain
 * transactions only, and what a payment names as its swap changes nothing.
 */
export function matchHistory(
  chainTxs: readonly ChainTx[],
  dfxHistory: readonly DfxRow[],
  fiatMovements: readonly StoredFiatMovement[],
  addresses: readonly string[],
  sparkPayments: readonly StoredSparkPayment[] = [],
  swap?: SwapMatch,
): MatchedEntry[] {
  const chain = new Map(chainTxs.map((tx) => [chainKey(tx.networkId, tx.txId), tx]));
  const used = new Set<string>();
  const allDfxRows = swap ? followSpeedUps(dfxHistory, chain) : dfxHistory;
  const ownRows = ownDfxRows(allDfxRows, chainTxs, addresses, fiatMovements);
  const { joins, shares } = swap
    ? joinSwaps(chain, ownSwapRows(allDfxRows, ownRows, sparkPayments, swap), ownRows, sparkPayments, swap)
    : { joins: new Map<string, SwapJoin>(), shares: new Map<string, PaidShare>() };
  const joinedPayments = new Set([...joins.values()].flatMap(paymentsOf).map((payment) => payment.id));
  const dfxRows = [
    ...ownRows
      .filter((row) => !joins.has(row.uid))
      .map((row) => {
        const share = shares.get(row.uid);
        return share ? { ...row, inputAmount: coinAmount(share.amount) } : row;
      }),
    ...[...joins.values()].map((join) => join.row),
  ];
  const payouts = unnamedPayouts(chain, dfxRows);
  const payIns = unnamedPayIns(chain, dfxRows);
  const merged = new Set(allDfxRows.map((row) => row.uid));
  const byReference = fiatMovementsByReference(fiatMovements, merged);
  const entries = dfxRows.map((row) => {
    const entry = dfxEntry(row, chain, used, payouts.get(row.uid), payIns.get(row.uid));
    const join = joins.get(row.uid);
    if (join !== undefined) {
      completeSwap(entry, join);
    }
    // The network fee of a payment several transactions of DFX share is in one entry only ({@link sharePayment}); the one
    // of a payment of the Spark wallet is of no chain transaction, so the entry does not have it yet.
    const share = shares.get(row.uid);
    if (share?.fee === false) {
      entry.detail.fees = entry.detail.fees.filter((fee) => fee.kind !== 'network');
    } else if (share !== undefined && share.sparkFee > 0n) {
      entry.detail.fees.unshift({ kind: 'network', amount: coinAmount(share.sparkFee), assetId: SPARK_ASSET_ID });
    }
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
      entries.push(chainEntry(tx, swap !== undefined));
    }
  }
  const byId = new Map(fiatMovements.map((movement) => [movement.id, movement]));
  for (const fiat of fiatHistoryEntries(fiatMovements, merged)) {
    entries.push(fiatEntry(fiat, byId));
  }
  for (const payment of sparkPayments) {
    if (!joinedPayments.has(payment.id)) {
      const entry = sparkEntry(payment);
      entries.push(swap && payment.swap && payment.direction === 'send' ? swapEntry(entry, payment.swap) : entry);
    }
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
  /** The payment hash of a Lightning payment, lower case, or none; read only while the feature `dfxSwap` is on. */
  paymentHash?: string | null;
  /** The swap the account's send of this payment named (README.md "Swap"), or none; read like `paymentHash`. */
  swap?: PaymentSwap | null;
};

/** The asset of the Spark wallet in the registry (src/assets): BTC on the network `Spark`. */
export const SPARK_ASSET_ID = assetId('Spark', NATIVE_SYMBOL);

/**
 * What a match needs to join the swaps of DFX with the wallet's payments, given only while the feature `dfxSwap` is on:
 * the identity key of the account's Spark wallet, which its Spark address holds, or null for an account without one.
 */
export type SwapMatch = { sparkIdentity: string | null };

/**
 * A swap of DFX with the wallet's payments of it: the row as the entry is made of (its networks and transactions by the
 * wallet's payments, {@link joinSwaps}), the payments of the Spark wallet that paid it, that it paid out and that came
 * back, and the swap the wallet named when it paid.
 */
type SwapJoin = {
  row: DfxRow;
  payIn?: StoredSparkPayment;
  payout?: StoredSparkPayment;
  chargeback?: StoredSparkPayment;
  named?: PaymentSwap | null;
};

/** The payments of the Spark wallet a swap was joined with. */
const paymentsOf = ({ payIn, payout, chargeback }: SwapJoin): StoredSparkPayment[] =>
  [payIn, payout, chargeback].filter((payment) => payment !== undefined);

/**
 * The swaps of DFX with the transaction the wallet has now: a pay-in DFX names by a version of the payment that a
 * speed-up replaced is the version that took its place (`versions` of the chain transaction, from the account's own
 * outbox), so the payment shows once also until DFX names the new one. A pay-in the wallet has is left as it is.
 */
function followSpeedUps(rows: readonly DfxRow[], chain: ReadonlyMap<string, ChainTx>): DfxRow[] {
  const current = new Map(
    [...chain.values()].flatMap((tx) =>
      (tx.versions ?? []).map((version) => [chainKey(tx.networkId, version), tx.txId] as const),
    ),
  );
  return rows.map((row) => {
    if (row.kind !== 'swap' || row.inputNetwork === null || row.inputTxId === null) {
      return row;
    }
    const key = chainKey(row.inputNetwork, row.inputTxId);
    const inputTxId = chain.has(key) ? undefined : current.get(key);
    return inputTxId === undefined ? row : { ...row, inputTxId };
  });
}

/** DFX names a payment over the one Spark wallet by its rail: `Lightning` or `Spark`. */
const isSparkRail = (network: string | null): boolean => network === 'Lightning' || network === 'Spark';

/** The network of the Spark wallet's asset for both of its rails (`Spark:BTC`), any other network as it is. */
const assetRail = (network: string | null): string | null => (isSparkRail(network) ? 'Spark' : network);

/**
 * The payment of the Spark wallet a DFX transaction names on one of its rails: on Lightning by the payment hash of the
 * paid invoice, on Spark by the id of the transfer, which is the id of the payment. A Lightning payment DFX sent itself
 * (a deposit that goes back) is not named by a hash but by the id of the send request at Spark, which the wallet never
 * learns, so on Lightning only a payment the wallet sent is found.
 *
 * Only a `completed` payment is one. Two wallets of one DFX account can try to pay the same invoice: the attempt that is
 * still `pending` or `failed` has the same hash and proves nothing, the one that settled does.
 */
function namedPayment(
  payments: readonly StoredSparkPayment[],
  network: string | null,
  txId: string | null,
  direction: StoredSparkPayment['direction'],
): StoredSparkPayment | undefined {
  if (txId === null || !isSparkRail(network)) {
    return undefined;
  }
  const id = txId.toLowerCase();
  return payments.find(
    (payment) =>
      payment.direction === direction &&
      payment.status === 'completed' &&
      (network === 'Lightning' ? direction === 'send' && payment.paymentHash === id : payment.id.toLowerCase() === id),
  );
}

const namedPayIn = (row: DfxRow, payments: readonly StoredSparkPayment[]) =>
  namedPayment(payments, row.inputNetwork, row.inputTxId, 'send');
const namedPayout = (row: DfxRow, payments: readonly StoredSparkPayment[]) =>
  namedPayment(payments, row.outputNetwork, row.outputTxId, 'receive');
const namedChargeback = (row: DfxRow, payments: readonly StoredSparkPayment[]) =>
  namedPayment(payments, row.inputNetwork, row.chargebackTxId, 'receive');

/** Whether an address field of DFX names the account's Spark wallet: a Spark address holds the wallet's identity key. */
function isOwnSparkAddress(field: string | null, swap: SwapMatch): boolean {
  return listedAddresses(field).some(
    (address) => swap.sparkIdentity !== null && decodeSparkAddress(address)?.identityPublicKey === swap.sparkIdentity,
  );
}

/**
 * The swaps of DFX that are the wallet account's: those of `ownRows` ({@link ownDfxRows}) and those that prove to be the
 * account's by its Spark wallet, because they name a completed payment of it or came from or went to its Spark address.
 * The order a payment of the account names (`swap.orderUid`) proves nothing: it is what the client wrote, and a DFX
 * account may serve several wallets, so it never shows a swap.
 */
function ownSwapRows(
  allRows: readonly DfxRow[],
  ownRows: readonly DfxRow[],
  payments: readonly StoredSparkPayment[],
  swap: SwapMatch,
): DfxRow[] {
  const own = new Set(ownRows.map((row) => row.uid));
  return allRows.filter(
    (row) =>
      row.kind === 'swap' &&
      (own.has(row.uid) ||
        [namedPayIn, namedPayout, namedChargeback].some((named) => named(row, payments) !== undefined) ||
        [row.inputAddress, row.outputAddress].some((field) => isOwnSparkAddress(field, swap))),
  );
}

/**
 * What one transaction of DFX shows of the payment that paid it: its satoshis, whether it shows the network fee, and
 * that fee when a payment of the Spark wallet paid (0 for a chain transaction, which has its own).
 */
type PaidShare = { amount: bigint; fee: boolean; sparkFee: bigint };

/**
 * Divides a payment of `paid` satoshis among the transactions of DFX that name it as their pay-in (`rows`, in a fixed
 * order, at least one of them a swap), by their uid. The shares always add up to exactly what the wallet paid, and
 * exactly one of them bears its network fee, so all entries of a payment together show what left the wallet:
 *
 * - A single transaction has the whole payment, also when DFX names another amount.
 * - Several have the amounts DFX names. What the wallet paid beyond them is the bearer's; when DFX names more than was
 *   paid, every amount is reduced in proportion, rounded down to a satoshi, and the bearer has the rest.
 * - The bearer is the first swap with an amount of DFX; without one the first swap when something is left over for it,
 *   else the first transaction with an amount. So the fee is never in an entry without an amount.
 *
 * What came in for several swaps is divided in the same way, by the amounts DFX names for it (`amountOf`).
 */
function sharePayment(
  rows: readonly DfxRow[],
  amountOf: (row: DfxRow) => string | null,
  paid: bigint,
  sparkFee: bigint,
): Map<string, PaidShare> {
  const amounts = rows.map((row) => sats(amountOf(row)) ?? 0n);
  const sum = (values: readonly bigint[]) => values.reduce((total, value) => total + value, 0n);
  const named = sum(amounts);
  const valued = rows.findIndex((row, index) => row.kind === 'swap' && amounts[index] > 0n);
  const other = rows.findIndex((row, index) => (named < paid ? row.kind === 'swap' : amounts[index] > 0n));
  const bearer = Math.max(valued >= 0 ? valued : other, 0);
  const shares = named > paid ? amounts.map((amount) => (amount * paid) / named) : amounts;
  const rest = paid - sum(shares);
  return new Map(
    rows.map((row, index) => [
      row.uid,
      { amount: shares[index] + (index === bearer ? rest : 0n), fee: index === bearer, sparkFee },
    ]),
  );
}

/**
 * How long after DFX approved a refund (`chargebackDate`) a payment over Lightning can be it. DFX sets the date when it
 * approves the refund, and never sends before it. A job that runs every minute sends every approved refund at once, and
 * one run of it holds the next one back for at most 2 hours (its timeout of 7,200 seconds). A refund that DFX sends
 * later, because it was held back or tried again, is not found: it stays the `receive` it is.
 */
const REFUND_WINDOW_MS = 2 * 60 * 60 * 1000;

/** DFX names a refund it sent over Lightning by the id of its send request at Spark, which starts with this type. */
const LIGHTNING_SEND_REQUEST = 'SparkLightningSendRequest:';

/** The times of the Spark wallet are whole seconds, so a time of DFX is compared from the start of its second. */
const wholeSecond = (time: Date): number => Math.floor(time.getTime() / 1000) * 1000;

/**
 * The refunds of returned swaps that came back over Lightning, by the uid of their swap. DFX names such a payment only by
 * an id the wallet never learns ({@link namedPayment}), so it is found by what DFX says of it: the wallet paid the swap
 * over Lightning, DFX names a Lightning send request, and a payment over Lightning brought exactly the amount of the
 * refund within {@link REFUND_WINDOW_MS} of its approval. That is no proof, so it counts only when it is unmistakable:
 * one payment fits the swap and no other swap. Every other payment stays a `receive`, and its swap shows none.
 */
function lightningRefunds(
  joins: ReadonlyMap<string, SwapJoin>,
  payments: readonly StoredSparkPayment[],
): Map<string, StoredSparkPayment> {
  const candidates = new Map<string, StoredSparkPayment[]>();
  for (const { row, payIn } of joins.values()) {
    if (
      payIn === undefined ||
      row.inputNetwork !== 'Lightning' ||
      dfxState(row.state) !== 'returned' ||
      row.chargebackDate === null ||
      !row.chargebackTxId?.startsWith(LIGHTNING_SEND_REQUEST)
    ) {
      continue;
    }
    const since = wholeSecond(row.chargebackDate);
    const until = row.chargebackDate.getTime() + REFUND_WINDOW_MS;
    const fitting = payments.filter(
      (payment) =>
        payment.direction === 'receive' &&
        payment.method === 'lightning' &&
        payment.status === 'completed' &&
        payment.amountSats === sats(row.chargebackAmount) &&
        payment.paidAt.getTime() >= since &&
        payment.paidAt.getTime() <= until,
    );
    candidates.set(row.uid, fitting);
  }
  const all = [...candidates.values()].flat();
  return new Map(
    [...candidates]
      .filter(([, fitting]) => fitting.length === 1 && all.filter((payment) => payment === fitting[0]).length === 1)
      .map(([uid, [payment]]) => [uid, payment]),
  );
}

/**
 * The networks whose payments the wallet has itself: its Spark wallet on both rails and Bitcoin. What a swap moved there
 * is what the wallet's own payments say, never what DFX names alone.
 */
const isWalletNetwork = (network: string | null): boolean => isSparkRail(network) || !!network?.startsWith('Bitcoin');

/** What a swap brings into the wallet in its state: the refund of a returned one, nothing of a failed one, else its payout. */
function incoming(row: DfxRow): { network: string | null; txId: string | null; amount: string | null } | null {
  switch (dfxState(row.state)) {
    case 'returned':
      return { network: row.inputNetwork, txId: row.chargebackTxId, amount: row.chargebackAmount };
    case 'failed':
      return null;
    default:
      return { network: row.outputNetwork, txId: row.outputTxId, amount: row.outputAmount };
  }
}

/**
 * What came into the wallet for each swap, in satoshis by its uid: the transfer of the Spark wallet it is joined with, or
 * the chain transaction it names. A swap has all of its receipt, also when DFX names another amount or none; several
 * swaps that name one receipt divide it ({@link sharePayment}), so together they show exactly what came in, once. What
 * DFX paid out for its other transactions (`others`, a buy) in the same chain transaction is theirs, with the amount DFX
 * names for each, and the swaps divide what is left of the receipt. When those amounts are the whole receipt or more,
 * nothing is left: the swaps have 0 of it and show nothing coming in, so the entries of one receipt never show more
 * than it brought because of a swap.
 */
function receivedShares(
  joins: ReadonlyMap<string, SwapJoin>,
  chain: ReadonlyMap<string, ChainTx>,
  others: readonly DfxRow[],
): Map<string, bigint> {
  const receipts = new Map<string, { amount: bigint; rows: DfxRow[] }>();
  for (const { row, payout, chargeback } of joins.values()) {
    const payment = payout ?? chargeback;
    const named = incoming(row);
    const key = payment ? payment.id : chainKey(named?.network ?? '', named?.txId ?? '');
    const tx = payment ? undefined : chain.get(key);
    const amount = payment?.amountSats ?? (tx ? tx.received - tx.sent : 0n);
    if (amount > 0n) {
      const receipt = receipts.get(key) ?? { amount, rows: [] };
      receipt.rows.push(row);
      receipts.set(key, receipt);
    }
  }
  const received = new Map<string, bigint>();
  for (const [key, { amount, rows }] of receipts) {
    const other = others
      .flatMap(dfxReferences)
      .filter(({ ref, out }) => !out && chainKey(ref.networkId, ref.txId) === key)
      .reduce((sum, reference) => sum + (sats(reference.amount) ?? 0n), 0n);
    const left = other < amount ? amount - other : 0n;
    sharePayment(rows, (row) => incoming(row)?.amount ?? null, left, 0n).forEach((share, uid) =>
      received.set(uid, share.amount),
    );
  }
  return received;
}

/**
 * Joins each swap of DFX with the wallet's payments of it, so the two are one entry. Only the payment itself proves that
 * it is one of the swap, and only a payment that went out or arrived: DFX names it, a chain transaction by its id, a
 * settled Lightning payment by its payment hash, a completed Spark transfer by its id ({@link namedPayment}). Only money
 * DFX sent is joined without its name: the payout to the account's Spark address until DFX names it, by exactly its
 * amount at or after the creation of the swap, oldest swap and earliest payment first, and the refund of a returned swap
 * over Lightning ({@link lightningRefunds}). Unnamed payouts on a chain are found for every kind ({@link unnamedPayouts}).
 * A payment DFX does not name stays an entry of its own ({@link swapEntry}), also when it names the order of a swap:
 * DFX's history names no deposit it could be compared with, and what the client wrote about its payment is no proof. So
 * does a payment that is pending or failed.
 *
 * Every payment of the wallet is in the history exactly once, with what it really moved: as an entry of its own, or in
 * the swaps it is joined with. The row of a joined swap therefore names the assets of the wallet (a payment over
 * Lightning moves `Spark:BTC` as well), the transactions found, and the amounts that really moved: what the wallet paid
 * ({@link sharePayment}; `shares` has the share of every transaction of DFX whose payment pays a swap, also of a sale
 * beside it) and what came in ({@link receivedShares}). On the networks of the wallet ({@link isWalletNetwork}) a swap
 * shows nothing paid and nothing sent back without a payment of the wallet, whether there is none or only an attempt that
 * has not settled. A receipt belongs to a swap only in a state whose entry shows it ({@link incoming}); else it stays a
 * `receive`. The rows and payments are ordered by their time and then their id, so the result never depends on the order
 * they are stored in.
 */
function joinSwaps(
  chain: ReadonlyMap<string, ChainTx>,
  rows: readonly DfxRow[],
  ownRows: readonly DfxRow[],
  sparkPayments: readonly StoredSparkPayment[],
  swap: SwapMatch,
): { joins: Map<string, SwapJoin>; shares: Map<string, PaidShare> } {
  const byAge = (a: DfxRow, b: DfxRow) => a.createdAt.getTime() - b.createdAt.getTime() || a.uid.localeCompare(b.uid);
  const swaps = [...rows].sort(byAge);
  const payments = [...sparkPayments].sort(
    (a, b) => a.paidAt.getTime() - b.paidAt.getTime() || a.id.localeCompare(b.id),
  );
  const joins = new Map<string, SwapJoin>(
    swaps.map((row) => {
      const state = dfxState(row.state);
      return [
        row.uid,
        {
          row,
          payIn: namedPayIn(row, payments),
          payout: state === 'failed' || state === 'returned' ? undefined : namedPayout(row, payments),
          chargeback: state === 'returned' ? namedChargeback(row, payments) : undefined,
        },
      ];
    }),
  );
  const taken = new Set([...joins.values()].flatMap(paymentsOf).map((payment) => payment.id));
  const refunds = lightningRefunds(joins, payments);
  for (const join of joins.values()) {
    const { row } = join;
    join.chargeback ??= refunds.get(row.uid);
    if (
      row.outputTxId === null &&
      isSparkRail(row.outputNetwork) &&
      row.outputAsset === NATIVE_SYMBOL &&
      isOwnSparkAddress(row.outputAddress, swap) &&
      ['processing', 'completed'].includes(dfxState(row.state))
    ) {
      join.payout = payments.find(
        (payment) =>
          !taken.has(payment.id) &&
          payment.direction === 'receive' &&
          payment.method === 'spark' &&
          payment.status === 'completed' &&
          payment.amountSats === sats(row.outputAmount) &&
          payment.paidAt.getTime() >= wholeSecond(row.createdAt),
      );
      if (join.payout) {
        taken.add(join.payout.id);
      }
    }
  }
  // Every transaction of DFX that names a payment of the account as its pay-in: one payment can pay several.
  const swapUids = new Set(swaps.map((row) => row.uid));
  const others = ownRows.filter((row) => !swapUids.has(row.uid));
  const received = receivedShares(joins, chain, others);
  const payers = [...others.filter((row) => row.kind === 'sell'), ...swaps].sort(byAge);
  const inputKey = (row: DfxRow) =>
    row.inputNetwork === null || row.inputTxId === null ? null : chainKey(row.inputNetwork, row.inputTxId);
  const shares = new Map<string, PaidShare>();
  for (const join of joins.values()) {
    const { row } = join;
    const tx = chain.get(inputKey(row) ?? '');
    // Only a transaction in which coins of the wallet went out paid the swap.
    const paid = join.payIn?.amountSats ?? (tx && chainView(tx).direction === 'out' ? paidAway(tx) : undefined);
    const sharing = payers.filter((one) => inputKey(one) === inputKey(row));
    if (paid !== undefined && !shares.has(row.uid)) {
      sharePayment(sharing, (one) => one.inputAmount, paid, join.payIn?.feeSats ?? 0n).forEach((share, uid) =>
        shares.set(uid, share),
      );
    }
    const { payIn, payout } = join;
    const share = shares.get(row.uid);
    // The estimate the payment named is shown only for the order DFX names, or while DFX names none for its one swap.
    const mark = paid === undefined ? null : (payIn ?? tx)?.swap;
    const amount = received.get(row.uid);
    // A receipt of which nothing is left for the swap ({@link receivedShares}) is no amount to estimate either.
    const ordered =
      mark && amount !== 0n && (row.orderUid === mark.orderUid || (row.orderUid === null && sharing.length === 1));
    join.named = ordered ? mark : null;
    const state = dfxState(row.state);
    const arrived = amount === undefined ? null : coinAmount(amount);
    // A receipt the entry does not show in this state is not of the swap, so the chain transaction keeps its own entry.
    const unlessOwn = (network: string | null, txId: string | null) =>
      network !== null && txId !== null && chain.has(chainKey(network, txId)) ? null : txId;
    join.row = {
      ...row,
      // What the wallet did not pay or get back itself is no money of the wallet, whatever DFX names.
      ...(isWalletNetwork(row.inputNetwork) ? { inputAmount: null, chargebackAmount: null } : {}),
      ...(share ? { inputAsset: NATIVE_SYMBOL, inputAmount: coinAmount(share.amount) } : {}),
      // A refund comes back in the asset that was paid (`dfxEntry`), which DFX does not name for a swap the wallet did
      // not pay: what came back on a network of the wallet is its coin, so the entry shows the receipt it took.
      ...(arrived !== null && state === 'returned'
        ? { inputAsset: NATIVE_SYMBOL, chargebackAsset: NATIVE_SYMBOL, chargebackAmount: arrived }
        : arrived !== null
          ? { outputAsset: NATIVE_SYMBOL, outputAmount: arrived }
          : {}),
      inputNetwork: assetRail(row.inputNetwork),
      outputNetwork: assetRail(row.outputNetwork),
      inputTxId: payIn?.id ?? row.inputTxId,
      outputTxId:
        payout?.id ??
        (state === 'failed' || state === 'returned' ? unlessOwn(row.outputNetwork, row.outputTxId) : row.outputTxId),
      chargebackTxId: state === 'returned' ? row.chargebackTxId : unlessOwn(row.inputNetwork, row.chargebackTxId),
    };
  }
  return { joins, shares };
}

/**
 * Completes the entry of a swap of DFX with the wallet's payments of it: the estimated amount of the order until DFX
 * names the one it pays out, the payment of the Spark wallet in the detail (`spark`: the one that paid the swap, else the
 * one that came in), and the time the payout arrived when DFX names none. A payment of the Spark wallet is no chain
 * transaction, so the entry lists none for it; `joined` keeps the ids of their entries.
 */
function completeSwap(entry: MatchedEntry, join: SwapJoin): void {
  const { payIn, payout, chargeback, named } = join;
  const { legs } = entry.entry;
  const { detail } = entry;
  if (named && ['pending', 'processing'].includes(entry.state) && !legs.some((leg) => leg.direction === 'in')) {
    legs.push(estimatedLeg(named));
  }
  entry.entry.chainTxIds = entry.entry.chainTxIds.filter((ref) => !isSparkRail(ref.networkId));
  detail.chainTransactions = detail.chainTransactions.filter((ref) => !isSparkRail(ref.networkId));
  const payment = payIn ?? payout ?? chargeback;
  if (payment) {
    detail.spark = sparkView(payment);
    entry.joined = paymentsOf(join).map((one) => sparkEntryId(one.id));
  }
  if (entry.state === 'completed' && payout) {
    detail.times.completed ??= payout.paidAt.toISOString();
  }
}

/** The payment of the Spark wallet as the detail of its entry names it. */
function sparkView(payment: StoredSparkPayment): NonNullable<HistoryDetail['spark']> {
  return {
    paymentId: payment.id,
    method: payment.method,
    invoice: payment.invoice,
    address: payment.address,
    description: payment.description,
  };
}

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
      spark: sparkView(payment),
    },
  };
}

/**
 * The histories of one account a match stores (HistoryStore): `entries` is the history without the feature `dfxSwap`,
 * the one every reader answers while it is off, and `swapEntries` the one with the swaps of the wallet, only while the
 * feature is on in the sync service (`swap`) and only when the two differ. So switching the feature off takes effect at
 * once: no stored entry has to be computed again. The fingerprint is of both.
 */
export type MatchedHistories = { entries: MatchedEntry[]; swapEntries?: MatchedEntry[]; fingerprint: string };

export function matchHistories(
  chainTxs: readonly ChainTx[],
  dfxRows: readonly DfxRow[],
  fiatMovements: readonly StoredFiatMovement[],
  addresses: readonly string[],
  sparkPayments: readonly StoredSparkPayment[] = [],
  swap?: SwapMatch,
): MatchedHistories {
  const match = (swaps?: SwapMatch) => matchHistory(chainTxs, dfxRows, fiatMovements, addresses, sparkPayments, swaps);
  const entries = match();
  const plain = fingerprint(entries);
  const swapEntries = swap && match(swap);
  return swapEntries && fingerprint(swapEntries) !== plain
    ? { entries, swapEntries, fingerprint: fingerprint([...entries, ...swapEntries]) }
    : { entries, fingerprint: plain };
}

/** A fingerprint of the entries; the stored rows are replaced only when it changes. */
export function fingerprint(entries: readonly MatchedEntry[]): string {
  return createHash('sha256')
    .update(JSON.stringify(entries.map(({ entry, detail, joined }) => [entry, detail, ...(joined ? [joined] : [])])))
    .digest('hex');
}
