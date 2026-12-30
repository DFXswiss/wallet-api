import { ValidationPipe } from '@nestjs/common';
import { BitcoinPrepareRequestDto } from '../../src/bitcoin/bitcoin-prepare.dto';
import { walletCodeAsync } from '../bitcoin-fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { ACCOUNT, CHANGE, prepareDto, sendSetup, signedHex } from './send.fixtures';

// README.md "Swap": prepare takes the swap whose deposit a payment pays, submit keeps it with the payment, and the
// account answer names it. The tests set the switch `dfxSwap` themselves, in both positions; the other features the
// prepare could ask something for are off.

const REGTEST = 'BitcoinRegtest';
const SWAP = { orderUid: 'Q0000000000000201', targetAssetId: 'Ethereum:ETH', targetAmount: '0.0123' };
const SALE = { currency: 'EUR', amount: '10.53', payoutAccount: null };

function funded(dfxSwap: boolean) {
  const context = sendSetup({ features: featuresWith({ dfxSwap, transactionPasskeyConfirmation: false }) });
  context.store.fund(100_000, 'a');
  context.store.synced(CHANGE);
  return context;
}

describe('the swap of a payment', () => {
  it('on: is stored with the prepared payment, kept when it is submitted, and answered on the outgoing row', async () => {
    const { service, store } = funded(true);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ swap: SWAP }));
    expect(store.prepared.get(prepared.prepareId)).toMatchObject({ swap: SWAP, sale: null });
    await service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });
    const [outgoing] = await service.outgoing(ACCOUNT, REGTEST, null);
    expect(outgoing).toMatchObject({ txid: prepared.txid, swap: SWAP, sale: null });
    expect(await service.swaps(ACCOUNT, REGTEST)).toEqual(new Map([[prepared.txid, SWAP]]));
  });

  it('on: still submits a prepared swap whose target DFX stopped offering', async () => {
    const { service, swapTargets } = funded(true);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ swap: SWAP }));
    swapTargets.clear();
    await service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });
    expect((await service.outgoing(ACCOUNT, REGTEST, null))[0]).toMatchObject({ swap: SWAP });
  });

  it('on: is none for an ordinary payment, which asks for no offer', async () => {
    const { service, store, swapTargets } = funded(true);
    swapTargets.clear();
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(store.prepared.get(prepared.prepareId)).toMatchObject({ swap: null });
    await service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });
    const [outgoing] = await service.outgoing(ACCOUNT, REGTEST, null);
    expect(outgoing.swap).toBeNull();
    expect(await service.swaps(ACCOUNT, REGTEST)).toEqual(new Map());
  });

  it.each([
    ['a swap', SWAP],
    ['null', null],
    ['anything else', 'Q1'],
  ])('off: refuses a payment with %s with 403 before anything is read or stored', async (_label, swap) => {
    const { service, store } = funded(false);
    expect(
      await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ swap: swap as typeof SWAP }))),
    ).toEqual({ status: 403, code: 'WalletFeatureDisabled' });
    expect(store.prepared.size).toBe(0);
    expect(store.locks).toEqual([]);
  });

  it('off: prepares, submits and answers a payment without a swap as before', async () => {
    const { service } = funded(false);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    await service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });
    const [outgoing] = await service.outgoing(ACCOUNT, REGTEST, null);
    expect(outgoing).toMatchObject({ txid: prepared.txid, status: 'broadcast', sale: null });
    expect(outgoing).not.toHaveProperty('swap');
  });

  it('off: still submits and follows a swap that was prepared while it was on, and does not name it', async () => {
    const on = funded(true);
    const prepared = await on.service.prepare(ACCOUNT, REGTEST, prepareDto({ swap: SWAP }));
    const off = funded(false);
    off.store.prepared.set(prepared.prepareId, on.store.prepared.get(prepared.prepareId)!);
    await off.service.submit(ACCOUNT, REGTEST, {
      prepareId: prepared.prepareId,
      transactionHex: signedHex(prepared),
    });
    const [outgoing] = await off.service.outgoing(ACCOUNT, REGTEST, null);
    expect(outgoing).toMatchObject({ txid: prepared.txid, status: 'broadcast' });
    expect(outgoing).not.toHaveProperty('swap');
    expect(await off.service.swaps(ACCOUNT, REGTEST)).toEqual(new Map());
    // The payment keeps its swap: it is named again once the feature is on.
    expect(off.store.rowOf(prepared.prepareId)?.swap).toEqual(SWAP);
  });

  it.each([
    ['a string', 'Q1'],
    ['null', null],
    ['a list', [SWAP]],
    ['a target DFX does not offer now', { ...SWAP, targetAssetId: 'Ethereum:USDT' }],
    ['more decimals than the target has', { ...SWAP, targetAssetId: 'Spark:BTC', targetAmount: '0.000000001' }],
    ['the coin it pays as target', { ...SWAP, targetAssetId: 'BitcoinRegtest:BTC' }],
  ])('on: answers %s as swap with 400 SwapInvalid through the ValidationPipe of the route', async (_label, swap) => {
    const { service, store, swapTargets } = funded(true);
    swapTargets.set('BitcoinRegtest:BTC', 8);
    const pipe = new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false });
    const dto = (await pipe.transform(
      { ...prepareDto(), swap },
      { type: 'body', metatype: BitcoinPrepareRequestDto },
    )) as BitcoinPrepareRequestDto;
    expect(dto.swap).toEqual(swap);
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, dto))).toEqual({
      status: 400,
      code: 'SwapInvalid',
    });
    expect(store.prepared.size).toBe(0);
  });

  it('on: answers a payment that names a sale and a swap with 400 SwapInvalid', async () => {
    const { service, store } = funded(true);
    expect(
      await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ sale: SALE, swap: SWAP }))),
    ).toEqual({ status: 400, code: 'SwapInvalid' });
    expect(store.prepared.size).toBe(0);
  });
});
