import { walletReference } from '../bitcoin/receipt/chain-receipt';
import type {
  HistoryEntryDetail,
  HistoryFee,
  HistoryFiatMovement,
  HistoryKind,
  HistoryState,
} from '../dfx-history/history-entry';
import { FiatCurrency, isFiatCurrency, isFiatMovementType } from '../fiat/fiat-model';
import type {
  ReceiptAsset,
  ReceiptCurrency,
  ReceiptDocument,
  ReceiptField,
  ReceiptLine,
  ReceiptSection,
  ReceiptSourcedRate,
  ReceiptValuation,
} from '../receipts/receipt-document';
import type { StoredPrice } from '../receipts/receipt-price.store';
import type { ReceiptTextKey } from '../receipts/receipt-texts';
import { HistoryUnit, decimalUnits, unitAsset, unitKey } from './history-amounts';

/**
 * The kinds of the history that are business transactions of DFX, among them the entries of the fiat balance of the
 * linked DFX account (a deposit, a buy from it, a sale into it, a `payout`); the others are chain transactions of the
 * wallet.
 */
export const BUSINESS_KINDS = ['buy', 'sell', 'swap', 'deposit', 'referral', 'payout'] as const;
export type BusinessKind = (typeof BUSINESS_KINDS)[number];

export function isBusinessKind(kind: HistoryKind): kind is BusinessKind {
  return (BUSINESS_KINDS as readonly string[]).includes(kind);
}

/** Only a business transaction in one of these states has final amounts and gets fiat values. */
export const VALUED_STATES: readonly HistoryState[] = ['completed', 'returned'];

/**
 * The asset whose stored price (`price_tick` and `price_point`, asset `btc`) values an amount: BTC on the Bitcoin main
 * network.
 */
export const STORED_PRICE_ASSET_ID = 'Bitcoin:BTC';

/** The time a business transaction is valued at: when it was completed (or returned), else when it was created. */
export function valuationTime(entry: Pick<HistoryEntryDetail, 'time' | 'times'>): Date {
  return new Date(entry.times.completed ?? entry.time);
}

/** True when the receipt of the entry needs the stored BTC price at its valuation time. */
export function needsStoredPrice(entry: HistoryEntryDetail): boolean {
  return (
    isBusinessKind(entry.kind) &&
    VALUED_STATES.includes(entry.state) &&
    entry.legs.some((leg) => leg.assetId === STORED_PRICE_ASSET_ID)
  );
}

/**
 * The fiat currencies of a valued business transaction other than the receipt's `currency` that a stored rate can
 * value (EUR and CHF, the price assets `eur` and `chf` that `dfx.fiat-rates` derives from the BTC prices while the fiat
 * balances are part of the portfolio): the currencies of its fiat legs and fees, each once.
 */
export function storedFiatCodes(entry: HistoryEntryDetail, currency: string): FiatCurrency[] {
  if (!isBusinessKind(entry.kind) || !VALUED_STATES.includes(entry.state)) {
    return [];
  }
  const code = currency.toUpperCase();
  const codes = [...entry.fiatLegs.map((leg) => leg.currency), ...entry.fees.map((fee) => fee.currency)];
  return [...new Set(codes)].filter((each): each is FiatCurrency => isFiatCurrency(each) && each !== code);
}

export type BusinessReceiptInput = {
  walletAccountId: string;
  entry: HistoryEntryDetail;
  currency: ReceiptCurrency;
  /** The stored BTC price of `currency` at the valuation time; null when there is none or none was read. */
  storedPrice: StoredPrice | null;
  /**
   * The stored value of one unit of each fiat currency of {@link storedFiatCodes} in `currency` at the valuation time,
   * by ISO code; a currency without a stored rate is absent.
   */
  storedFiatPrices?: Readonly<Partial<Record<FiatCurrency, StoredPrice>>>;
  issuedAt: Date;
};

const STATUS: Readonly<Record<HistoryState, ReceiptTextKey>> = {
  pending: 'status.waiting',
  processing: 'status.processing',
  completed: 'status.completed',
  failed: 'status.failed',
  returned: 'status.returned',
  unassigned: 'status.unassigned',
};

