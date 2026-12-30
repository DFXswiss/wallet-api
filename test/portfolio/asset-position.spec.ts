import { sharesOf } from '../../src/portfolio/asset-position.service';

// The position over the database: asset-position.db-spec.ts.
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
