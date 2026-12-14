import { walletError } from '../common/wallet-error';
import type { HistoryEntryDetail, HistoryFee } from '../dfx-history/history-entry';
import { fiatCents } from '../receipts/receipt-format';
import type { StoredPrice } from '../receipts/receipt-price.store';
import { STORED_PRICE_ASSET_ID, valuationTime } from './business-receipt';
import { HistoryUnit, decimalUnits, unitKey, unitSymbol, unitsDecimal } from './history-amounts';

/**
 * The CoinTracking export of the merged history (README.md, "Business receipts"): the completed entries in the column
 * layout of the CoinTracking export of the DFX account, with the exchange `DFX Wallet`. It holds amounts, asset
 * symbols, times, transaction ids, and the DFX reference only: no address, key, seed, or password.
 */
export const COINTRACKING_COLUMNS = [
  'type',
  'buyAmount',
  'buyAsset',
  'sellAmount',
  'sellAsset',
  'fee',
  'feeAsset',
  'exchange',
  'tradeGroup',
  'comment',
  'date',
  'txid',
  'buyValueInEur',
  'sellValueInEur',
] as const;
export type CoinTrackingColumn = (typeof COINTRACKING_COLUMNS)[number];
export type CoinTrackingRow = Record<CoinTrackingColumn, string>;

export const COINTRACKING_EXCHANGE = 'DFX Wallet';

/**
 * `all`: every completed entry. `withoutDfxExport`: without the business transactions that the CoinTracking export of
 * the DFX account (the API key flow) already holds, so the two exports together count nothing twice.
 */
export const COINTRACKING_SCOPES = ['all', 'withoutDfxExport'] as const;
export type CoinTrackingScope = (typeof COINTRACKING_SCOPES)[number];

/**
 * The kinds the CoinTracking export of the DFX account holds: buys, sells, swaps, and referral rewards. The entries of
 * the fiat balance of these kinds (a buy from the balance, sale proceeds credited to it) are left out with them: the
 * trade of that export already moves the fiat side. A deposit to the balance and a `payout` from it are bank transfers
 * that export does not hold as trades, so `withoutDfxExport` keeps them, and the two exports together count nothing
 * twice.
 */
export const DFX_EXPORTED_KINDS: ReadonlySet<string> = new Set(['buy', 'sell', 'swap', 'referral']);

/** Absent is `all`; otherwise exactly one of {@link COINTRACKING_SCOPES}, else 400 `ScopeInvalid`. */
export function parseScope(raw: unknown): CoinTrackingScope {
  if (raw === undefined) {
    return 'all';
  }
  if (typeof raw !== 'string' || !(COINTRACKING_SCOPES as readonly string[]).includes(raw)) {
    throw walletError(400, 'ScopeInvalid');
  }
  return raw as CoinTrackingScope;
}

/**
 * A completed entry of the history with the stored BTC price in EUR at its valuation time (null without one), and the
 * stored value of one unit of another fiat currency (CHF) in EUR at that time, by ISO code, where one is stored.
 */
export type ExportEntry = {
  entry: HistoryEntryDetail;
  eurPrice: StoredPrice | null;
  fiatEurPrices?: Readonly<Partial<Record<string, StoredPrice>>>;
};

/** The stored prices an entry is valued in EUR with. */
type Prices = Pick<ExportEntry, 'eurPrice' | 'fiatEurPrices'>;

/** Amounts of the export are computed with this many fraction digits and printed without trailing zeros. */
const SCALE = 18;

type Side = { unit: HistoryUnit; units: bigint };

/** A malformed amount (never stored by the sync service) counts as zero. */
const scaled = (amount: string): bigint => decimalUnits(amount, SCALE) ?? 0n;

function sideOf(entry: HistoryEntryDetail, direction: 'in' | 'out'): Side | null {
  const fiat = entry.fiatLegs.find((leg) => leg.direction === direction);
  if (fiat) {
    return { unit: { currency: fiat.currency }, units: scaled(fiat.amount) };
  }
  const asset = entry.legs.find((leg) => leg.direction === direction);
  return asset ? { unit: { assetId: asset.assetId }, units: scaled(asset.amount) } : null;
}

function feeUnitKey(fee: HistoryFee): string | null {
  if (fee.assetId !== undefined) {
    return fee.assetId;
  }
  return fee.currency !== undefined ? `fiat:${fee.currency}` : null;
}

