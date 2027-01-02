import { balanceFiat, satsToFiat } from '../../src/spark/spark-balance-fiat';

const NOW = Date.parse('2026-12-11T12:00:00.000Z');
const quote = (currency: string, price: number, syncedAgoMs = 5000, sourceAgoMs = 10_000) => ({
  currency,
  price,
  sourceTime: new Date(NOW - sourceAgoMs),
  syncedAt: new Date(NOW - syncedAgoMs),
});

describe('the fiat value of sats', () => {
  it.each([
    [100_000_000, 72514.31, '72514.31'],
    [1, 72514.31, '0.00'],
    [0, 72514.31, '0.00'],
    [2500, 72514.31, '1.81'],
    [14_480, 72514.31, '10.50'],
    [100_000, 100_000, '100.00'],
    [1000, 100_000, '1.00'],
    [10, 100_000, '0.01'],
    // Half a cent rounds up, less than half down.
    [5, 100_000, '0.01'],
    [4, 100_000, '0.00'],
    [15, 100_000, '0.02'],
    [2_100_000_000_000_000, 123456.789, '2592592569000.00'],
    [123_456_789, 0.5, '0.62'],
  ])('values %s sats at %s as %s', (sats, price, value) => {
    expect(satsToFiat(sats, price)).toBe(value);
  });

  it('does not go through floating-point arithmetic', () => {
    // As floats, 0.07 * 100 is 7.000000000000001 and 1.15 * 100 is 114.99999999999999.
    expect(satsToFiat(100_000_000, 0.07)).toBe('0.07');
    expect(satsToFiat(100_000_000, 1.15)).toBe('1.15');
    expect(satsToFiat(300_000_000, 0.1)).toBe('0.30');
  });

  it.each([1e-9, 1e21, Number.NaN, Number.POSITIVE_INFINITY, -1])('answers nothing for the price %s', (price) => {
    expect(satsToFiat(1000, price)).toBeUndefined();
  });
});

describe('the fiat value of the balance', () => {
  it('values the balance in every currency with a fresh price, with the oldest source time of those prices', () => {
    const quotes = [quote('chf', 72514.31, 5000, 20_000), quote('eur', 77810.2, 5000, 30_000), quote('usd', 90233.5)];
    expect(balanceFiat(2500, quotes, NOW)).toEqual({
      chf: '1.81',
      eur: '1.95',
      usd: '2.26',
      priceTime: new Date(NOW - 30_000).toISOString(),
      stale: false,
    });
    expect(balanceFiat(0, quotes, NOW)).toMatchObject({ chf: '0.00', eur: '0.00', usd: '0.00', stale: false });
  });

  it('gives no value for a currency whose price is missing or older than 120 seconds, and says so', () => {
    const quotes = [quote('chf', 72514.31, 120_000), quote('eur', 77810.2, 120_001, 1000), quote('gbp', 60000)];
    expect(balanceFiat(2500, quotes, NOW)).toEqual({
      chf: '1.81',
      eur: null,
      usd: null,
      // The time of the price that was used, not of the one that was too old.
      priceTime: new Date(NOW - 10_000).toISOString(),
      stale: true,
    });
  });

  it('gives no value at all without a fresh price, and none for a price it cannot read exactly', () => {
    expect(balanceFiat(2500, [], NOW)).toEqual({ chf: null, eur: null, usd: null, priceTime: null, stale: true });
    expect(balanceFiat(2500, [quote('chf', 1, 3_600_000)], NOW)).toEqual({
      chf: null,
      eur: null,
      usd: null,
      priceTime: null,
      stale: true,
    });
    expect(balanceFiat(2500, [quote('chf', 1e-9), quote('eur', 2), quote('usd', 3)], NOW)).toMatchObject({
      chf: null,
      eur: '0.00',
      stale: true,
    });
  });
});
