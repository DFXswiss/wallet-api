import { fiatCents, fiatToSats, readFiatAmount, sameFiatAmount } from '../../src/spark/spark-fiat';

describe('fiat amounts of a Spark send', () => {
  it.each([
    ['1', 100n],
    ['0.01', 1n],
    ['0.1', 10n],
    ['10.5', 1050n],
    ['10.50', 1050n],
    ['999999999.99', 99_999_999_999n],
    ['120', 12_000n],
  ])('counts %s in cents', (amount, cents) => {
    expect(fiatCents(amount)).toBe(cents);
  });

  it.each([
    ['zero', '0'],
    ['zero with decimals', '0.00'],
    ['three decimal places', '1.005'],
    ['a point without decimals', '1.'],
    ['decimals without a digit before', '.5'],
    ['a leading zero', '01'],
    ['ten digits before the point', '1000000000'],
    ['a sign', '-1'],
    ['a plus sign', '+1'],
    ['an exponent', '1e3'],
    ['a comma', '1,50'],
    ['a currency', '1 chf'],
    ['a space', ' 1'],
    ['nothing', ''],
    ['a number', 10.5],
    ['null', null],
    ['undefined', undefined],
  ])('refuses %s', (_label, amount) => {
    expect(fiatCents(amount)).toBeUndefined();
  });

  it('reads amountFiat only with an amount and a currency of price_quote', () => {
    expect(readFiatAmount({ amount: '10.50', currency: 'chf' })).toEqual({ amount: '10.50', currency: 'chf' });
    expect(readFiatAmount({ amount: '1', currency: 'eur', note: 'x' })).toEqual({ amount: '1', currency: 'eur' });
    expect(readFiatAmount({ amount: '1', currency: 'usd' })).toEqual({ amount: '1', currency: 'usd' });
    for (const value of [
      { amount: '1', currency: 'gbp' },
      { amount: '1', currency: 'CHF' },
      { amount: '1' },
      { currency: 'chf' },
      { amount: '0', currency: 'chf' },
      { amount: 1, currency: 'chf' },
      {},
      [],
      null,
      undefined,
      '1 chf',
      1,
    ]) {
      expect(readFiatAmount(value)).toBeUndefined();
    }
  });

  it('knows the same amount in two spellings', () => {
    expect(sameFiatAmount('10.5', '10.50')).toBe(true);
    expect(sameFiatAmount('10', '10.00')).toBe(true);
    expect(sameFiatAmount('10.50', '10.51')).toBe(false);
    expect(sameFiatAmount('1', '10')).toBe(false);
  });
});

describe('the conversion of a fiat amount to sats', () => {
  it.each([
    // amount, price of one bitcoin, sats
    ['100000', 100_000, 100_000_000],
    ['1', 100_000, 1000],
    ['0.01', 100_000, 10],
    ['50', 100_000, 50_000],
    ['72514.31', 72514.31, 100_000_000],
    ['10.50', 72514.31, 14_480],
    ['1', 72514.31, 1380],
    ['0.01', 72514.31, 14],
    // Exactly a whole number of sats: not rounded any further.
    ['0.25', 25_000, 1000],
    ['1', 0.5, 200_000_000],
    // The smallest remainder still rounds up: 1 / 3 BTC.
    ['1', 3, 33_333_334],
    ['0.01', 99_999_999, 1],
    // 9999.9999999 BTC.
    ['999999999.99', 100_000, 999_999_999_990],
  ])('converts %s at %s to %s sats, rounded up once', (amount, price, sats) => {
    expect(fiatToSats(amount, price)).toBe(sats);
  });

  it('never falls short of the amount, and never by a sat more than needed', () => {
    for (const [amount, price] of [
      ['10.50', 72514.31],
      ['0.07', 91234.5],
      ['1234.56', 63999.99],
      ['19.99', 104321.123456],
    ] as const) {
      const sats = BigInt(fiatToSats(amount, price) as number);
      // In units of 10^-14 of the currency, so the check itself stays in whole numbers.
      const cents = BigInt(Math.round(Number(amount) * 100));
      const [whole, fraction = ''] = String(price).split('.');
      const priceMicro = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
      const worth = (count: bigint) => count * priceMicro;
      const asked = cents * 10n ** 12n;
      expect(worth(sats) >= asked).toBe(true);
      expect(worth(sats - 1n) < asked).toBe(true);
    }
  });

  it('does not go through floating-point arithmetic', () => {
    // 0.1 + 0.2 style: 0.3 at a price of 0.1 is exactly 3 BTC; as floats, 0.3 / 0.1 is 2.9999999999999996.
    expect(fiatToSats('0.3', 0.1)).toBe(300_000_000);
    expect(fiatToSats('0.07', 0.01)).toBe(700_000_000);
    expect(fiatToSats('4.35', 0.01)).toBe(43_500_000_000);
  });

  it.each([
    ['a price of zero', '1', 0],
    ['a negative price', '1', -1],
    ['a price in exponent form', '1', 1e-9],
    ['a price too large to be written plainly', '1', 1e21],
    ['no price', '1', Number.NaN],
    ['an endless price', '1', Number.POSITIVE_INFINITY],
    ['an amount worth more than all bitcoin', '999999999.99', 0.01],
    ['an amount that is none', 'abc', 100_000],
  ])('answers nothing for %s', (_label, amount, price) => {
    expect(fiatToSats(amount, price)).toBeUndefined();
  });

  it('answers all bitcoin, and no more', () => {
    expect(fiatToSats('21000000', 1)).toBe(2_100_000_000_000_000);
    expect(fiatToSats('21000000.01', 1)).toBeUndefined();
  });
});
