import { HttpException } from '@nestjs/common';
import { historyWithSales, parseSale, storedSale } from '../../src/bitcoin/bitcoin-sale';

// README.md "Sales": the sale a payment pays, as `prepare` takes it and the answers give it back.
const SALE = { currency: 'EUR', amount: '10.53', payoutAccount: 'CH…2957' };

function refusal(value: unknown): unknown {
  try {
    parseSale(value);
  } catch (error) {
    expect(error).toBeInstanceOf(HttpException);
    return { status: (error as HttpException).getStatus(), body: (error as HttpException).getResponse() };
  }
  throw new Error('no refusal');
}

describe('bitcoin sale', () => {
  it('takes a valid sale, without or with a null payout account, and none when absent', () => {
    expect(parseSale(undefined)).toBeUndefined();
    expect(parseSale(SALE)).toEqual(SALE);
    expect(parseSale({ currency: 'CHF', amount: '1000' })).toEqual({
      currency: 'CHF',
      amount: '1000',
      payoutAccount: null,
    });
    expect(parseSale({ ...SALE, payoutAccount: null })).toEqual({ ...SALE, payoutAccount: null });
    expect(parseSale({ ...SALE, amount: '0.5' })).toEqual({ ...SALE, amount: '0.5' });
  });

  it.each([
    ['no object', 'EUR'],
    ['null', null],
    ['a list', [SALE]],
    ['another key', { ...SALE, iban: 'CH9300762011623852957' }],
    ['a currency in lower case', { ...SALE, currency: 'eur' }],
    ['a currency that is no string', { ...SALE, currency: 978 }],
    ['an amount as number', { ...SALE, amount: 10.53 }],
    ['an amount of zero', { ...SALE, amount: '0' }],
    ['an amount of 0.00', { ...SALE, amount: '0.00' }],
    ['three decimals', { ...SALE, amount: '10.531' }],
    ['a leading zero', { ...SALE, amount: '010.53' }],
    ['a full IBAN as payout account', { ...SALE, payoutAccount: 'CH9300762011623852957' }],
    ['a payout account that is no string', { ...SALE, payoutAccount: 2957 }],
    ['a payout account without the ellipsis', { ...SALE, payoutAccount: 'CH...2957' }],
  ])('refuses %s with 400 SaleInvalid', (_, value) => {
    expect(refusal(value)).toMatchObject({ status: 400, body: { code: 'SaleInvalid' } });
  });

  it('reads a stored sale back, and none for nothing or a broken row', () => {
    expect(storedSale(SALE)).toEqual(SALE);
    expect(storedSale(null)).toBeNull();
    expect(storedSale(undefined)).toBeNull();
    expect(storedSale({ currency: 'EUR' })).toBeNull();
  });

  it('names the sale on the history rows of its payment only', () => {
    const sales = new Map([['a'.repeat(64), SALE]]);
    const rows = [
      { txid: 'a'.repeat(64), netAmount: -26_043 },
      { txid: 'b'.repeat(64), netAmount: 5_000 },
    ];
    expect(historyWithSales(rows, sales)).toEqual([
      { txid: 'a'.repeat(64), netAmount: -26_043, sale: SALE },
      { txid: 'b'.repeat(64), netAmount: 5_000 },
    ]);
  });
});
