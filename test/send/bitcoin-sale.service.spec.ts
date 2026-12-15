import { ValidationPipe } from '@nestjs/common';
import { BitcoinPrepareRequestDto } from '../../src/bitcoin/bitcoin-prepare.dto';
import { walletCodeAsync } from '../bitcoin-fixtures';
import { ACCOUNT, CHANGE, prepareDto, sendSetup, signedHex } from './send.fixtures';

// README.md "Sales": prepare takes the sale a payment pays, submit keeps it with the payment, and the account answer
// names it on the payment, so the app shows the payment as a sale from the first second.

const REGTEST = 'BitcoinRegtest';
const SALE = { currency: 'EUR', amount: '10.53', payoutAccount: 'CH…2957' };

function funded() {
  const context = sendSetup();
  context.store.fund(100_000, 'a');
  context.store.synced(CHANGE);
  return context;
}

describe('the sale of a payment', () => {
  it('is stored with the prepared payment, kept when it is submitted, and answered on the outgoing row', async () => {
    const { service, store } = funded();
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ sale: SALE }));
    expect(store.prepared.get(prepared.prepareId)).toMatchObject({ sale: SALE });
    await service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });
    const [outgoing] = await service.outgoing(ACCOUNT, REGTEST, null);
    expect(outgoing).toMatchObject({ txid: prepared.txid, sale: SALE });
    expect(await service.unresolved(ACCOUNT, REGTEST)).toMatchObject({ txid: prepared.txid, sale: SALE });
    expect(await service.sales(ACCOUNT, REGTEST)).toEqual(new Map([[prepared.txid, SALE]]));
  });

  it('is none for an ordinary payment', async () => {
    const { service } = funded();
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    await service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });
    const [outgoing] = await service.outgoing(ACCOUNT, REGTEST, null);
    expect(outgoing.sale).toBeNull();
    expect(await service.sales(ACCOUNT, REGTEST)).toEqual(new Map());
  });

  it.each([
    ['a string', 'EUR'],
    ['null', null],
    ['a list', [SALE]],
    ['a number', 10.53],
    ['an object of bad contents', { currency: 'EUR' }],
  ])('answers %s as sale with 400 SaleInvalid through the ValidationPipe of the route', async (_, sale) => {
    const { service, store } = funded();
    // The pipe of the application (app-setup.ts): it keeps `sale` as sent, and the service refuses it.
    const pipe = new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false });
    const dto = (await pipe.transform(
      { ...prepareDto(), sale },
      { type: 'body', metatype: BitcoinPrepareRequestDto },
    )) as BitcoinPrepareRequestDto;
    expect(dto.sale).toEqual(sale);
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, dto))).toEqual({
      status: 400,
      code: 'SaleInvalid',
    });
    expect(store.prepared.size).toBe(0);
  });

  it('refuses an invalid sale with 400 SaleInvalid before anything is stored', async () => {
    const { service, store } = funded();
    expect(
      await walletCodeAsync(() =>
        service.prepare(ACCOUNT, REGTEST, prepareDto({ sale: { ...SALE, payoutAccount: 'CH9300762011623852957' } })),
      ),
    ).toEqual({ status: 400, code: 'SaleInvalid' });
    expect(store.prepared.size).toBe(0);
  });
});
