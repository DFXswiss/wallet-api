import type { ReceiptAsset } from '../receipts/receipt-document';

/**
 * The amounts of the merged history (src/dfx-history/history-entry.ts) are positive decimal strings, as the DFX API
 * and the wallet's chain data give them. This module turns them into exact integers for the receipts and the export:
 * no amount goes through a floating-point number.
 */

const DECIMAL = /^(\d+)(?:\.(\d+))?$/;

/** The fraction digits of a decimal string, 0 for anything that is not one. */
export function fractionDigits(amount: string): number {
  return DECIMAL.exec(amount)?.[2]?.length ?? 0;
}

/**
 * A non-negative decimal string as an integer of `decimals` fraction digits, rounded half up beyond them; null for
 * anything that is not such a string.
 */
export function decimalUnits(amount: string, decimals: number): bigint | null {
  const match = DECIMAL.exec(amount);
  if (!match) {
    return null;
  }
  const fraction = match[2] ?? '';
  const units = BigInt(match[1] + fraction.slice(0, decimals).padEnd(decimals, '0'));
  return fraction.length > decimals && fraction[decimals] >= '5' ? units + 1n : units;
}

/** An integer of `decimals` fraction digits as a plain decimal string without trailing zeros: (150000n, 8) -> `0.0015`. */
export function unitsDecimal(units: bigint, decimals: number): string {
  const digits = units.toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

/** The unit of an amount of the history: a fiat currency (ISO code) or an asset id `<network id>:<symbol>`. */
export type HistoryUnit = { currency: string } | { assetId: string };

/** The fiat currencies have two decimals; BTC has eight on every network. */
const FIAT_DECIMALS = 2;
const BTC_DECIMALS = 8;
/** Other assets keep the decimals their amounts have, at most this many. */
const MAX_DECIMALS = 18;

export const unitKey = (unit: HistoryUnit): string => ('currency' in unit ? `fiat:${unit.currency}` : unit.assetId);

/** The symbol of a unit: the currency code, or the part of the asset id after the network. */
export function unitSymbol(unit: HistoryUnit): string {
  if ('currency' in unit) {
    return unit.currency;
  }
  const colon = unit.assetId.lastIndexOf(':');
  return colon >= 0 ? unit.assetId.slice(colon + 1) : unit.assetId;
}

/**
 * The receipt asset of a unit. The id of a fiat currency is `fiat:<code>`, which no network id of the asset registry
 * takes. `amounts` are every amount of this unit on the receipt: an asset other than BTC is printed with as many
 * decimals as the longest of them.
 */
export function unitAsset(unit: HistoryUnit, amounts: readonly string[]): ReceiptAsset {
  const symbol = unitSymbol(unit);
  let decimals: number;
  if ('currency' in unit) {
    decimals = FIAT_DECIMALS;
  } else if (symbol === 'BTC') {
    decimals = BTC_DECIMALS;
  } else {
    decimals = Math.min(MAX_DECIMALS, Math.max(0, ...amounts.map(fractionDigits)));
  }
  return { id: unitKey(unit), symbol, decimals };
}
