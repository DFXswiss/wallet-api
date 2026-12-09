import type { PriceCurrency } from '../prices/price-periods';
import type { ReceiptTextKey } from './receipt-texts';

/**
 * The document model of a receipt, independent of the kind of transaction (a chain transaction of the wallet, or a
 * business transaction of DFX: a buy, sell, swap, fiat deposit, or referral reward). A builder of one kind fills it
 * from rows of the database of wallet-api; `renderReceiptPdf` (receipt-pdf.ts) turns it into a PDF in one of the
 * receipt languages. The model holds no
 * translated text: labels are keys of the text catalog (receipt-texts.ts, one entry per language), and verbatim values
 * (ids, addresses, hashes) are `text` values that are printed as they are. Numbers are formatted by the renderer for
 * the language, and fiat values are computed by the renderer from the amounts and the rate of their asset in the
 * valuation, so every receipt states its fiat values the same way.
 *
 * Nothing of a request goes into a document except the enumerated currency and language: the builders take ids,
 * amounts, and times from the database only.
 */

/** The languages of a receipt. English is the language when none is asked for. */
export const RECEIPT_LANGUAGES = ['de', 'en', 'fr', 'it'] as const;
export type ReceiptLanguage = (typeof RECEIPT_LANGUAGES)[number];
export const DEFAULT_RECEIPT_LANGUAGE: ReceiptLanguage = 'en';

/** The fiat currency a receipt states its values in, lower case: `chf`, `eur`, or `usd`. */
export type ReceiptCurrency = PriceCurrency;

/** An asset as the asset registry names it: `id` is `<network id>:<symbol>`, for example `Bitcoin:BTC`. */
export type ReceiptAsset = {
  id: string;
  symbol: string;
  /** Decimal places of one whole unit: 8 for BTC (1 BTC = 100,000,000 sats). */
  decimals: number;
};

/** An amount without sign, as an integer in the smallest unit of its asset. */
export type ReceiptAmount = { asset: ReceiptAsset; units: bigint };

/** A value of a field. */
export type ReceiptValue =
  /** Printed as it is, for example a transaction id; `monospace` for ids and addresses. */
  | { kind: 'text'; text: string; monospace?: boolean }
  /** A text of the catalog, translated. */
  | { kind: 'label'; key: ReceiptTextKey }
  /** A point in time, printed in UTC in the format of the language. */
  | { kind: 'time'; time: Date }
  /** A whole number, grouped in the format of the language. */
  | { kind: 'integer'; value: number }
  /** An amount of an asset, with its symbol. */
  | { kind: 'amount'; amount: ReceiptAmount };

/** One labelled row. */
export type ReceiptField = { label: ReceiptTextKey; value: ReceiptValue };

/** A group of rows under a heading, for example one chain transaction with its id, block, and confirmations. */
export type ReceiptSection = { title: ReceiptTextKey; fields: ReceiptField[] };

/**
 * One line of the amounts table: what moved, in which direction from the wallet's point of view (`credit` is printed
 * with `+`, `debit` with `-`, `neutral` without a sign: an amount that moved within the wallet), and how much.
 * `detail` is printed below the label as it is (for example the address an amount went to).
 */
export type ReceiptLine = {
  label: ReceiptTextKey;
  detail?: string;
  direction: 'credit' | 'debit' | 'neutral';
  amount: ReceiptAmount;
};

/**
 * The rate of the valuation: the price of one whole unit of `asset` in `currency`, as stored in the database, with
 * the time the price is of. Never estimated: a builder that has no stored price for the time gives `missing`.
 */
export type ReceiptRate = { asset: ReceiptAsset; currency: ReceiptCurrency; price: number; time: Date };

/** A rate of the valuation with the text of its source, for example `valuation.source.storedHistory`. */
export type ReceiptSourcedRate = { rate: ReceiptRate; source: ReceiptTextKey };

/** Why a receipt states no fiat value; each reason is a text of the catalog (`valuation.missing.<reason>`). */
export type ReceiptValuationMissing =
  | 'noPriceAtTime'
  | 'notConfirmed'
  | 'noTransactionTime'
  | 'testNetwork'
  | 'notCompleted';

/**
 * `rate` values the lines of its asset. A receipt with amounts of several assets (a buy pays fiat and receives BTC)
 * names one rate per further asset in `furtherRates`, each for a different asset; a line whose asset has no rate is
 * printed without a fiat value. A receipt of one asset has no further rates.
 */
export type ReceiptValuation =
  | {
      state: 'valued';
      currency: ReceiptCurrency;
      rate: ReceiptRate;
      source: ReceiptTextKey;
      furtherRates?: ReceiptSourcedRate[];
    }
  | { state: 'missing'; currency: ReceiptCurrency; reason: ReceiptValuationMissing };

export type ReceiptDocument = {
  /** The heading, for example `title.chainTransaction`. */
  title: ReceiptTextKey;
  /** The receipt number, printed as it is; the same transaction always has the same reference. */
  reference: string;
  /** When the receipt was issued (the time of the request). */
  issuedAt: Date;
  /** The state of the transaction, for example `status.confirmed` or `status.pending`. */
  status: ReceiptTextKey;
  /** Rows under the heading: wallet, network, type, time of the transaction. */
  overview: ReceiptField[];
  /** The amounts table, in order. */
  lines: ReceiptLine[];
  /** The wallet's net change, printed bold below the lines; null when the lines say it all. */
  total: ReceiptLine | null;
  valuation: ReceiptValuation;
  /** The transactions of the receipt, one section each (chain transactions with their ids). */
  references: ReceiptSection[];
  /** Remarks printed at the end, in order. */
  notes: ReceiptTextKey[];
};
