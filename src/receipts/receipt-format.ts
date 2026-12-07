/*
 * The grouping of whole numbers with an apostrophe (`groupDigits`) and the layout idea of the receipt (receipt-pdf.ts)
 * are ported from LedgerReport (ledgerreport.com), its balance report and `formatSwissNumber`:
 *
 * MIT License
 *
 * Copyright (c) 2026 LedgerReport
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import type { ReceiptAmount, ReceiptLanguage } from './receipt-document';

/**
 * Number and time formats of the receipt languages. They are written out here instead of taken from `Intl`, so a
 * receipt does not change with the ICU data of the Node.js version: the same rows give the same document.
 * - `de`, `it`: Swiss style, `1'234.56` (the format of LedgerReport's report);
 * - `fr`: `1 234,56` with a no-break space (U+00A0, which the standard fonts can draw);
 * - `en`: `1,234.56`.
 * Times are always UTC and say so: `2026-11-30 14:05:09 UTC` in English, `30.11.2026 14:05:09 UTC` otherwise.
 */
type NumberFormat = { group: string; decimal: string };

const NO_BREAK_SPACE = '\u00a0';

const NUMBER_FORMATS: Readonly<Record<ReceiptLanguage, NumberFormat>> = Object.freeze({
  de: { group: "'", decimal: '.' },
  en: { group: ',', decimal: '.' },
  fr: { group: NO_BREAK_SPACE, decimal: ',' },
  it: { group: "'", decimal: '.' },
});

/** Groups the digits of a whole number in threes: `1234567` -> `1'234'567`. */
export function groupDigits(digits: string, separator: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, separator);
}

/** A non-negative integer of the smallest unit as a decimal with all `decimals` places: (150000n, 8) -> `0.00150000`. */
function decimalParts(units: bigint, decimals: number): { whole: string; fraction: string } {
  const digits = units.toString().padStart(decimals + 1, '0');
  return { whole: digits.slice(0, digits.length - decimals), fraction: digits.slice(digits.length - decimals) };
}

function joinParts(whole: string, fraction: string, language: ReceiptLanguage): string {
  const format = NUMBER_FORMATS[language];
  const grouped = groupDigits(whole, format.group);
  return fraction.length > 0 ? `${grouped}${format.decimal}${fraction}` : grouped;
}

/** An amount with all decimals of its asset and its symbol, for example `0.00150000 BTC`. */
export function formatAmount(amount: ReceiptAmount, language: ReceiptLanguage): string {
  const { whole, fraction } = decimalParts(amount.units, amount.asset.decimals);
  return `${joinParts(whole, fraction, language)} ${amount.asset.symbol}`;
}

/** A non-negative whole number, grouped: `1'234`. */
export function formatInteger(value: number, language: ReceiptLanguage): string {
  return joinParts(String(Math.trunc(value)), '', language);
}

/** A non-negative fiat value in cents with its currency, for example `108.77 CHF`; the sign is the caller's. */
export function formatCents(cents: bigint, currency: string, language: ReceiptLanguage): string {
  const { whole, fraction } = decimalParts(cents, 2);
  return `${joinParts(whole, fraction, language)} ${currency.toUpperCase()}`;
}

/**
 * The rate of a receipt: the stored price of one whole unit, rounded half up to cents. The receipt prints this rate and
 * computes every fiat value with it, so each value is the amount times the stated rate.
 */
export function rateCents(price: number): bigint {
  return BigInt(Math.round(price * 100));
}

/**
 * The value of a non-negative amount at the rate of `price` (one whole unit in fiat, taken as `rateCents`) in cents,
 * rounded half up. Computed in whole numbers, so the value is exact for any amount.
 */
export function fiatCents(amount: ReceiptAmount, price: number): bigint {
  const numerator = amount.units * rateCents(price);
  const denominator = 10n ** BigInt(amount.asset.decimals);
  return (numerator * 2n + denominator) / (2n * denominator);
}

/** The rate of `price` as the receipt states it, in cents: `72'000.50 CHF`. */
export function formatPrice(price: number, currency: string, language: ReceiptLanguage): string {
  return formatCents(rateCents(price), currency, language);
}

const pad = (value: number) => String(value).padStart(2, '0');

/** A point in time in UTC. */
export function formatTime(time: Date, language: ReceiptLanguage): string {
  const date =
    language === 'en'
      ? `${time.getUTCFullYear()}-${pad(time.getUTCMonth() + 1)}-${pad(time.getUTCDate())}`
      : `${pad(time.getUTCDate())}.${pad(time.getUTCMonth() + 1)}.${time.getUTCFullYear()}`;
  return `${date} ${pad(time.getUTCHours())}:${pad(time.getUTCMinutes())}:${pad(time.getUTCSeconds())} UTC`;
}
