import { walletCode } from '../bitcoin-fixtures';
import {
  fiatCents,
  formatAmount,
  formatCents,
  formatInteger,
  formatPrice,
  formatTime,
  groupDigits,
  rateUnits,
} from '../../src/receipts/receipt-format';
import { parseReceiptLanguage } from '../../src/receipts/receipt-request';

const BTC = { id: 'Bitcoin:BTC', symbol: 'BTC', decimals: 8 };
const btc = (units: bigint) => ({ asset: BTC, units });

describe('receipt formats', () => {
  it('groups whole numbers in threes', () => {
    expect(groupDigits('1234567', "'")).toBe("1'234'567");
    expect(groupDigits('123', "'")).toBe('123');
  });

  it.each([
    ['de', "1'234.56789012 BTC", "1'234 567", '108.77 CHF'],
    ['it', "1'234.56789012 BTC", "1'234 567", '108.77 CHF'],
    ['en', '1,234.56789012 BTC', '1,234 567', '108.77 CHF'],
    ['fr', '1\u00a0234,56789012 BTC', '1\u00a0234 567', '108,77 CHF'],
  ] as const)('formats amounts, numbers, and fiat in %s', (language, amount, integer, cents) => {
    expect(formatAmount(btc(123456789012n), language)).toBe(amount);
    expect(`${formatInteger(1234, language)} 567`).toBe(integer);
    expect(formatCents(10877n, 'chf', language)).toBe(cents);
  });

  it('writes every decimal of an amount, also below one unit and for zero', () => {
    expect(formatAmount(btc(150_000n), 'en')).toBe('0.00150000 BTC');
    expect(formatAmount(btc(0n), 'de')).toBe('0.00000000 BTC');
    expect(formatAmount({ asset: { id: 'X:X', symbol: 'X', decimals: 0 }, units: 1234n }, 'en')).toBe('1,234 X');
  });

  it('values an amount with exactly the stated rate, the price rounded half up to cents', () => {
    expect(rateUnits(72_000.004)).toEqual({ units: 7_200_000n, decimals: 2 });
    expect(rateUnits(72_000.125)).toEqual({ units: 7_200_013n, decimals: 2 }); // half up
    expect(rateUnits(1_000)).toEqual({ units: 100_000n, decimals: 2 });
    expect(formatPrice(72_000.004, 'chf', 'en')).toBe('72,000.00 CHF');
    // 100 BTC at the stated 72,000.00 CHF: 7,200,000.00 CHF, not 7,200,000.40 from the unrounded price.
    expect(fiatCents(btc(10_000_000_000n), 72_000.004)).toBe(720_000_000n);
    expect(fiatCents(btc(10_000_000_000n), 72_000.125)).toBe(720_001_300n);
  });

  it('values an amount exactly, rounded half up to cents', () => {
    expect(fiatCents(btc(150_000n), 72_000.5)).toBe(10_800n); // 108.00075 -> 108.00
    expect(fiatCents(btc(150_000n), 72_003.34)).toBe(10_801n); // 108.00501 -> 108.01
    expect(fiatCents(btc(50_000n), 1.01)).toBe(0n); // 0.000505 -> 0.00
    expect(fiatCents(btc(500_000n), 1)).toBe(1n); // 0.005 -> 0.01, half up
    expect(fiatCents(btc(1_000n), 72_000.5)).toBe(72n); // 0.720005 -> 0.72
    expect(fiatCents(btc(1n), 50_000)).toBe(0n); // 0.0005 -> 0.00
    expect(fiatCents(btc(1n), 1_000_000)).toBe(1n); // 0.01
    // 21 million BTC at a price far above any market: no precision is lost.
    expect(fiatCents(btc(2_100_000_000_000_000n), 99_999_999.99)).toBe(209_999_999_979_000_000n);
  });

  it('formats a price to cents', () => {
    expect(formatPrice(72_000.5, 'eur', 'de')).toBe("72'000.50 EUR");
  });

  it('keeps six significant digits of a price below 1000, so a cheap asset is valued at its own rate', () => {
    const usdt = { id: 'Ethereum:USDT', symbol: 'USDT', decimals: 6 };
    // 10,000 USDT bought for 7,934 CHF: the rate 0.7934 is stated and used as it is, not as 0.79.
    expect(rateUnits(0.7934)).toEqual({ units: 793_400n, decimals: 6 });
    expect(formatPrice(0.7934, 'chf', 'en')).toBe('0.7934 CHF');
    expect(fiatCents({ asset: usdt, units: 10_000_000_000n }, 0.7934)).toBe(793_400n);
    // A price far below a cent keeps its digits: 10,000,000 units at 0.000004 CHF are 40.00 CHF, not 0.00.
    const shib = { id: 'Ethereum:SHIB', symbol: 'SHIB', decimals: 0 };
    expect(rateUnits(0.000004)).toEqual({ units: 400_000n, decimals: 11 });
    expect(formatPrice(0.000004, 'chf', 'fr')).toBe('0,000004 CHF');
    expect(fiatCents({ asset: shib, units: 10_000_000n }, 0.000004)).toBe(4_000n);
    // Six significant digits, half up; at least the cents; at most 18 decimals.
    expect(formatPrice(12.3456789, 'eur', 'de')).toBe('12.3457 EUR');
    expect(formatPrice(2, 'eur', 'en')).toBe('2.00 EUR');
    expect(rateUnits(1e-30)).toEqual({ units: 0n, decimals: 18 });
    expect(rateUnits(0)).toEqual({ units: 0n, decimals: 6 });
  });

  it('writes times in UTC, ISO order in English and day first otherwise', () => {
    const time = new Date('2026-03-04T05:06:07.890Z');
    expect(formatTime(time, 'en')).toBe('2026-03-04 05:06:07 UTC');
    expect(formatTime(time, 'de')).toBe('04.03.2026 05:06:07 UTC');
    expect(formatTime(time, 'fr')).toBe('04.03.2026 05:06:07 UTC');
  });
});

describe('the language of a receipt request', () => {
  it('is English when none is given', () => {
    expect(parseReceiptLanguage(undefined)).toBe('en');
  });

  it.each(['de', 'en', 'fr', 'it'])('accepts %s', (language) => {
    expect(parseReceiptLanguage(language)).toBe(language);
  });

  it.each([['DE'], ['es'], [''], [['de', 'fr']], [1], [null]])('refuses %p with 400 LanguageInvalid', (raw) => {
    expect(walletCode(() => parseReceiptLanguage(raw))).toEqual({ status: 400, code: 'LanguageInvalid' });
  });
});