/** The fees DFX charged, part of the input amount; `network` is the wallet's own fee, paid on top. */
const INCLUDED_FEES: Readonly<Record<Exclude<HistoryFee['kind'], 'network'>, ReceiptTextKey>> = {
  dfx: 'line.feeDfx',
  payoutNetwork: 'line.feePayoutNetwork',
  bank: 'line.feeBank',
  platform: 'line.feePlatform',
};

type Amount = { unit: HistoryUnit; amount: string; direction: 'in' | 'out'; estimated?: true };

function feeUnit(fee: HistoryFee): HistoryUnit | null {
  if (fee.assetId !== undefined) {
    return { assetId: fee.assetId };
  }
  return fee.currency !== undefined ? { currency: fee.currency } : null;
}

/**
 * The label of an amount of the business transaction, by its kind, state, and direction. An amount DFX only estimated (of
 * a swap or a sale it has not finished) was not received, so its label says so.
 */
function legLabel(kind: BusinessKind, state: HistoryState, { direction, estimated }: Amount): ReceiptTextKey {
  if (estimated) {
    return 'line.estimatedFromDfx';
  }
  if (kind === 'deposit') {
    return direction === 'in' ? 'line.bankDeposit' : 'line.chargeback';
  }
  if (kind === 'referral') {
    return 'line.reward';
  }
  if (direction === 'out') {
    return kind === 'payout' ? 'line.bankPayout' : 'line.paidToDfx';
  }
  // What came back: a chargeback, a returned payout, or the released reservation of a failed buy from the fiat
  // balance (a payout has an `in` leg only when it was returned).
  return state === 'returned' || state === 'failed' ? 'line.chargeback' : 'line.receivedFromDfx';
}

/**
 * The price of one whole unit of `assetId` in the fiat currency `code` from a rate of the DFX transaction between the
 * two, or null. The DFX API states a rate between the input and the output without saying which way it reads; it is
 * taken the way that matches the transaction's own amounts (the fiat amount divided by the asset amount), so it can
 * never be read upside down. The rate without fees (`exchange`) comes first, the final rate after them second.
 */
export function dfxPrice(entry: HistoryEntryDetail, assetId: string, code: string): number | null {
  const fiat = entry.fiatLegs.find((leg) => leg.currency === code);
  const asset = entry.legs.find((leg) => leg.assetId === assetId);
  const implied = fiat && asset ? Number(fiat.amount) / Number(asset.amount) : NaN;
  if (!(implied > 0 && Number.isFinite(implied))) {
    return null;
  }
  for (const kind of ['exchange', 'final'] as const) {
    const rate = entry.rates.find(
      (each) =>
        each.kind === kind &&
        ((each.from === assetId && each.to === code) || (each.from === code && each.to === assetId)),
    );
    const value = rate ? Number(rate.rate) : NaN;
    if (value > 0 && Number.isFinite(value)) {
      const distance = (price: number) => Math.abs(Math.log(price / implied));
      return distance(value) <= distance(1 / value) ? value : 1 / value;
    }
  }
  return null;
}

/**
 * The fields of one movement of the fiat balance (`fiatMovements` of the detail): what it was (a type the receipt
 * texts do not know is printed as it is), its direction, its amount, and when it was booked.
 */
function fiatMovementFields(movement: HistoryFiatMovement): ReceiptField[] {
  const fields: ReceiptField[] = [
    {
      label: 'field.movementType',
      value: isFiatMovementType(movement.type)
        ? { kind: 'label', key: `fiatMovement.${movement.type}` }
        : { kind: 'text', text: movement.type },
    },
    { label: 'field.direction', value: { kind: 'label', key: `direction.${movement.direction}` } },
  ];
  const asset = unitAsset({ currency: movement.currency }, [movement.amount]);
  const units = decimalUnits(movement.amount, asset.decimals);
  if (units !== null) {
    fields.push({ label: 'field.amount', value: { kind: 'amount', amount: { asset, units } } });
  }
  fields.push({ label: 'field.bookedAt', value: { kind: 'time', time: new Date(movement.time) } });
  return fields;
}

/**
 * The receipt document of one DFX business transaction of the merged history, from its stored row, the stored BTC
 * price, and the stored rates of EUR and CHF only. Every amount is the business transaction's as DFX reported it; the
 * fees DFX charged are listed as included in the amount paid, the wallet's own network fee as a debit on top. Only a
 * completed or returned transaction is valued: each asset with the rate of the DFX transaction against the receipt's
 * currency where it has one, else BTC with the stored price at its valuation time; an amount in EUR or CHF other than
 * the receipt's currency with its stored rate at that time; an amount in the receipt's currency at its face value.
 */
