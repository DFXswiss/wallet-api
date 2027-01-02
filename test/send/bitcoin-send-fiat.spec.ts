import { PriceQuoteRow, PriceStore } from '../../src/prices/price.store';
import { PriceValueService } from '../../src/prices/price-value.service';
import { featuresWith } from '../wallet-features.fixtures';
import { ACCOUNT, CHANGE, prepareDto, sendSetup } from './send.fixtures';

const REGTEST = 'BitcoinRegtest';

function quotes(syncedAgoMs = 5_000): PriceQuoteRow[] {
  const syncedAt = new Date(Date.now() - syncedAgoMs);
  const sourceTime = new Date(syncedAt.getTime() - 1_000);
  return [
    { currency: 'chf', price: 72_514.31, sourceTime, syncedAt, simulated: false },
    { currency: 'eur', price: 77_810.2, sourceTime, syncedAt, simulated: false },
    { currency: 'usd', price: 90_233.5, sourceTime, syncedAt, simulated: false },
  ];
}

function setup(fiatValues: boolean | undefined, read: () => Promise<PriceQuoteRow[]> = async () => quotes()) {
  const store = { quotes: jest.fn(read) };
  const prices = new PriceValueService(store as unknown as PriceStore);
  const context = sendSetup({
    features:
      fiatValues === undefined ? undefined : featuresWith({ fiatValues, transactionPasskeyConfirmation: false }),
    prices,
  });
  context.store.fund(100_000, 'a');
  context.store.synced(CHANGE);
  return { ...context, priceStore: store };
}

// `fiat` of POST prepare (feature `fiatValues`, README.md, "POST prepare"): the amount (40,000 sats) and the fee (282
// sats) of the prepared payment at the stored prices, read only while the feature is on, never a reason to fail.
describe('fiat of prepare', () => {
  it('adds the values of the amount and the fee in every stored currency while the feature is on', async () => {
    const { service, priceStore } = setup(true);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(prepared).toMatchObject({ amount: 40_000, fee: 282 });
    expect(prepared.fiat).toEqual({
      chf: { amount: '29.01', fee: '0.20' },
      eur: { amount: '31.12', fee: '0.22' },
      usd: { amount: '36.09', fee: '0.25' },
      sourceTime: expect.any(String),
      stale: false,
      // A regtest payment: valued at the BTC mainnet price and marked (mainnet: test/price-value.spec.ts).
      testValue: true,
    });
    expect(priceStore.quotes).toHaveBeenCalledTimes(1);
  });

  it('marks stale prices as stale', async () => {
    const { service } = setup(true, async () => quotes(121_000));
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(prepared.fiat?.stale).toBe(true);
  });

  it.each<[string, boolean | undefined]>([
    ['the feature is off', false],
    ['the service has no feature switches', undefined],
  ])('answers exactly as before and reads no price while %s', async (_case, fiatValues) => {
    const { service, priceStore } = setup(fiatValues);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(prepared).not.toHaveProperty('fiat');
    expect(prepared.amount).toBe(40_000);
    expect(priceStore.quotes).not.toHaveBeenCalled();
  });

  it('leaves fiat out without a price service', async () => {
    const context = sendSetup({
      features: featuresWith({ fiatValues: true, transactionPasskeyConfirmation: false }),
    });
    context.store.fund(100_000, 'a');
    context.store.synced(CHANGE);
    const prepared = await context.service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(prepared).not.toHaveProperty('fiat');
  });

  it('leaves fiat out without a stored price, and the payment is prepared', async () => {
    const { service, store } = setup(true, async () => []);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(prepared).not.toHaveProperty('fiat');
    expect(store.prepared.has(prepared.prepareId)).toBe(true);
  });

  it('never fails a payment because reading the prices fails', async () => {
    const { service, store } = setup(true, async () => {
      throw new Error('price_quote unreadable');
    });
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(prepared).not.toHaveProperty('fiat');
    expect(store.prepared.has(prepared.prepareId)).toBe(true);
  });

  it('reads no price when the payment is refused', async () => {
    const { service, priceStore } = setup(true);
    await expect(service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '100000' }))).rejects.toMatchObject({
      response: { code: 'InsufficientFunds' },
    });
    expect(priceStore.quotes).not.toHaveBeenCalled();
  });
});
