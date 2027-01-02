import { ValidationPipe } from '@nestjs/common';
import { MAINNET_PARAMS, TESTNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { BitcoinPrepareRequestDto } from '../../src/bitcoin/bitcoin-prepare.dto';
import { txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import { p2wpkh, walletCodeAsync } from '../bitcoin-fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import {
  ACCOUNT,
  CHANGE,
  RECEIVE,
  prepareDto as regtestDto,
  previousTransaction,
  sendSetup,
  signedHex as signedWith,
} from './send.fixtures';

// README.md "Swap": prepare takes the swap whose deposit a payment pays, submit keeps it with the payment, and the
// account answer names it. The tests set the switch `dfxSwap` themselves, in both positions; the other features the
// prepare could ask something for are off. DFX swaps on production networks only, so a payment of a swap is one on
// `Bitcoin`; the wallet of the tests has the same keys there as on the test network, so the same outputs fund both.

const NETWORK = 'Bitcoin';
const REGTEST = 'BitcoinRegtest';
const MAIN_RECEIVE = p2wpkh(1, MAINNET_PARAMS);
const MAIN_CHANGE = p2wpkh(2, MAINNET_PARAMS);
const SWAP = { orderUid: 'Q0000000000000201', targetAssetId: 'Ethereum:ETH', targetAmount: '0.0123' };
const SALE = { currency: 'EUR', amount: '10.53', payoutAccount: null };

const prepareDto = (overrides: Partial<BitcoinPrepareRequestDto> = {}) =>
  regtestDto({
    addresses: [MAIN_RECEIVE, MAIN_CHANGE],
    changeAddress: MAIN_CHANGE,
    destination: p2wpkh(3, MAINNET_PARAMS),
    ...overrides,
  });

/** Signs as the device does; the fixture finds the key of an address by its name on the test network. */
const signedHex = (prepared: { psbt: string; inputs: { address: string }[] }) =>
  signedWith({
    psbt: prepared.psbt,
    inputs: prepared.inputs.map((input) => ({ address: input.address === MAIN_CHANGE ? CHANGE : RECEIVE })),
  });

function funded(dfxSwap: boolean) {
  const context = sendSetup({ features: featuresWith({ dfxSwap, transactionPasskeyConfirmation: false }) });
  const raw = previousTransaction(100_000, 'a', RECEIVE);
  context.store.addOutput(raw.toString('hex'), txidFromSerialization(raw), 0, 100_000, MAIN_RECEIVE);
  context.store.synced(MAIN_CHANGE);
  return context;
}

describe('the swap of a payment', () => {
  it('on: is stored with the prepared payment, kept when it is submitted, and answered on the outgoing row', async () => {
    const { service, store } = funded(true);
    const prepared = await service.prepare(ACCOUNT, NETWORK, prepareDto({ swap: SWAP }));
    expect(store.prepared.get(prepared.prepareId)).toMatchObject({ swap: SWAP, sale: null });
    await service.submit(ACCOUNT, NETWORK, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });
    const [outgoing] = await service.outgoing(ACCOUNT, NETWORK, null);
    expect(outgoing).toMatchObject({ txid: prepared.txid, swap: SWAP, sale: null });
    expect(await service.swaps(ACCOUNT, NETWORK)).toEqual(new Map([[prepared.txid, SWAP]]));
  });

  it.each([
    [true, { swap: SWAP }],
    [false, {}],
  ])('is answered on the prepared payment of a device account only while it is on (%s)', async (dfxSwap, expected) => {
    const { service, store } = funded(dfxSwap);
    jest.spyOn(store, 'preparedOfDevice').mockResolvedValue([
      {
        prepareId: 'p',
        txid: 'ab'.repeat(32),
        amount: '40000',
        fee: '200',
        outputs: [{ address: p2wpkh(3, MAINNET_PARAMS), value: 40_000, kind: 'destination' }],
        createdAt: new Date(0),
        expiresAt: new Date(1),
        replacesTxid: null,
        replacementKind: null,
        parentTxid: null,
        sale: null,
        swap: SWAP,
        openCryptoPayId: null,
      },
    ]);
    const [{ status, ...rest }] = await service.outgoing(ACCOUNT, NETWORK, 'wallet');
    expect([status, 'swap' in rest ? { swap: rest.swap } : {}]).toEqual(['prepared', expected]);
  });

  it('on: still submits a prepared swap whose target DFX stopped offering', async () => {
    const { service, swapTargets } = funded(true);
    const prepared = await service.prepare(ACCOUNT, NETWORK, prepareDto({ swap: SWAP }));
    swapTargets.clear();
    await service.submit(ACCOUNT, NETWORK, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });
    expect((await service.outgoing(ACCOUNT, NETWORK, null))[0]).toMatchObject({ swap: SWAP });
  });

  it('on: is none for an ordinary payment, which asks for no offer', async () => {
    const { service, store, swapTargets } = funded(true);
    swapTargets.clear();
    const prepared = await service.prepare(ACCOUNT, NETWORK, prepareDto());
    expect(store.prepared.get(prepared.prepareId)).toMatchObject({ swap: null });
    await service.submit(ACCOUNT, NETWORK, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });
    const [outgoing] = await service.outgoing(ACCOUNT, NETWORK, null);
    expect(outgoing.swap).toBeNull();
    expect(await service.swaps(ACCOUNT, NETWORK)).toEqual(new Map());
  });

  it.each([
    [REGTEST, regtestDto({ swap: SWAP })],
    [
      'BitcoinTestnet4',
      regtestDto({
        addresses: [p2wpkh(1, TESTNET_PARAMS)],
        changeAddress: p2wpkh(2, TESTNET_PARAMS),
        destination: p2wpkh(3, TESTNET_PARAMS),
        swap: SWAP,
      }),
    ],
  ])('on: refuses a swap paid on the test network %s with 400 SwapInvalid, whatever its target', async (name, dto) => {
    const { service, store } = funded(true);
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, name, dto))).toEqual({
      status: 400,
      code: 'SwapInvalid',
    });
    expect(store.prepared.size).toBe(0);
    expect(store.locks).toEqual([]);
  });

  it.each([true, false])(
    'prepares and submits an ordinary payment on a test network as before (%s)',
    async (dfxSwap) => {
      const { service, store } = sendSetup({
        features: featuresWith({ dfxSwap, transactionPasskeyConfirmation: false }),
      });
      store.fund(100_000, 'a');
      store.synced(CHANGE);
      const prepared = await service.prepare(ACCOUNT, REGTEST, regtestDto());
      await service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedWith(prepared) });
      const [outgoing] = await service.outgoing(ACCOUNT, REGTEST, null);
      expect(outgoing).toMatchObject({ txid: prepared.txid, status: 'broadcast' });
    },
  );

  it.each([
    ['a swap', SWAP],
    ['null', null],
    ['anything else', 'Q1'],
  ])('off: refuses a payment with %s with 403 before anything is read or stored', async (_label, swap) => {
    const { service, store } = funded(false);
    expect(
      await walletCodeAsync(() => service.prepare(ACCOUNT, NETWORK, prepareDto({ swap: swap as typeof SWAP }))),
    ).toEqual({ status: 403, code: 'WalletFeatureDisabled' });
    expect(store.prepared.size).toBe(0);
    expect(store.locks).toEqual([]);
  });

  it('off: prepares, submits and answers a payment without a swap as before', async () => {
    const { service } = funded(false);
    const prepared = await service.prepare(ACCOUNT, NETWORK, prepareDto());
    await service.submit(ACCOUNT, NETWORK, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });
    const [outgoing] = await service.outgoing(ACCOUNT, NETWORK, null);
    expect(outgoing).toMatchObject({ txid: prepared.txid, status: 'broadcast', sale: null });
    expect(outgoing).not.toHaveProperty('swap');
  });

  it('off: still submits and follows a swap that was prepared while it was on, and does not name it', async () => {
    const on = funded(true);
    const prepared = await on.service.prepare(ACCOUNT, NETWORK, prepareDto({ swap: SWAP }));
    const off = funded(false);
    off.store.prepared.set(prepared.prepareId, on.store.prepared.get(prepared.prepareId)!);
    await off.service.submit(ACCOUNT, NETWORK, {
      prepareId: prepared.prepareId,
      transactionHex: signedHex(prepared),
    });
    const [outgoing] = await off.service.outgoing(ACCOUNT, NETWORK, null);
    expect(outgoing).toMatchObject({ txid: prepared.txid, status: 'broadcast' });
    expect(outgoing).not.toHaveProperty('swap');
    expect(await off.service.swaps(ACCOUNT, NETWORK)).toEqual(new Map());
    // The payment keeps its swap: it is named again once the feature is on.
    expect(off.store.rowOf(prepared.prepareId)?.swap).toEqual(SWAP);
  });

  it.each([
    ['a string', 'Q1'],
    ['null', null],
    ['a list', [SWAP]],
    ['a target DFX does not offer now', { ...SWAP, targetAssetId: 'Ethereum:USDT' }],
    ['more decimals than the target has', { ...SWAP, targetAssetId: 'Spark:BTC', targetAmount: '0.000000001' }],
    ['the coin it pays as target', { ...SWAP, targetAssetId: 'Bitcoin:BTC', targetAmount: '0.0003' }],
  ])('on: answers %s as swap with 400 SwapInvalid through the ValidationPipe of the route', async (_label, swap) => {
    const { service, store, swapTargets } = funded(true);
    swapTargets.set('Bitcoin:BTC', 8);
    const pipe = new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false });
    const dto = (await pipe.transform(
      { ...prepareDto(), swap },
      { type: 'body', metatype: BitcoinPrepareRequestDto },
    )) as BitcoinPrepareRequestDto;
    expect(dto.swap).toEqual(swap);
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, NETWORK, dto))).toEqual({
      status: 400,
      code: 'SwapInvalid',
    });
    expect(store.prepared.size).toBe(0);
  });

  it('on: answers a payment that names a sale and a swap with 400 SwapInvalid', async () => {
    const { service, store } = funded(true);
    expect(
      await walletCodeAsync(() => service.prepare(ACCOUNT, NETWORK, prepareDto({ sale: SALE, swap: SWAP }))),
    ).toEqual({ status: 400, code: 'SwapInvalid' });
    expect(store.prepared.size).toBe(0);
  });
});