export function buildBusinessReceipt(input: BusinessReceiptInput): ReceiptDocument {
  const { entry, currency } = input;
  const kind = entry.kind as BusinessKind;
  const code = currency.toUpperCase();

  const legs: Amount[] = [
    ...entry.fiatLegs.map((leg) => ({
      unit: { currency: leg.currency },
      amount: leg.amount,
      direction: leg.direction,
      estimated: leg.estimated,
    })),
    ...entry.legs.map((leg) => ({
      unit: { assetId: leg.assetId },
      amount: leg.amount,
      direction: leg.direction,
      estimated: leg.estimated,
    })),
  ];
  // What came in first for a deposit and a reward, what was paid first otherwise.
  const first = kind === 'deposit' || kind === 'referral' ? 'in' : 'out';
  legs.sort((a, b) => Number(b.direction === first) - Number(a.direction === first));
  const fees = entry.fees
    .map((fee) => ({ fee, unit: feeUnit(fee) }))
    .filter((each): each is { fee: HistoryFee; unit: HistoryUnit } => each.unit !== null);

  const amountsOf = new Map<string, string[]>();
  for (const { unit, amount } of [...legs, ...fees.map(({ fee, unit }) => ({ unit, amount: fee.amount }))]) {
    amountsOf.set(unitKey(unit), [...(amountsOf.get(unitKey(unit)) ?? []), amount]);
  }
  const assetOf = (unit: HistoryUnit): ReceiptAsset => unitAsset(unit, amountsOf.get(unitKey(unit)) as string[]);

  const lines: ReceiptLine[] = [];
  const push = (label: ReceiptTextKey, direction: ReceiptLine['direction'], unit: HistoryUnit, amount: string) => {
    const asset = assetOf(unit);
    const units = decimalUnits(amount, asset.decimals);
    if (units !== null) {
      lines.push({ label, direction, amount: { asset, units } });
    }
  };
  for (const leg of legs) {
    push(legLabel(kind, entry.state, leg), leg.direction === 'in' ? 'credit' : 'debit', leg.unit, leg.amount);
  }
  let feesIncluded = false;
  for (const { fee, unit } of fees) {
    if (fee.kind === 'network') {
      push('line.networkFee', 'debit', unit, fee.amount);
    } else {
      feesIncluded = true;
      push(INCLUDED_FEES[fee.kind], 'neutral', unit, fee.amount);
    }
  }

  const time = valuationTime(entry);
  const rates: ReceiptSourcedRate[] = [];
  const valued = VALUED_STATES.includes(entry.state);
  if (valued) {
    const assets = [...new Map(lines.map((line) => [line.amount.asset.id, line.amount.asset])).values()];
    for (const asset of assets.filter((each) => !each.id.startsWith('fiat:'))) {
      const price = dfxPrice(entry, asset.id, code);
      if (price !== null) {
        rates.push({
          rate: { asset, currency, price, time },
          source: 'valuation.source.dfxTransaction',
        });
      } else if (asset.id === STORED_PRICE_ASSET_ID && input.storedPrice) {
        const stored = input.storedPrice;
        rates.push({
          rate: { asset, currency, price: stored.price, time: stored.time },
          source: 'valuation.source.storedHistory',
        });
      }
    }
    // Another fiat currency with its stored rate against the receipt's currency at the valuation time.
    for (const asset of assets.filter((each) => each.id.startsWith('fiat:') && each.id !== `fiat:${code}`)) {
      const stored = input.storedFiatPrices?.[asset.symbol as FiatCurrency];
      if (stored) {
        rates.push({
          rate: { asset, currency, price: stored.price, time: stored.time },
          source: 'valuation.source.storedHistory',
        });
      }
    }
    const own = assets.find((each) => each.id === `fiat:${code}`);
    if (own) {
      rates.push({
        rate: { asset: own, currency, price: 1, time },
        source: 'valuation.source.faceValue',
      });
    }
  }
  let valuation: ReceiptValuation;
  if (!valued) {
    valuation = { state: 'missing', currency, reason: 'notCompleted' };
  } else if (rates.length === 0) {
    valuation = { state: 'missing', currency, reason: 'noPriceAtTime' };
  } else {
    const [main, ...further] = rates;
    valuation = {
      state: 'valued',
      currency,
      rate: main.rate,
      source: main.source,
      furtherRates: further,
    };
  }
  const partlyValued =
    valuation.state === 'valued' &&
    lines.some((line) => !rates.some((each) => each.rate.asset.id === line.amount.asset.id));

  const reference = walletReference(input.walletAccountId);
  const overview: ReceiptField[] = [
    {
      label: 'field.wallet',
      value: { kind: 'text', text: reference, monospace: true },
    },
    {
      label: 'field.type',
      value: { kind: 'label', key: `type.business.${kind}` },
    },
    {
      label: 'field.transactionTime',
      value: { kind: 'time', time: new Date(entry.times.created) },
    },
  ];
  if (entry.times.completed) {
    overview.push({
      label: 'field.completedAt',
      value: { kind: 'time', time: new Date(entry.times.completed) },
    });
  }
  if (entry.paymentMethod) {
    overview.push({
      label: 'field.paymentMethod',
      value: { kind: 'label', key: `paymentMethod.${entry.paymentMethod}` },
    });
  }

  const dfxFields: ReceiptField[] = [];
  if (entry.dfx) {
    dfxFields.push(
      {
        label: 'field.dfxReference',
        value: { kind: 'text', text: entry.dfx.uid, monospace: true },
      },
      {
        label: 'field.dfxState',
        value: { kind: 'text', text: entry.dfx.state },
      },
    );
    if (entry.dfx.reason) {
      dfxFields.push({
        label: 'field.dfxReason',
        value: { kind: 'text', text: entry.dfx.reason },
      });
    }
  } else if (entry.fiatMovements && entry.dfxReference) {
    // An entry of the fiat balance: the DFX order (or transaction) it belongs to.
    dfxFields.push({
      label: 'field.dfxReference',
      value: { kind: 'text', text: entry.dfxReference, monospace: true },
    });
  }
  dfxFields.push({
    label: 'field.updatedAt',
    value: { kind: 'time', time: new Date(entry.times.updated) },
  });
  const references: ReceiptSection[] = [{ title: 'section.dfxTransaction', fields: dfxFields }];
  for (const tx of entry.chainTransactions) {
    const fields: ReceiptField[] = [
      { label: 'field.network', value: { kind: 'text', text: tx.networkId } },
      {
        label: 'field.transactionId',
        value: { kind: 'text', text: tx.txId, monospace: true },
      },
      {
        label: 'field.direction',
        value: { kind: 'label', key: `direction.${tx.direction}` },
      },
      { label: 'field.asset', value: { kind: 'text', text: tx.assetId } },
    ];
    const asset = unitAsset({ assetId: tx.assetId }, tx.amount === null ? [] : [tx.amount]);
    const units = tx.amount === null ? null : decimalUnits(tx.amount, asset.decimals);
    if (units !== null && tx.direction !== 'self') {
      fields.push({
        label: 'field.walletAmount',
        value: { kind: 'amount', amount: { asset, units } },
      });
    }
    fields.push({
      label: 'field.blockTime',
      value:
        tx.confirmed && tx.blockTime
          ? { kind: 'time', time: new Date(tx.blockTime) }
          : {
              kind: 'label',
              key: tx.confirmed ? 'value.blockTimeUnknown' : 'value.notInBlock',
            },
    });
    if (!tx.synced) {
      fields.push({
        label: 'field.dataSource',
        value: { kind: 'label', key: 'value.reportedByDfx' },
      });
    }
    references.push({ title: 'section.chainTransaction', fields });
  }
  for (const movement of entry.fiatMovements ?? []) {
    references.push({ title: 'section.fiatMovement', fields: fiatMovementFields(movement) });
  }

  return {
    title: 'title.businessTransaction',
    reference: `${entry.id}-${reference.slice(0, 8)}`,
    issuedAt: input.issuedAt,
    status: STATUS[entry.state],
    overview,
    lines,
    total: null,
    valuation,
    references,
    notes: [
      'note.businessView',
      ...(feesIncluded ? ['note.feesIncluded' as const] : []),
      ...(valued ? [] : ['note.notCompleted' as const]),
      ...(partlyValued ? ['note.partlyValued' as const] : []),
      'note.records',
    ],
  };
}