/** The sum of the fees of `kinds` in the unit of `side`. */
function feesIn(entry: HistoryEntryDetail, side: Side, kinds: (kind: HistoryFee['kind']) => boolean): bigint {
  return entry.fees
    .filter((fee) => kinds(fee.kind) && feeUnitKey(fee) === unitKey(side.unit))
    .reduce((sum, fee) => sum + scaled(fee.amount), 0n);
}

const isIncluded = (kind: HistoryFee['kind']) => kind !== 'network';
const isNetwork = (kind: HistoryFee['kind']) => kind === 'network';

/** A non-negative value in cents with two decimals: 12345n -> `123.45`. */
function centsText(cents: bigint): string {
  const digits = cents.toString().padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/**
 * The value in EUR of a side, in cents: an amount in EUR at its face value, another fiat currency (CHF) at its stored
 * rate in EUR, BTC at the stored price; else null.
 */
function eurValue(side: Side, prices: Prices): bigint | null {
  if ('currency' in side.unit) {
    if (side.unit.currency === 'EUR') {
      return (side.units + 5n * 10n ** 15n) / 10n ** 16n;
    }
    const rate = prices.fiatEurPrices?.[side.unit.currency];
    const asset = { id: unitKey(side.unit), symbol: side.unit.currency, decimals: SCALE };
    return rate ? fiatCents({ asset, units: side.units }, rate.price) : null;
  }
  if (side.unit.assetId === STORED_PRICE_ASSET_ID && prices.eurPrice) {
    const asset = { id: side.unit.assetId, symbol: 'BTC', decimals: SCALE };
    return fiatCents({ asset, units: side.units }, prices.eurPrice.price);
  }
  return null;
}

/** The chain transaction id of the entry that moved the wallet's side `direction`, else its first one. */
function txidOf(entry: HistoryEntryDetail, direction: 'in' | 'out' | 'self'): string {
  const match = entry.chainTransactions.find((tx) => tx.direction === direction) ?? entry.chainTransactions[0];
  return match ? match.txId : '';
}

type RowParts = {
  type: string;
  buy?: Side;
  sell?: Side;
  fee?: Side;
  txid: string;
  /** Values in EUR cents; null leaves the column empty. */
  buyValue: bigint | null;
  sellValue: bigint | null;
};

function row(entry: HistoryEntryDetail, parts: RowParts): CoinTrackingRow {
  const fee = parts.fee && parts.fee.units > 0n ? parts.fee : undefined;
  return {
    type: parts.type,
    buyAmount: parts.buy ? unitsDecimal(parts.buy.units, SCALE) : '',
    buyAsset: parts.buy ? unitSymbol(parts.buy.unit) : '',
    sellAmount: parts.sell ? unitsDecimal(parts.sell.units, SCALE) : '',
    sellAsset: parts.sell ? unitSymbol(parts.sell.unit) : '',
    fee: fee ? unitsDecimal(fee.units, SCALE) : '',
    feeAsset: fee ? unitSymbol(fee.unit) : '',
    exchange: COINTRACKING_EXCHANGE,
    tradeGroup: '',
    comment: entry.dfxReference ? `DFX ${entry.dfxReference}` : '',
    date: valuationTime(entry).toISOString(),
    txid: parts.txid,
    buyValueInEur: parts.buyValue === null ? '' : centsText(parts.buyValue),
    sellValueInEur: parts.sellValue === null ? '' : centsText(parts.sellValue),
  };
}

/** A row that moved one side only: an incoming (`buy`) or an outgoing (`sell`) amount. */
function oneSided(
  entry: HistoryEntryDetail,
  type: string,
  side: 'buy' | 'sell',
  amount: Side,
  prices: Prices,
  fee?: Side,
): CoinTrackingRow {
  const value = eurValue(amount, prices);
  return row(entry, {
    type,
    [side]: amount,
    fee,
    txid: txidOf(entry, side === 'buy' ? 'in' : 'out'),
    buyValue: side === 'buy' ? value : null,
    sellValue: side === 'sell' ? value : null,
  });
}

/**
 * What left the wallet on the side `input`: the amount paid plus the wallet's own network fee in the same unit (the
 * history states a payment without its network fee), and that network fee. CoinTracking books the buy and sell amounts
 * as the change of the balance; the fee column is information only ("Entering Fees" of CoinTracking), so a fee in the
 * unit of the side belongs into its amount.
 */
function outflow(entry: HistoryEntryDetail, input: Side): { sold: Side; network: Side } {
  const network = { unit: input.unit, units: feesIn(entry, input, isNetwork) };
  return { sold: { unit: input.unit, units: input.units + network.units }, network };
}

/**
 * A buy, a sell, or a swap as a trade: what left the wallet (the amount paid, in which the fees DFX charged are
 * included, plus the wallet's own network fee in that unit) is sold, the output is bought, and the fees DFX charged
 * plus that network fee are named as the fee. A trade against a fiat currency has the EUR value of its fiat side on
 * both sides (EUR at face value, CHF at its stored rate in EUR; the amount DFX booked defines the trade's value); a
 * trade against CHF without a stored rate, and a trade without a fiat side, have each side's own value.
 */
function trade(entry: HistoryEntryDetail, input: Side, output: Side, prices: Prices): CoinTrackingRow {
  const { sold, network } = outflow(entry, input);
  const fee = { unit: input.unit, units: feesIn(entry, input, isIncluded) + network.units };
  const soldValue = eurValue(sold, prices);
  const boughtValue = eurValue(output, prices);
  const eurSide = 'currency' in sold.unit ? soldValue : 'currency' in output.unit ? boughtValue : null;
  return row(entry, {
    type: 'Trade',
    buy: output,
    sell: sold,
    fee,
    txid: txidOf(entry, entry.kind === 'buy' ? 'in' : 'out'),
    buyValue: eurSide ?? boughtValue,
    sellValue: eurSide ?? soldValue,
  });
}

/**
 * The CoinTracking row of one completed entry, or null when it moved nothing of the wallet (for example a transfer
 * between its own addresses without a fee). An entry of the fiat balance has a fiat leg only: a deposit and credited
 * sale proceeds are a `Deposit` of the currency, a payout and a buy from the balance (whose crypto arrives as an entry
 * of its own) a `Withdrawal` of it.
 */
export function cointrackingRow(item: ExportEntry): CoinTrackingRow | null {
  const { entry } = item;
  const prices: Prices = item;
  const input = sideOf(entry, 'out');
  const output = sideOf(entry, 'in');
  switch (entry.kind) {
    case 'buy':
    case 'sell':
    case 'swap':
      if (input && output) {
        return trade(entry, input, output, prices);
      }
      if (input) {
        const { sold, network } = outflow(entry, input);
        return oneSided(entry, 'Withdrawal', 'sell', sold, prices, network);
      }
      return output ? oneSided(entry, 'Deposit', 'buy', output, prices) : null;
    case 'referral':
      return output ? oneSided(entry, 'Reward / Bonus', 'buy', output, prices) : null;
    case 'payout':
      // A bank payout from the fiat balance of the linked DFX account: the currency leaves the balance.
      return input ? oneSided(entry, 'Withdrawal', 'sell', input, prices) : null;
    case 'deposit':
    case 'receive':
      return output ? oneSided(entry, 'Deposit', 'buy', output, prices) : null;
    case 'send': {
      if (!input) {
        return null;
      }
      const { sold, network } = outflow(entry, input);
      return oneSided(entry, 'Withdrawal', 'sell', sold, prices, network);
    }
    case 'self': {
      const fee = entry.fees.find((each) => each.kind === 'network' && each.assetId !== undefined);
      const paid = fee ? { unit: { assetId: fee.assetId as string }, units: scaled(fee.amount) } : null;
      if (!paid || paid.units === 0n) {
        return null;
      }
      return row(entry, {
        type: 'Other Fee',
        sell: paid,
        txid: txidOf(entry, 'self'),
        buyValue: null,
        sellValue: eurValue(paid, prices),
      });
    }
  }
}

/** The rows of the export, in the order of the entries (newest first); only completed entries, by the scope. */
export function cointrackingRows(entries: readonly ExportEntry[], scope: CoinTrackingScope): CoinTrackingRow[] {
  return entries
    .filter(({ entry }) => entry.state === 'completed')
    .filter(({ entry }) => scope === 'all' || !DFX_EXPORTED_KINDS.has(entry.kind))
    .map(cointrackingRow)
    .filter((each): each is CoinTrackingRow => each !== null);
}

/**
 * One CSV field: quoted when it holds a comma, a quote, or a line break; a field that a spreadsheet would read as a
 * formula (it starts with `=`, `+`, `-`, `@`, a tab, or a carriage return) is prefixed with an apostrophe first.
 */
export function csvField(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** The CSV file: the header line and one line per row, each ended by CRLF. */
export function cointrackingCsv(rows: readonly CoinTrackingRow[]): string {
  const lines = [
    COINTRACKING_COLUMNS.join(','),
    ...rows.map((each) => COINTRACKING_COLUMNS.map((column) => csvField(each[column])).join(',')),
  ];
  return lines.map((line) => `${line}\r\n`).join('');
}
