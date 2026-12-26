import { walletError } from '../common/wallet-error';

/**
 * The DFX sale a payment pays (README.md, "Sales"): the wallet names it when it prepares the payment of a sale (the
 * Sell page of the app), and it stays with the payment, its speed-ups, the account answer and the merged history. So the
 * wallet knows from the first second that the payment is a sale of BTC for fiat, not a payment to a third party, before
 * DFX's history names its pay-in.
 *
 * - `currency`: the fiat currency DFX pays out, three capital letters (`EUR`, `CHF`, ...).
 * - `amount`: the proceeds DFX quoted, a positive decimal string with at most 2 decimals. It is a quote: DFX fixes the
 *   rate when it processes the sale, and the history then shows DFX's amount instead.
 * - `payoutAccount`: the account DFX pays to, masked on the device to its country code and last four characters
 *   (`CH…2957`), or null. The full IBAN never reaches this service.
 */
export type BitcoinSale = {
  currency: string;
  amount: string;
  payoutAccount: string | null;
};

const CURRENCY = /^[A-Z]{3}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$/;
/** The masked payout account: two letters, the ellipsis `…` (U+2026), four letters or digits. */
export const PAYOUT_ACCOUNT = /^[A-Z]{2}…[A-Z0-9]{4}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The `sale` of a prepare, checked: absent is no sale (undefined); anything but an object with exactly a valid
 * `currency`, `amount` above zero and an optional `payoutAccount` (masked, or null) answers 400 `SaleInvalid`.
 */
export function parseSale(value: unknown): BitcoinSale | undefined {
  return value === undefined ? undefined : checkSale(value);
}

/** A present `sale`, checked as {@link parseSale} says: the sale, or 400 `SaleInvalid`. */
function checkSale(value: unknown): BitcoinSale {
  if (!isRecord(value) || Object.keys(value).some((key) => !['currency', 'amount', 'payoutAccount'].includes(key))) {
    throw walletError(400, 'SaleInvalid');
  }
  const { currency, amount, payoutAccount } = value;
  if (
    typeof currency !== 'string' ||
    !CURRENCY.test(currency) ||
    typeof amount !== 'string' ||
    !AMOUNT.test(amount) ||
    Number(amount) <= 0 ||
    (payoutAccount !== undefined &&
      payoutAccount !== null &&
      (typeof payoutAccount !== 'string' || !PAYOUT_ACCOUNT.test(payoutAccount)))
  ) {
    throw walletError(400, 'SaleInvalid');
  }
  return { currency, amount, payoutAccount: (payoutAccount as string | null | undefined) ?? null };
}

/**
 * A stored `sale` (jsonb) read back: the same shape {@link parseSale} wrote, or null for none and for anything else (a
 * row written by hand), so a broken row never breaks an answer.
 */
export function storedSale(value: unknown): BitcoinSale | null {
  try {
    return value === null || value === undefined ? null : checkSale(value);
  } catch {
    return null;
  }
}

/** The rows of the account answer's history with the sale of their payment (`sales`, by txid), others unchanged. */
export function historyWithSales<T extends { txid: string }>(
  history: readonly T[],
  sales: ReadonlyMap<string, BitcoinSale>,
): (T & { sale?: BitcoinSale })[] {
  return history.map((row) => {
    const sale = sales.get(row.txid);
    return sale ? { ...row, sale } : row;
  });
}
