import {
  MAX_FIAT_CENTS,
  fiatAssetId,
  fiatPriceAsset,
  formatCents,
  isFiatCurrency,
  isFiatMovementType,
  toCents,
} from '../../src/fiat/fiat-model';

describe('fiat amounts', () => {
  it.each([
    ['12.30', 1230n],
    ['12.3', 1230n],
    ['12', 1200n],
    [' 7.05 ', 705n],
    ['-0.5', -50n],
    ['1.2300', 123n],
    ['0', 0n],
    [12.3, 1230n],
    [0.1, 10n],
    [-4, -400n],
    ['999999999999999999.99', MAX_FIAT_CENTS],
  ])('reads %p as %p cents', (value, cents) => {
    expect(toCents(value)).toBe(cents);
  });

  it.each([
    ['12.345'],
    [0.30000000000000004],
    [1e21],
    [1e-7],
    [Number.NaN],
    [Number.POSITIVE_INFINITY],
    ['1,5'],
    [''],
    ['.5'],
    ['1e3'],
    ['1000000000000000000.00'],
    [null],
    [undefined],
    [{}],
    [true],
  ])('refuses %p', (value) => {
    expect(toCents(value)).toBeNull();
  });

  it('formats cents with two places and a sign', () => {
    expect(formatCents(0n)).toBe('0.00');
    expect(formatCents(5n)).toBe('0.05');
    expect(formatCents(123456n)).toBe('1234.56');
    expect(formatCents(-1205n)).toBe('-12.05');
  });

  it('names the currencies, movement types, and portfolio assets', () => {
    expect(isFiatCurrency('EUR')).toBe(true);
    expect(isFiatCurrency('CHF')).toBe(true);
    expect(isFiatCurrency('USD')).toBe(false);
    expect(isFiatCurrency(1)).toBe(false);
    expect(isFiatMovementType('BuySettled')).toBe(true);
    expect(isFiatMovementType('Refund')).toBe(false);
    expect(isFiatMovementType(undefined)).toBe(false);
    expect(fiatAssetId('EUR')).toBe('fiat:EUR');
    expect(fiatPriceAsset('CHF')).toBe('chf');
  });
});
