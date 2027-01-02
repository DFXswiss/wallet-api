import { balanceValue, positionValue, sharesOf } from '../../src/portfolio/asset-position.service';

// The position over the database: asset-position.db-spec.ts.
describe('the value of a position', () => {
  it.each<[string, number | null, string | null, number, number | null, number | null]>([
    ['the stored one from 1 on', 108.77, '150000', 8, 72_000, 108.77],
    ['computed where the stored one is rounded to 0', 0, '1', 8, 40_000, 0.0004],
    ['computed where 2 decimals are too few', 0.01, '37', 8, 40_000, 0.0148],
    ['more than 0 for the smallest amount', 0, '1', 18, 0.5, 5e-19],
    ['0 for an amount of 0', 0, '0', 8, 40_000, 0],
    ['unknown without a price', 0, '1', 8, null, null],
    ['unknown without a price, also beside a stored value', 108.77, '150000', 8, null, null],
    ['unknown where the computed one is no finite number', 0, `1${'0'.repeat(308)}`, 0, 40_000, null],
    ['unknown without an amount', null, null, 8, 40_000, null],
    ['unknown while the holding is not valued', null, '1', 8, 40_000, null],
  ])('is %s', (_case, stored, balance, decimals, price, value) => {
    expect(positionValue(stored, balance, decimals, price)).toBe(value);
  });
});

describe('the value of a balance nothing stores a value of', () => {
  const MOST = '9'.repeat(78);

  it.each<[string, string | null, number, number | null, number | null]>([
    ['the balance at the price, with 2 decimals', '3000000000000000000', 18, 2500.56, 7501.68],
    ['that of the unit of the entry', '1500000', 6, 0.8, 1.2],
    ['0 for a balance of 0', '0', 18, 2500, 0],
    ['0 where 2 decimals are too few, which the position then computes', '1', 18, 2500, 0],
    ['a number for the largest balance there is', MOST, 18, 2500, 2.5e63],
    ['unknown where it is no finite number', MOST, 0, 1e300, null],
    ['unknown without a price, never 0', '3000000000000000000', 18, null, null],
    ['unknown without a balance, never 0', null, 18, 2500, null],
  ])('is %s', (_case, balance, decimals, price, value) => {
    const answered = balanceValue(balance, decimals, price);
    if (value === null || value < 1e15) {
      expect(answered).toBe(value);
    } else {
      expect((answered as number) / value).toBeCloseTo(1, 12);
    }
  });

  it('is answered by the position as it is from 1 on, and more exactly below', () => {
    const value = (balance: string, price: number) =>
      positionValue(balanceValue(balance, 18, price), balance, 18, price);
    expect(value('3000000000000000000', 2500)).toBe(7500);
    expect(value('1', 2500)).toBe(2.5e-15);
    expect(value('0', 2500)).toBe(0);
  });
});

describe('the shares of a position', () => {
  it.each<[bigint[], number[]]>([
    [
      [150_000n, 21_000n],
      [87.72, 12.28],
    ],
    [[5n], [100]],
    [
      [5n, 0n],
      [100, 0],
    ],
    // The hundredth that is left goes to the first of equal remainders.
    [
      [1n, 1n, 1n],
      [33.34, 33.33, 33.33],
    ],
    // Two hundredths left, for the two largest remainders.
    [
      [1n, 3n, 3n],
      [14.28, 42.86, 42.86],
    ],
    [
      [1n, 10n ** 30n],
      [0, 100],
    ],
  ])('of %p are %p', (amounts, shares) => {
    expect(sharesOf(amounts)).toEqual(shares);
  });

  it('add up to exactly 100 for any amounts', () => {
    for (let count = 1; count <= 12; count += 1) {
      const amounts = Array.from({ length: count }, (_, index) => BigInt((index + 1) * 7919) ** 3n);
      const hundredths = (sharesOf(amounts) as number[]).map((share) => Math.round(share * 100));
      expect(hundredths.reduce((sum, share) => sum + share, 0)).toBe(10_000);
    }
  });

  it('are not known of nothing', () => {
    expect(sharesOf([0n, 0n])).toBeNull();
  });
});
