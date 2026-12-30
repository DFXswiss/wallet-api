import { bip21AmountSats, isBip21, parseBip21 } from '../../src/destination/bip21';

describe('BIP-21 amounts', () => {
  it.each([
    ['1', 100_000_000],
    ['0.001', 100_000],
    ['0.00000001', 1],
    ['20.3', 2_030_000_000],
    ['.5', 50_000_000],
    ['5.', 500_000_000],
    ['0', 0],
    ['0.0', 0],
    ['000.10000000', 10_000_000],
    ['0.100000000000', 10_000_000],
    ['21000000', 2_100_000_000_000_000],
    // Sums that a float gets wrong: 0.1 + 0.2 BTC, and the largest amount with every decimal place.
    ['0.30000000', 30_000_000],
    ['20999999.99999999', 2_099_999_999_999_999],
    ['0.29', 29_000_000],
    ['1.15', 115_000_000],
  ])('converts %s BTC exactly', (text, sats) => {
    expect(bip21AmountSats(text)).toBe(sats);
  });

  it.each([
    ['a ninth decimal place that counts', '0.000000001'],
    ['half a sat', '0.123456785'],
    ['more than all bitcoin', '21000000.00000001'],
    ['far more than all bitcoin', '9'.repeat(40)],
    ['an exponent', '1e-3'],
    ['a sign', '-1'],
    ['a plus sign', '+1'],
    ['a comma', '0,001'],
    ['two points', '1.0.0'],
    ['a point alone', '.'],
    ['nothing', ''],
    ['a unit', '1 BTC'],
    ['hexadecimal', '0x10'],
    ['a space', ' 1'],
  ])('refuses %s', (_label, text) => {
    expect(bip21AmountSats(text)).toBeUndefined();
  });
});

describe('BIP-21 URIs', () => {
  it('knows a BIP-21 URI by its scheme, in any letter case', () => {
    expect(isBip21('bitcoin:bc1qexample')).toBe(true);
    expect(isBip21('BITCOIN:BC1QEXAMPLE')).toBe(true);
    expect(isBip21('Bitcoin:')).toBe(true);
    expect(isBip21('bitcoincash:qexample')).toBe(false);
    expect(isBip21(' bitcoin:bc1qexample')).toBe(false);
    expect(isBip21('bc1qexample')).toBe(false);
    expect(parseBip21('bc1qexample')).toBeUndefined();
  });

  it('reads an address alone', () => {
    const expected = { address: 'bc1qexample', amountSats: null, lightning: null, unknownRequired: false };
    expect(parseBip21('bitcoin:bc1qexample')).toEqual(expected);
    expect(parseBip21('bitcoin:bc1qexample?')).toEqual(expected);
    expect(parseBip21('BITCOIN:bc1qexample?label=Luke-Jr&message=Donation%20for%20project')).toEqual(expected);
  });

  it('reads the amount, the lightning value and percent-encoded values', () => {
    expect(parseBip21('bitcoin:bc1qexample?amount=0.001&lightning=lnbc1example')).toEqual({
      address: 'bc1qexample',
      amountSats: 100_000,
      lightning: 'lnbc1example',
      unknownRequired: false,
    });
    expect(parseBip21('BITCOIN:BC1QEXAMPLE?AMOUNT=20.3&LIGHTNING=LNBC1EXAMPLE')).toEqual({
      address: 'BC1QEXAMPLE',
      amountSats: 2_030_000_000,
      lightning: 'LNBC1EXAMPLE',
      unknownRequired: false,
    });
    expect(parseBip21('bitcoin:bc1qexample?amount=0%2E5&lightning=lightning%3Alnbc1example')).toMatchObject({
      amountSats: 50_000_000,
      lightning: 'lightning:lnbc1example',
    });
  });

  it('reads a URI without an address, a parameter without a value, and an amount of zero as none', () => {
    expect(parseBip21('bitcoin:?lightning=lnbc1example')).toMatchObject({ address: '', lightning: 'lnbc1example' });
    expect(parseBip21('bitcoin:bc1qexample?lightning')).toMatchObject({ lightning: '' });
    expect(parseBip21('bitcoin:bc1qexample?&label=x&')).toMatchObject({ address: 'bc1qexample', amountSats: null });
    expect(parseBip21('bitcoin:bc1qexample?amount=0')).toMatchObject({ amountSats: null });
    expect(parseBip21('bitcoin:bc1qexample?amount=0.00000000')).toMatchObject({ amountSats: null });
  });

  it('marks a req- parameter', () => {
    expect(parseBip21('bitcoin:bc1qexample?req-somethingyoudontunderstand=50')).toMatchObject({
      unknownRequired: true,
    });
    expect(parseBip21('bitcoin:bc1qexample?amount=1&REQ-other')).toMatchObject({
      amountSats: 100_000_000,
      unknownRequired: true,
    });
    expect(parseBip21('bitcoin:bc1qexample?somethingyoudontunderstand=50&required=1')).toMatchObject({
      unknownRequired: false,
    });
  });

  it.each([
    ['an amount that is no number', 'bitcoin:bc1qexample?amount=abc'],
    ['an amount without a value', 'bitcoin:bc1qexample?amount'],
    ['an amount of less than a sat', 'bitcoin:bc1qexample?amount=0.000000001'],
    ['an amount given twice', 'bitcoin:bc1qexample?amount=1&amount=1'],
    ['an amount given twice in another case', 'bitcoin:bc1qexample?amount=1&AMOUNT=2'],
    ['a lightning value given twice', 'bitcoin:bc1qexample?lightning=a&lightning=b'],
    ['a value that cannot be decoded', 'bitcoin:bc1qexample?label=%E0%A4%A'],
  ])('refuses %s', (_label, uri) => {
    expect(parseBip21(uri)).toBeUndefined();
  });
});
