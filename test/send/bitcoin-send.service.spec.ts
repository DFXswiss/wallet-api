import { HttpException } from '@nestjs/common';
import * as btc from '@scure/btc-signer';
import {
  REPLACEMENT_NOT_SENT,
  WALLET_ERROR_CATALOG,
  WALLET_ERROR_REASONS,
} from '../../src/common/wallet-error-catalog';
import { randomUUID } from 'node:crypto';
import {
  CHECK_LOCK_TIMEOUT_MS,
  MAX_ENDED_PREPARES_PER_TRANSACTION,
  MAX_LIVE_PREPARES,
  PREPARE_RETENTION_MS,
  SPEND_LOCK_TIMEOUT_MS,
} from '../../src/bitcoin/bitcoin-limits';
import { walletError } from '../../src/common/wallet-error';
import {
  MAINNET_PARAMS,
  REGTEST_PARAMS,
  TESTNET_PARAMS,
  decodeWalletAddresses,
} from '../../src/bitcoin/bitcoin-network';
import { chainNetwork } from '../../src/bitcoin/chain/chain-networks';
import { BitcoinPrepareRequestDto } from '../../src/bitcoin/bitcoin-prepare.dto';
import {
  MAX_FEE_AGE_MS,
  MAX_INDEX_LAG_BLOCKS,
  MAX_TIP_AGE_MS,
  outgoingView,
  parseAmount,
  refuseSentAgain,
  storedEstimates,
} from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore, OutgoingRow, PreparedRow } from '../../src/bitcoin/bitcoin-send.store';
import { FINAL_SEQUENCE, RBF_SEQUENCE, serializeWithoutWitness } from '../../src/bitcoin/psbt-builder';
import { p2wpkhSighashPreimage, parseRawTransaction } from '../../src/bitcoin/raw-transaction';
import {
  derSignature,
  ecdsaSign,
  isolatedConfig,
  p2wpkh,
  privateKey,
  publicKey,
  walletCode,
  walletCodeAsync,
} from '../bitcoin-fixtures';
import {
  ACCOUNT,
  CHANGE,
  DESTINATION,
  FOREIGN,
  OTHER_ACCOUNT,
  RECEIVE,
  deviceSign,
  prepareDto,
  sendSetup,
  signedHex,
} from './send.fixtures';

const REGTEST = 'BitcoinRegtest';

function funded(options: Parameters<typeof sendSetup>[0] = {}) {
  const context = sendSetup(options);
  const funding = context.store.fund(100_000, 'a');
  context.store.synced(CHANGE);
  return { ...context, funding };
}

/** Status, code and reason of a refusal; `reason` undefined when the answer has none. */
async function refusalOf(run: () => Promise<unknown>): Promise<{ status: number; code: string; reason?: string }> {
  const error = (await run().then(
    () => new Error('was not refused'),
    (thrown) => thrown,
  )) as HttpException;
  const { code, reason } = error.getResponse() as { code: string; reason?: string };
  return { status: error.getStatus(), code, reason };
}

/** Ends a stored prepare as the store does, `reason` being the cause it records. */
function endPrepare(store: ReturnType<typeof sendSetup>['store'], id: string, reason: PreparedRow['endReason'] = null) {
  store.end(store.prepared.get(id) as never, reason);
}

const DAY_MS = 24 * 60 * 60_000;

// Sending resolves the network and decodes the spending addresses with the functions of the read routes (step 3).
describe('the network of a sending route', () => {
  it.each(['Litecoin', 'toString', '__proto__', 'bitcoin'])('answers 404 for %s', (blockchain) => {
    expect(walletCode(() => chainNetwork('stg', blockchain))).toEqual({ status: 404, code: 'EsploraNotConfigured' });
  });

  it('sends on regtest and testnet4 only on loc, and on mainnet and Mutinynet everywhere, like the read routes', () => {
    for (const environment of ['prd', 'stg', 'dev', undefined, '']) {
      for (const blockchain of ['BitcoinRegtest', 'BitcoinTestnet4']) {
        expect(walletCode(() => chainNetwork(environment, blockchain))).toEqual({
          status: 404,
          code: 'EsploraNotConfigured',
        });
      }
      for (const blockchain of ['Bitcoin', 'BitcoinMutinynet']) {
        expect(chainNetwork(environment, blockchain).blockchain).toBe(blockchain);
      }
    }
    for (const blockchain of ['Bitcoin', 'BitcoinMutinynet', 'BitcoinTestnet4', 'BitcoinRegtest']) {
      expect(chainNetwork('loc', blockchain).blockchain).toBe(blockchain);
    }
  });

  it('decodes 1 to 50 spending addresses and merges duplicates', () => {
    const network = chainNetwork('loc', REGTEST);
    expect(decodeWalletAddresses(network, [RECEIVE, RECEIVE.toUpperCase(), CHANGE]).map((a) => a.address)).toEqual([
      RECEIVE,
      CHANGE,
    ]);
    for (const raw of [[], new Array(51).fill(RECEIVE), RECEIVE, [p2wpkh(1, MAINNET_PARAMS)]]) {
      expect(walletCode(() => decodeWalletAddresses(network, raw))).toEqual({ status: 400, code: 'AddressInvalid' });
    }
  });
});

describe('prepare from the database', () => {
  it('builds an unsigned PSBT with change, reserves its input, and stores the prepared payment', async () => {
    const { service, store, funding } = funded();
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(prepared).toMatchObject({
      blockchain: REGTEST,
      destination: DESTINATION,
      amount: 40_000,
      fee: 282,
      feeRate: 2,
      change: 59_718,
      changeAddress: CHANGE,
      changeAddedToFee: 0,
      vsize: 141,
      rbf: true,
      totalInput: 100_000,
      oversizedUtxos: 0,
      inputs: [{ txid: funding.txid, vout: 0, value: 100_000, address: RECEIVE }],
    });
    expect(prepared.outputs).toEqual(
      expect.arrayContaining([
        { address: DESTINATION, value: 40_000, kind: 'destination' },
        { address: CHANGE, value: 59_718, kind: 'change' },
      ]),
    );
    // Released clients compare it with the clock of the device: a finite instant no clock reaches.
    expect(prepared.expiresAt).toBe('9999-12-31T23:59:59.999Z');
    expect(Number.isFinite(Date.parse(prepared.expiresAt))).toBe(true);
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    expect(psbt.getInput(0).sequence).toBe(RBF_SEQUENCE);
    expect(psbt.getInput(0).witnessUtxo?.amount).toBe(100_000n);
    expect(psbt.getInput(0).nonWitnessUtxo).toBeDefined();
    expect(store.prepared.get(prepared.prepareId)).toMatchObject({
      walletAccountId: ACCOUNT,
      blockchain: REGTEST,
      txid: prepared.txid,
      amount: '40000',
      fee: '282',
      feeRate: 2,
      submittedAt: null,
    });
    // The stored PSBT has no previous transactions.
    const stored = btc.Transaction.fromPSBT(
      new Uint8Array(Buffer.from(store.prepared.get(prepared.prepareId)?.psbt as string, 'base64')),
    );
    expect(stored.getInput(0).nonWitnessUtxo).toBeUndefined();
    expect(store.locks).toEqual([[REGTEST, ACCOUNT]]);
    // The cleanup is the background sweep's: a prepare does none of its work under the locks.
    expect(store.sweeps).toBe(0);
    expect(store.replacedReleases).toEqual([[ACCOUNT, REGTEST, [RECEIVE, CHANGE]]]);

    // Another account that may spend the address is not kept from it by an unsigned payment, which has no time limit.
    await expect(service.prepare(OTHER_ACCOUNT, REGTEST, prepareDto())).resolves.toMatchObject({
      inputs: [{ txid: funding.txid }],
    });
    expect(store.live(store.prepared.get(prepared.prepareId) as never)).toBe(true);
  });

  it('replaces the account’s earlier unsubmitted prepare: Back, a new amount or fee never waits for its end', async () => {
    const { service, store, funding } = funded();
    // The user reviews a payment of the only coin, goes back, and prepares again, several times, with another amount
    // and another fee. No release reached wallet-api in between.
    const first = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    const second = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '50000' }));
    const third = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: 'max', feeRateSatPerVb: 3 }));
    for (const payment of [second, third]) {
      expect(payment.inputs).toEqual([{ txid: funding.txid, vout: 0, value: 100_000, address: RECEIVE }]);
    }
    expect(third).toMatchObject({ amount: 100_000 - 110 * 3, change: 0 });
    // Only the newest one is live; the replaced ones are never sent, their submit answers 410.
    expect(await store.countLive(ACCOUNT)).toBe(1);
    for (const replaced of [first, second]) {
      expect(
        await refusalOf(() =>
          service.submit(ACCOUNT, REGTEST, { prepareId: replaced.prepareId, transactionHex: signedHex(replaced) }),
        ),
      ).toEqual({ status: 410, code: 'PrepareExpired', reason: 'superseded' });
    }
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: third.prepareId, transactionHex: signedHex(third) }),
    ).resolves.toMatchObject({ body: { status: 'broadcast', alreadySubmitted: false } });
  });

  it('keeps the earlier prepare when the new one is refused, and answers InsufficientFunds only for the balance', async () => {
    const { service, store } = funded();
    const first = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    // More than the balance, also with the coin of the earlier prepare: refused, and the earlier one stays live.
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '100000' })))).toEqual({
      status: 422,
      code: 'InsufficientFunds',
    });
    expect(store.live(store.prepared.get(first.prepareId) as never)).toBe(true);
    expect(await store.countLive(ACCOUNT)).toBe(1);
    // Within the balance: it pays with the coin of the earlier prepare.
    const next = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '99000' }));
    expect(next.inputs).toEqual(first.inputs);
    expect(store.live(store.prepared.get(first.prepareId) as never)).toBe(false);
  });

  it('replaces only the account’s own unsubmitted single-key prepares of the same addresses and blockchain', async () => {
    const { service, store, funding } = funded();
    const elsewhere = p2wpkh(7, REGTEST_PARAMS);
    store.fund(100_000, 'b', elsewhere);
    store.fund(100_000, 'd', CHANGE);
    // The store's clock stands still: the rows stay live however slowly the test runs (A38).
    const now = Date.now();
    store.now = () => now;
    const later = new Date(now + 60_000);
    /** A stored prepared payment of the account with an input of RECEIVE. */
    const row = (id: string, change: Record<string, unknown>) =>
      store.prepared.set(id, {
        id,
        walletAccountId: ACCOUNT,
        blockchain: REGTEST,
        txid: 'e'.repeat(64),
        psbt: '',
        inputs: [{ txid: 'c'.repeat(64), vout: 0, value: 1_000, address: RECEIVE }],
        outputs: [],
        amount: '500',
        fee: '100',
        feeRate: 2,
        submittedAt: null,
        expiresAt: later,
        live: true,
        ...change,
      } as never);
    row('ultra', { multisigDescriptorId: randomUUID() });
    row('testnet', { blockchain: 'BitcoinTestnet4' });
    row('submitted', { submittedAt: new Date() });
    const theirs = await service.prepare(OTHER_ACCOUNT, REGTEST, prepareDto({ addresses: [elsewhere] }));
    const ownOther = await service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [CHANGE] }));
    const replaced = await service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [RECEIVE] }));

    const next = await service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [RECEIVE] }));
    expect(next.inputs[0].txid).toBe(funding.txid);
    const live = (id: string) => store.live(store.prepared.get(id) as never);
    expect(live(replaced.prepareId)).toBe(false);
    for (const id of [theirs.prepareId, ownOther.prepareId, next.prepareId, 'ultra', 'testnet', 'submitted']) {
      expect(live(id)).toBe(true);
    }
    expect(store.prepared.get('submitted')?.expiresAt).toBe(later);
  });

  it('sends the maximum without change and without RBF', async () => {
    const { service, store } = funded();
    store.fund(50_000, 'b', CHANGE);
    const prepared = await service.prepare(
      ACCOUNT,
      REGTEST,
      prepareDto({ amount: 'max', feeRateSatPerVb: 1, rbf: false }),
    );
    expect(prepared).toMatchObject({ amount: 149_822, fee: 178, change: 0, changeAddress: null, rbf: false });
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    expect([psbt.getInput(0).sequence, psbt.getInput(1).sequence]).toEqual([FINAL_SEQUENCE, FINAL_SEQUENCE]);
  });

  it('puts the change output first or last at random', async () => {
    const positions = new Set<number>();
    for (let round = 0; round < 40 && positions.size < 2; round++) {
      const { service } = funded();
      const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
      positions.add(prepared.outputs.findIndex((output) => output.kind === 'change'));
    }
    expect([...positions].sort()).toEqual([0, 1]);
  });

  it('spends unconfirmed outputs only when asked, and never one a mempool transaction spends', async () => {
    const { service, store } = sendSetup();
    store.fund(100_000, 'a', RECEIVE, false);
    store.synced(CHANGE);
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto()))).toEqual({
      status: 422,
      code: 'InsufficientFunds',
    });
    store.outputs[0].spentBy = 'f'.repeat(64);
    expect(
      await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ includeUnconfirmed: true }))),
    ).toEqual({ status: 422, code: 'InsufficientFunds' });
    store.outputs[0].spentBy = undefined;
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ includeUnconfirmed: true }));
    expect(prepared.inputs).toHaveLength(1);
  });

  it('counts a zero-value output as uneconomical', async () => {
    const { service, store, funding } = funded();
    store.fund(0, 'b', CHANGE);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(prepared).toMatchObject({ uneconomicalUtxos: 1, inputs: [{ txid: funding.txid }] });
  });

  it('refuses insufficient funds, dust, and a fee above the amount', async () => {
    const { service } = funded();
    const code = (dto: BitcoinPrepareRequestDto) => walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, dto));
    expect(await code(prepareDto({ amount: '100000' }))).toEqual({ status: 422, code: 'InsufficientFunds' });
    expect(await code(prepareDto({ amount: '293' }))).toEqual({ status: 422, code: 'AmountBelowDust' });
    expect(await code(prepareDto({ amount: '300', feeRateSatPerVb: 5 }))).toEqual({
      status: 422,
      code: 'FeeExceedsAmount',
    });
  });

  it('refuses the wallet’s own addresses as destination unless allowed', async () => {
    const { service } = funded();
    for (const destination of [CHANGE, RECEIVE, RECEIVE.toUpperCase()]) {
      expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ destination })))).toEqual({
        status: 422,
        code: 'DestinationIsOwnAddress',
      });
    }
    const allowed = await service.prepare(
      ACCOUNT,
      REGTEST,
      prepareDto({ destination: CHANGE, allowOwnDestination: true }),
    );
    expect(allowed.destination).toBe(CHANGE);
  });

  it('refuses destinations and change addresses that do not fit the network', async () => {
    const { service, store } = funded();
    const code = (dto: BitcoinPrepareRequestDto) => walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, dto));
    expect(await code(prepareDto({ destination: p2wpkh(3, MAINNET_PARAMS) }))).toEqual({
      status: 400,
      code: 'DestinationWrongNetwork',
    });
    for (const destination of ['short', '1'.repeat(91), 'bcrt1qinvalid']) {
      expect(await code(prepareDto({ destination }))).toEqual({ status: 400, code: 'DestinationInvalid' });
    }
    expect(await code(prepareDto({ changeAddress: p2wpkh(2, MAINNET_PARAMS) }))).toEqual({
      status: 400,
      code: 'AddressInvalid',
    });
    expect(await code({ ...prepareDto(), amount: '1.5' })).toEqual({ status: 400, code: 'AmountInvalid' });
    expect(store.locks).toEqual([]);
  });

  it('requires exactly one valid fee rate choice', async () => {
    const { service } = funded();
    for (const dto of [
      prepareDto({ feeRate: 'normal' }),
      prepareDto({ feeRateSatPerVb: undefined }),
      prepareDto({ feeRateSatPerVb: 0 }),
      prepareDto({ feeRateSatPerVb: 0.05 }),
      prepareDto({ feeRateSatPerVb: 1.55 }),
      prepareDto({ feeRateSatPerVb: 1001 }),
      prepareDto({ feeRateSatPerVb: undefined, feeRate: 'instant' as any }),
      prepareDto({ feeRateSatPerVb: undefined, feeRate: '__proto__' as any }),
    ]) {
      expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, dto))).toEqual({
        status: 400,
        code: 'FeeRateChoiceInvalid',
      });
    }
  });

  it('takes a fee rate below 1 sat/vB and pays at least that rate for the vsize', async () => {
    for (const [feeRateSatPerVb, fee] of [
      [0.1, 15],
      [0.2, 29],
      [0.5, 71],
    ]) {
      const prepared = await funded().service.prepare(ACCOUNT, REGTEST, prepareDto({ feeRateSatPerVb }));
      expect(prepared).toMatchObject({ feeRate: feeRateSatPerVb, fee, vsize: 141 });
    }
  });

  it('takes fractional presets from fractional stored estimates', async () => {
    const { service, store } = funded();
    store.fees = { estimates: { '1': 2.484, '6': 0.621, '144': 0.2 }, ageMs: 0 };
    const slow = await service.prepare(ACCOUNT, REGTEST, prepareDto({ feeRateSatPerVb: undefined, feeRate: 'slow' }));
    expect(slow).toMatchObject({ feeRate: 0.2, fee: 29, vsize: 141 });
  });

  it('takes the fee rate presets from the stored estimates', async () => {
    const { service } = funded();
    const prepared = await service.prepare(
      ACCOUNT,
      REGTEST,
      prepareDto({ feeRateSatPerVb: undefined, feeRate: 'fast' }),
    );
    expect(prepared).toMatchObject({ feeRate: 3, fee: 141 * 3 });
  });

  it('answers 503 FeeEstimatesStale for missing or old estimates', async () => {
    const { service, store } = funded();
    const dto = prepareDto({ feeRateSatPerVb: undefined, feeRate: 'normal' });
    store.fees = undefined;
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, dto))).toEqual({
      status: 503,
      code: 'FeeEstimatesStale',
    });
    store.fees = { estimates: { '6': 2 }, ageMs: MAX_FEE_AGE_MS + 1 };
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, dto))).toEqual({
      status: 503,
      code: 'FeeEstimatesStale',
    });
    // An explicit rate needs no estimate.
    await expect(service.prepare(ACCOUNT, REGTEST, prepareDto())).resolves.toMatchObject({ feeRate: 2 });
  });

  it('falls back on test networks without an estimate in every environment, and fails loud on mainnet', async () => {
    const dto = prepareDto({ feeRateSatPerVb: undefined, feeRate: 'fast' });
    const { service, store } = funded();
    store.fees = { estimates: {}, ageMs: 0 };
    await expect(service.prepare(ACCOUNT, REGTEST, dto)).resolves.toMatchObject({ feeRate: 3 });

    const mainnet = sendSetup({ environment: 'prd' });
    mainnet.store.fees = { estimates: { x: 1 }, ageMs: 0 };
    const mainDto = {
      ...dto,
      addresses: [p2wpkh(1, MAINNET_PARAMS)],
      changeAddress: p2wpkh(2, MAINNET_PARAMS),
      destination: p2wpkh(3, MAINNET_PARAMS),
    };
    expect(await walletCodeAsync(() => mainnet.service.prepare(ACCOUNT, 'Bitcoin', mainDto))).toEqual({
      status: 503,
      code: 'FeeEstimatesUnavailable',
    });

    // Mutinynet has the fallback on prd, on the other hosted environments and without a known environment alike.
    const testnetDto = {
      ...dto,
      addresses: [p2wpkh(1, TESTNET_PARAMS)],
      changeAddress: p2wpkh(2, TESTNET_PARAMS),
      destination: p2wpkh(3, TESTNET_PARAMS),
    };
    // The account holds nothing there: the prepare gets past the fee rate (fallback) and stops at the coins.
    for (const environment of ['prd', 'stg', 'dev', undefined]) {
      const mutinynet = sendSetup({ environment });
      mutinynet.store.synced(...testnetDto.addresses, testnetDto.changeAddress);
      mutinynet.store.fees = { estimates: {}, ageMs: 0 };
      expect(await walletCodeAsync(() => mutinynet.service.prepare(ACCOUNT, 'BitcoinMutinynet', testnetDto))).toEqual({
        status: 422,
        code: 'InsufficientFunds',
      });
      mutinynet.store.fees = undefined;
      expect(await walletCodeAsync(() => mutinynet.service.prepare(ACCOUNT, 'BitcoinMutinynet', testnetDto))).toEqual({
        status: 503,
        code: 'FeeEstimatesStale',
      });
    }
    const unset = new BitcoinSendService(isolatedConfig({}), store as unknown as BitcoinSendStore);
    expect(await walletCodeAsync(() => unset.prepare(ACCOUNT, 'BitcoinTestnet4', testnetDto))).toEqual({
      status: 404,
      code: 'EsploraNotConfigured',
    });
  });

  it('reads only well-formed stored estimates', () => {
    expect(storedEstimates({ '1': 3.5, '6': 2, '0': 9, '01': 9, x: 1, '144': -1, '12': Infinity, '24': '2' })).toEqual(
      new Map([
        [1, 3.5],
        [6, 2],
      ]),
    );
    for (const value of [null, undefined, [], 'x', 5]) {
      expect(storedEstimates(value).size).toBe(0);
    }
  });

  it('answers 503 ChainSyncStale without a current tip or while the index lags behind its node', async () => {
    const { service, store } = funded();
    const code = () => walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto()));
    for (const tip of [
      undefined,
      { height: 105, nodeHeight: 105, ageMs: MAX_TIP_AGE_MS + 1 },
      { height: 105, nodeHeight: 105 + MAX_INDEX_LAG_BLOCKS + 1, ageMs: 0 },
    ]) {
      store.tip = tip;
      expect(await code()).toEqual({ status: 503, code: 'ChainSyncStale' });
    }
    store.tip = { height: 105, nodeHeight: null, ageMs: 0 };
    await expect(service.prepare(ACCOUNT, REGTEST, prepareDto())).resolves.toMatchObject({ amount: 40_000 });
    // At the bounds the tip still counts (the new prepare replaces the one before and spends its input).
    store.tip = { height: 105, nodeHeight: 105 + MAX_INDEX_LAG_BLOCKS, ageMs: MAX_TIP_AGE_MS };
    await expect(service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000' }))).resolves.toMatchObject({
      amount: 30_000,
    });
  });

  it('asks the sync service to watch new addresses and answers 409 AccountSyncPending until they are synced', async () => {
    const { service, store } = funded();
    store.watched.delete(CHANGE);
    const extra = p2wpkh(5, REGTEST_PARAMS);
    expect(
      await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [RECEIVE, extra] }))),
    ).toEqual({ status: 409, code: 'AccountSyncPending' });
    expect(store.watched.get(extra)).toBe('pending');
    // The change address is watched as well, but it is no spending address: it does not have to be synced.
    expect(store.watched.get(CHANGE)).toBe('pending');
    await expect(service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [RECEIVE] }))).resolves.toMatchObject({
      changeAddress: CHANGE,
    });
    store.watched.set(RECEIVE, 'error');
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '1000' })))).toEqual({
      status: 409,
      code: 'AccountSyncPending',
    });
  });

  it('answers 400 AddressesOfSeveralWallets for addresses of two wallets of the account and reserves nothing', async () => {
    const { service, store } = funded();
    store.imports.set(RECEIVE, '00000000-0000-4000-8000-0000000000a1');
    store.locks.length = 0;
    expect(
      await walletCodeAsync(() =>
        service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [RECEIVE, CHANGE], changeAddress: CHANGE })),
      ),
    ).toEqual({ status: 400, code: 'AddressesOfSeveralWallets' });
    expect(store.locks).toEqual([]);
    expect(store.prepared.size).toBe(0);
  });

  it('answers a spending address of another account like one not synced yet and reserves nothing', async () => {
    const { service, store } = funded();
    store.owners.set(RECEIVE, ACCOUNT);
    store.locks.length = 0;
    /** The whole refusal: status and body. */
    const refusal = async (account: string, addresses: string[]) => {
      try {
        await service.prepare(account, REGTEST, prepareDto({ addresses, changeAddress: CHANGE, amount: 'max' }));
      } catch (error) {
        return { status: (error as HttpException).getStatus(), body: (error as HttpException).getResponse() };
      }
      throw new Error('Expected a refusal');
    };
    const pending = {
      status: 409,
      body: {
        statusCode: 409,
        code: 'AccountSyncPending',
        message: 'AccountSyncPending',
        userMessage: WALLET_ERROR_CATALOG.AccountSyncPending.userMessage,
        retryable: true,
      },
    };
    for (const addresses of [[RECEIVE], [CHANGE, RECEIVE]]) {
      expect(await refusal(OTHER_ACCOUNT, addresses)).toEqual(pending);
    }
    // An address nobody owns that is not synced yet: the same answer.
    expect(await refusal(OTHER_ACCOUNT, [p2wpkh(6, REGTEST_PARAMS)])).toEqual(pending);
    expect(store.locks).toEqual([]);
    expect(store.prepared.size).toBe(0);
    // The owner still spends its outputs.
    await expect(service.prepare(ACCOUNT, REGTEST, prepareDto())).resolves.toMatchObject({ amount: 40_000 });
  });

  it('claims the input addresses only with a submit whose signatures it verified', async () => {
    const { service, store } = funded();
    // Neither a refused nor a passing prepare claims an address.
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '200000' })))).toEqual({
      status: 422,
      code: 'InsufficientFunds',
    });
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(prepared).toMatchObject({ changeAddress: CHANGE, inputs: [{ address: RECEIVE }] });
    expect([...store.owners]).toEqual([]);
    // A submit without a valid signature claims nothing.
    expect(
      await walletCodeAsync(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, psbt: prepared.psbt }),
      ),
    ).toEqual({ status: 400, code: 'TransactionNotSigned' });
    expect([...store.owners]).toEqual([]);
    // The signed submit claims the address of its input, not the change address.
    await service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });
    expect([...store.owners]).toEqual([[RECEIVE, ACCOUNT]]);
  });

  it('answers 409 TooManyAddresses when the account has requested its cap of addresses', async () => {
    const { service, store } = funded();
    store.watchRefused = true;
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto()))).toEqual({
      status: 409,
      code: 'TooManyAddresses',
    });
  });

  it('answers 409 AccountSyncPending when a stored previous transaction is missing or does not fit its output', async () => {
    const cases: Array<(store: ReturnType<typeof funded>['store'], txid: string) => void> = [
      (store, txid) => store.transactions.delete(txid),
      (store, txid) => store.transactions.set(txid, 'zz'),
      (store, txid) => store.transactions.set(txid, '0200000000'),
      (store, txid) => store.transactions.set(txid, store.transactions.get(store.fund(1, 'c', FOREIGN).txid) as string),
      (store) => (store.outputs[0].value = 90_000),
      (store) => (store.outputs[0].vout = 3),
      (store) => (store.outputs[0].address = CHANGE),
    ];
    for (const change of cases) {
      const { service, store, funding } = funded();
      change(store, funding.txid);
      expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000' })))).toEqual({
        status: 409,
        code: 'AccountSyncPending',
      });
      expect(store.prepared.size).toBe(0);
    }
  });

  it('ends the oldest live prepares of the account at the cap and never refuses the payment', async () => {
    const { service, store } = funded();
    // The store's clock stands still: the rows stay live however slowly the test runs (A38).
    const now = Date.now();
    store.now = () => now;
    // Two more than the cap (rows of an earlier version), of another blockchain: they count as well.
    for (let index = 0; index < MAX_LIVE_PREPARES + 2; index++) {
      store.prepared.set(`row-${index}`, {
        id: `row-${index}`,
        walletAccountId: ACCOUNT,
        blockchain: 'BitcoinTestnet4',
        inputs: [],
        submittedAt: null,
        expiresAt: new Date(now + 60_000),
        endReason: null,
      } as any);
    }
    const live = () => [...store.prepared.values()].filter((row) => store.live(row)).map((row) => row.id);
    const all = live();
    // Another account ends none of them, and a refused prepare neither.
    const theirs = await service.prepare(OTHER_ACCOUNT, REGTEST, prepareDto());
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '100000' })))).toEqual({
      status: 422,
      code: 'InsufficientFunds',
    });
    expect(live()).toEqual([...all, theirs.prepareId]);

    const next = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(live()).toEqual([...all.slice(3), theirs.prepareId, next.prepareId]);
    expect(await store.countLive(ACCOUNT)).toBe(MAX_LIVE_PREPARES);
    expect(all.slice(0, 3).map((id) => store.prepared.get(id)?.endReason)).toEqual([
      'superseded',
      'superseded',
      'superseded',
    ]);
  });

  it('does not count the prepare it replaces against the cap', async () => {
    const { service, store, funding } = funded();
    // The store's clock stands still: the rows stay live however slowly the test runs (A38).
    const now = Date.now();
    store.now = () => now;
    for (let index = 0; index < MAX_LIVE_PREPARES - 1; index++) {
      store.prepared.set(`row-${index}`, {
        id: `row-${index}`,
        walletAccountId: ACCOUNT,
        blockchain: 'BitcoinTestnet4',
        inputs: [],
        submittedAt: null,
        expiresAt: new Date(now + 60_000),
      } as any);
    }
    // The 20th live prepare: the review the user went back from.
    const reviewed = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(await store.countLive(ACCOUNT)).toBe(MAX_LIVE_PREPARES);
    const next = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '50000' }));
    expect(next.inputs[0].txid).toBe(funding.txid);
    expect(store.live(store.prepared.get(reviewed.prepareId) as never)).toBe(false);
    const oldest = store.prepared.get('row-0') as never;
    expect(store.live(oldest)).toBe(true);
    // From other addresses nothing is replaced: the oldest one makes room.
    const elsewhere = p2wpkh(7, REGTEST_PARAMS);
    store.fund(100_000, 'b', elsewhere);
    await service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [elsewhere] }));
    expect(store.live(oldest)).toBe(false);
    expect(store.live(store.prepared.get(next.prepareId) as never)).toBe(true);
    expect(await store.countLive(ACCOUNT)).toBe(MAX_LIVE_PREPARES);
  });

  it('frees the inputs of an ended prepare and keeps those of a queued or broadcast transaction', async () => {
    const { service, store, funding } = funded();
    store.onQueue = () => undefined;
    const first = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    endPrepare(store, first.prepareId);
    const second = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(second.inputs[0].txid).toBe(funding.txid);
    const result = await service.submit(ACCOUNT, REGTEST, {
      prepareId: second.prepareId,
      transactionHex: signedHex(second),
    });
    expect(result.body.status).toBe('queued');
    // While it is queued the payment is unresolved: a further prepare is refused before it reads any output.
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto()))).toEqual({
      status: 409,
      code: 'PaymentUnresolved',
    });
    const row = store.rowOf(second.prepareId) as OutgoingRow;
    row.status = 'broadcast';
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto()))).toEqual({
      status: 422,
      code: 'InsufficientFunds',
    });
    row.status = 'rejected';
    await expect(service.prepare(ACCOUNT, REGTEST, prepareDto())).resolves.toMatchObject({
      inputs: [{ txid: funding.txid }],
    });
  });

  it('frees the coins of a cancelled prepare for the next prepare at once (M-03 part B)', async () => {
    const { service, store, funding } = funded();
    const first = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    // The user cancels the review: the coin is free at once.
    await expect(service.cancel(ACCOUNT, REGTEST, first.prepareId)).resolves.toBeUndefined();
    expect(store.locks.at(-1)).toEqual([REGTEST, ACCOUNT]);
    expect(await store.countLive(ACCOUNT)).toBe(0);
    const second = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(second.inputs[0].txid).toBe(funding.txid);
    // The cancelled one is never sent: its submit answers 410, and cancelling it again answers the same.
    expect(
      await refusalOf(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: first.prepareId, transactionHex: signedHex(first) }),
      ),
    ).toEqual({ status: 410, code: 'PrepareExpired', reason: 'released' });
    await expect(service.cancel(ACCOUNT, REGTEST, first.prepareId)).resolves.toBeUndefined();
    // The second one is sent; it cannot be cancelled any more.
    await service.submit(ACCOUNT, REGTEST, { prepareId: second.prepareId, transactionHex: signedHex(second) });
    expect(await walletCodeAsync(() => service.cancel(ACCOUNT, REGTEST, second.prepareId))).toEqual({
      status: 409,
      code: 'PrepareAlreadySubmitted',
    });
    expect(store.prepared.get(second.prepareId)?.submittedAt).toBeInstanceOf(Date);
  });

  it('cancels only a prepare of the account on the named blockchain', async () => {
    const { service, store } = funded();
    const payment = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    for (const [account, id] of [
      ['00000000-0000-4000-8000-0000000000ff', payment.prepareId],
      [ACCOUNT, randomUUID()],
      [ACCOUNT, 'not-a-uuid'],
    ]) {
      expect(await walletCodeAsync(() => service.cancel(account, REGTEST, id))).toEqual({
        status: 404,
        code: 'PrepareNotFound',
      });
    }
    expect(await walletCodeAsync(() => service.cancel(ACCOUNT, 'BitcoinTestnet4', payment.prepareId))).toEqual({
      status: 404,
      code: 'PrepareNotFound',
    });
    expect(await store.countLive(ACCOUNT)).toBe(1);
  });

  it('parses amounts as integer sats', () => {
    expect(parseAmount('max')).toBe('max');
    expect(parseAmount('1')).toBe(1);
    expect(parseAmount('2100000000000000')).toBe(2_100_000_000_000_000);
    for (const raw of ['0', '01', '1.5', '-1', '1e3', '2100000000000001', 'MAX', ' 1', '', 5 as any]) {
      expect(walletCode(() => parseAmount(raw))).toEqual({ status: 400, code: 'AmountInvalid' });
    }
  });
});

describe('submit into the outbox', () => {
  async function prepared(options: Parameters<typeof sendSetup>[0] = {}) {
    const context = funded(options);
    const payment = await context.service.prepare(ACCOUNT, REGTEST, prepareDto());
    return { ...context, payment, transactionHex: signedHex(payment) };
  }

  /** The prepared transaction without witness: it has the prepared txid. */
  function unsignedRaw(payment: { psbt: string }): Buffer {
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(payment.psbt, 'base64')));
    const inputs = Array.from({ length: psbt.inputsLength }, (_, index) => {
      const input = psbt.getInput(index);
      return { txid: Buffer.from(input.txid as Uint8Array).toString('hex'), vout: input.index as number };
    });
    const outputs = Array.from({ length: psbt.outputsLength }, (_, index) => {
      const output = psbt.getOutput(index);
      return { value: Number(output.amount), script: output.script as Uint8Array };
    });
    return serializeWithoutWitness(inputs, outputs, psbt.getInput(0).sequence ?? RBF_SEQUENCE);
  }

  /** The signed transaction with the witness stacks changed by `change`; the txid stays the prepared one. */
  function rewitnessedHex(payment: { psbt: string; inputs: { address: string }[] }, change: (w: Buffer[][]) => void) {
    const witnesses = parseRawTransaction(Buffer.from(signedHex(payment), 'hex')).inputs.map((input) => input.witness);
    change(witnesses);
    const unsigned = unsignedRaw(payment);
    const item = (bytes: Buffer) => Buffer.concat([Buffer.from([bytes.length]), bytes]);
    return Buffer.concat([
      unsigned.subarray(0, 4),
      Buffer.from([0x00, 0x01]),
      unsigned.subarray(4, unsigned.length - 4),
      ...witnesses.map((stack) => Buffer.concat([Buffer.from([stack.length]), ...stack.map(item)])),
      unsigned.subarray(unsigned.length - 4),
    ]).toString('hex');
  }

  it('queues the signed transaction, wakes the broadcaster, and answers 200 broadcast', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const result = await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex });
    expect(result).toEqual({
      httpStatus: 200,
      body: { txid: payment.txid, prepareId: payment.prepareId, status: 'broadcast', alreadySubmitted: false },
    });
    expect(store.notifications).toEqual([REGTEST]);
    // Submit takes the account's lock as prepare does: a delete of the payment's import waits for it (M-03 part B).
    expect(store.locks).toEqual([
      [REGTEST, ACCOUNT],
      [REGTEST, ACCOUNT],
    ]);
    const row = store.rowOf(payment.prepareId);
    expect(row).toMatchObject({
      rawHex: transactionHex,
      walletAccountId: ACCOUNT,
      prepareId: payment.prepareId,
      amount: '40000',
      fee: '282',
      destination: DESTINATION,
      inputs: payment.inputs,
    });
    expect(store.prepared.get(payment.prepareId)?.submittedAt).toBeInstanceOf(Date);

    // A repeat is idempotent: no second row, the status of the first.
    const repeat = await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex });
    expect(repeat.body).toEqual({ ...result.body, alreadySubmitted: true });
    expect(store.outbox.size).toBe(1);
    expect(store.notifications).toHaveLength(1);
  });

  it('accepts a signed PSBT and queues the finalized transaction', async () => {
    const { service, store, payment } = await prepared();
    const signed = deviceSign(
      payment.psbt,
      payment.inputs.map((input) => input.address),
      false,
    );
    const psbt = Buffer.from(signed.toPSBT()).toString('base64');
    await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, psbt });
    const row = store.rowOf(payment.prepareId);
    expect(parseRawTransaction(Buffer.from(row?.rawHex as string, 'hex')).txid).toBe(payment.txid);
  });

  it('answers 202 queued at once: it reads the row once for its answer and sets no timer', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    store.onQueue = () => undefined;
    const reads = jest.spyOn(store, 'outgoingOfPrepare');
    const timers = jest.spyOn(global, 'setTimeout');
    const dto = { prepareId: payment.prepareId, transactionHex };
    try {
      await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toEqual({
        httpStatus: 202,
        body: { txid: payment.txid, prepareId: payment.prepareId, status: 'queued', alreadySubmitted: false },
      });
      // Once before it queues (is the payment submitted already?) and once for the answer.
      expect(reads).toHaveBeenCalledTimes(2);
      // A repeat and the outcome by the prepare id alone answer the row that is still queued as they find it, too.
      for (const again of [dto, { prepareId: payment.prepareId }]) {
        reads.mockClear();
        await expect(service.submit(ACCOUNT, REGTEST, again)).resolves.toMatchObject({
          httpStatus: 202,
          body: { status: 'queued', alreadySubmitted: true },
        });
        expect(reads).toHaveBeenCalledTimes(2);
      }
      expect(timers).not.toHaveBeenCalled();
    } finally {
      timers.mockRestore();
    }
  });

  it.each<[string, Partial<OutgoingRow>, { status: number; code: string } | { httpStatus: number; status: string }]>([
    [
      'a first attempt that will be tried again',
      { attempts: 1, lastError: 'timeout' },
      { httpStatus: 202, status: 'queued' },
    ],
    ['a sent transaction', { status: 'broadcast', attempts: 1 }, { httpStatus: 200, status: 'broadcast' }],
    ['a confirmed transaction', { status: 'confirmed', attempts: 1 }, { httpStatus: 200, status: 'confirmed' }],
    ['a rejection by the node', { status: 'rejected', attempts: 1 }, { status: 422, code: 'BroadcastRejected' }],
    ['a transaction given up on', { status: 'failed' }, { status: 502, code: 'BroadcastFailed' }],
  ])('answers %s once the broadcaster stored it', async (_case, change, expected) => {
    const { service, store, payment, transactionHex } = await prepared();
    store.onQueue = () => undefined;
    const signed = { prepareId: payment.prepareId, transactionHex };
    await expect(service.submit(ACCOUNT, REGTEST, signed)).resolves.toMatchObject({ httpStatus: 202 });
    Object.assign(store.rowOf(payment.prepareId) as OutgoingRow, change);
    // To a repeat of the submit, and to its prepare id alone.
    for (const dto of [signed, { prepareId: payment.prepareId }]) {
      const run = () => service.submit(ACCOUNT, REGTEST, dto);
      if ('code' in expected) {
        expect(await walletCodeAsync(run)).toEqual(expected);
      } else {
        expect(await run()).toMatchObject({
          httpStatus: expected.httpStatus,
          body: { status: expected.status, alreadySubmitted: true },
        });
      }
    }
  });

  it('refuses a transaction that is not fully signed, first and as a repeat', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const code = (dto: { transactionHex?: string; psbt?: string }) =>
      walletCodeAsync(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, ...dto }));
    const bad = [
      unsignedRaw(payment).toString('hex'),
      rewitnessedHex(payment, (w) => (w[0][0] = Buffer.alloc(0))),
      rewitnessedHex(payment, (w) => (w[0][1] = Buffer.from(publicKey(3)))),
    ];
    for (const hex of bad) {
      expect(await code({ transactionHex: hex })).toEqual({ status: 400, code: 'TransactionNotSigned' });
    }
    expect(await code({ psbt: payment.psbt })).toEqual({ status: 400, code: 'TransactionNotSigned' });
    expect(store.outbox.size).toBe(0);
    await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex });
    for (const hex of bad) {
      expect(await code({ transactionHex: hex })).toEqual({ status: 400, code: 'TransactionNotSigned' });
    }
  });

  it('refuses a signature that does not verify, queues nothing, and keeps the inputs only for the prepare', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const code = (hex: string) =>
      walletCodeAsync(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex: hex }));
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(payment.psbt, 'base64')));
    const prevout = psbt.getInput(0).witnessUtxo as { script: Uint8Array; amount: bigint };
    const preimage = p2wpkhSighashPreimage(
      parseRawTransaction(Buffer.from(transactionHex, 'hex')),
      0,
      prevout.script,
      prevout.amount,
    );
    const foreign = ecdsaSign(9, preimage);
    const anyoneCanPay = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(payment.psbt, 'base64')));
    anyoneCanPay.updateInput(0, { sighashType: btc.SigHash.ALL_ANYONECANPAY });
    anyoneCanPay.signIdx(privateKey(1), 0, [btc.SigHash.ALL_ANYONECANPAY]);
    anyoneCanPay.finalize();
    const bad = [
      // A DER-shaped junk signature next to the wallet's public key, which anyone can read from the chain.
      rewitnessedHex(payment, (w) => (w[0][0] = Buffer.concat([derSignature(BigInt(1), BigInt(1)), Buffer.from([1])]))),
      // A valid signature of the prepared payment by another key.
      rewitnessedHex(payment, (w) => (w[0][0] = Buffer.concat([derSignature(foreign.r, foreign.s), Buffer.from([1])]))),
      // A valid signature of the wallet's key with another sighash type.
      Buffer.from(anyoneCanPay.extract()).toString('hex'),
    ];
    for (const hex of bad) {
      expect(await code(hex)).toEqual({ status: 422, code: 'SignatureInvalid' });
    }
    expect(store.outbox.size).toBe(0);
    expect(store.prepared.get(payment.prepareId)?.submittedAt).toBeNull();
    // The prepared payment can still be submitted with the device's signature; a bad repeat stays refused.
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex }),
    ).resolves.toMatchObject({ body: { status: 'broadcast', alreadySubmitted: false } });
    for (const hex of bad) {
      expect(await code(hex)).toEqual({ status: 422, code: 'SignatureInvalid' });
    }
  });

  it('refuses another transaction, payload, account, blockchain, and unknown ids', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    // Another payment of the account from another address: it does not replace the first one (from RECEIVE).
    store.fund(100_000, 'b', CHANGE);
    const other = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', addresses: [CHANGE] }));
    expect(
      await walletCodeAsync(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex: signedHex(other) }),
      ),
    ).toEqual({ status: 422, code: 'TransactionMismatch' });
    for (const [account, blockchain, prepareId] of [
      [OTHER_ACCOUNT, REGTEST, payment.prepareId],
      [ACCOUNT, 'BitcoinTestnet4', payment.prepareId],
      [ACCOUNT, REGTEST, randomUUID()],
      [ACCOUNT, REGTEST, 'not-a-uuid'],
      [ACCOUNT, REGTEST, 42 as any],
    ]) {
      expect(await walletCodeAsync(() => service.submit(account, blockchain, { prepareId, transactionHex }))).toEqual({
        status: 404,
        code: 'PrepareNotFound',
      });
    }
    expect(await walletCodeAsync(() => service.submit(ACCOUNT, 'Litecoin', { prepareId: payment.prepareId }))).toEqual({
      status: 404,
      code: 'EsploraNotConfigured',
    });
    // Both payloads are refused; none at all asks for the stored outcome (here: never submitted).
    expect(
      await walletCodeAsync(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex, psbt: payment.psbt }),
      ),
    ).toEqual({ status: 400, code: 'SubmitPayloadInvalid' });
    expect(await walletCodeAsync(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId }))).toEqual({
      status: 409,
      code: 'PaymentNotSubmitted',
    });
    expect(
      await walletCodeAsync(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, psbt: 'A'.repeat(1_000_004) }),
      ),
    ).toEqual({ status: 400, code: 'TransactionInvalid' });
    expect(store.outbox.size).toBe(0);
  });

  it('refuses an ended prepared payment with its cause, also when it ends just before the lock', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const live = await store.findPrepared(payment.prepareId, ACCOUNT, REGTEST);
    // A row that ended before the causes were recorded has none.
    for (const reason of [null, 'released', 'superseded'] as const) {
      endPrepare(store, payment.prepareId, reason);
      // Read ended, then read live and ended by the time the lock is held.
      for (const read of [undefined, live]) {
        if (read) {
          jest.spyOn(store, 'findPrepared').mockResolvedValueOnce(read);
        }
        expect(
          await refusalOf(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex })),
        ).toEqual({ status: 410, code: 'PrepareExpired', reason: reason ?? undefined });
      }
    }
    expect(store.outbox.size).toBe(0);
  });

  it('answers a payment submitted before the outbox existed as broadcast', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    (store.prepared.get(payment.prepareId) as { submittedAt: Date | null }).submittedAt = new Date();
    await expect(service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex })).resolves.toEqual({
      httpStatus: 200,
      body: { txid: payment.txid, prepareId: payment.prepareId, status: 'broadcast', alreadySubmitted: true },
    });
    // By its id alone as well.
    await expect(service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId })).resolves.toEqual({
      httpStatus: 200,
      body: { txid: payment.txid, prepareId: payment.prepareId, status: 'broadcast', alreadySubmitted: true },
    });
    expect(store.outbox.size).toBe(0);
  });

  it('refuses a further payment while a queued row of an earlier prepare without id is unresolved', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    store.onQueue = () => undefined;
    await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex });
    // A row whose prepare was deleted before submitted prepares were kept: it still blocks, and names no payment.
    (store.rowOf(payment.prepareId) as OutgoingRow).prepareId = null;
    store.fund(100_000, 'c');
    const refusal = await service.prepare(ACCOUNT, REGTEST, prepareDto()).catch((error: HttpException) => error);
    expect((refusal as HttpException).getResponse()).toEqual({
      statusCode: 409,
      code: 'PaymentUnresolved',
      message: 'PaymentUnresolved',
      userMessage: WALLET_ERROR_CATALOG.PaymentUnresolved.userMessage,
      retryable: true,
    });
  });

  it('answers the outcome by the prepare id alone, without a signed transaction', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    store.onQueue = () => undefined;
    expect(await walletCodeAsync(() => service.submit(ACCOUNT, REGTEST, { prepareId: randomUUID() }))).toEqual({
      status: 404,
      code: 'PrepareNotFound',
    });
    expect(await walletCodeAsync(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId }))).toEqual({
      status: 409,
      code: 'PaymentNotSubmitted',
    });
    // That answer ended the payment: its signed transaction, arriving late, can no longer send it.
    const released = { status: 410, code: 'PrepareExpired', reason: 'released' };
    expect(
      await refusalOf(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex })),
    ).toEqual(released);
    expect(store.outbox.size).toBe(0);
    expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId }))).toEqual(released);
    // Its inputs are free again: the next payment spends them.
    const next = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    expect(next.inputs).toEqual(payment.inputs);
    await service.submit(ACCOUNT, REGTEST, { prepareId: next.prepareId, transactionHex: signedHex(next) });
    await expect(service.submit(ACCOUNT, REGTEST, { prepareId: next.prepareId })).resolves.toMatchObject({
      httpStatus: 202,
      body: { status: 'queued', alreadySubmitted: true },
    });
    await expect(service.unresolved(ACCOUNT, REGTEST)).resolves.toMatchObject({
      prepareId: next.prepareId,
      status: 'queued',
    });
    await expect(service.unresolved(OTHER_ACCOUNT, REGTEST)).resolves.toBeNull();
    // Another account cannot read it.
    expect(await walletCodeAsync(() => service.submit(OTHER_ACCOUNT, REGTEST, { prepareId: next.prepareId }))).toEqual({
      status: 404,
      code: 'PrepareNotFound',
    });
    // Long after it was submitted: still answered.
    const now = Date.now();
    store.now = () => now + 30 * DAY_MS;
    (store.rowOf(next.prepareId) as OutgoingRow).status = 'confirmed';
    await expect(service.submit(ACCOUNT, REGTEST, { prepareId: next.prepareId })).resolves.toMatchObject({
      httpStatus: 200,
      body: { status: 'confirmed', alreadySubmitted: true },
    });
    await expect(service.unresolved(ACCOUNT, REGTEST)).resolves.toBeNull();
  });

  it('answers by the prepare id alone what a signed submit of the same payment queued in the meantime', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    store.onQueue = () => undefined;
    await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex });
    // This lookup read no row before the signed submit queued it; under the lock it finds the payment submitted.
    jest.spyOn(store, 'outgoingOfPrepare').mockResolvedValueOnce(undefined);
    jest.spyOn(store, 'findPrepared').mockResolvedValueOnce({
      ...((await store.findPrepared(payment.prepareId, ACCOUNT, REGTEST)) as PreparedRow),
      submittedAt: null,
    });
    await expect(service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId })).resolves.toMatchObject({
      httpStatus: 202,
      body: { status: 'queued', alreadySubmitted: true },
    });
    // The lookup did not end the payment.
    expect(store.prepared.get(payment.prepareId)).toMatchObject({
      expiresAt: new Date(payment.expiresAt),
      endReason: null,
    });
  });

  it('answers a signed submit 404 when its prepare was swept while it waited for the lock, and queues nothing', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const live = store.readPrepared(payment.prepareId, ACCOUNT, REGTEST);
    jest.spyOn(store, 'readPrepared').mockReturnValueOnce(live).mockReturnValueOnce(undefined);
    expect(
      await walletCodeAsync(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex })),
    ).toEqual({ status: 404, code: 'PrepareNotFound' });
    expect(store.outbox.size).toBe(0);
  });

  it('answers by the prepare id alone 410 or 404 when the payment ended or was swept before the lock', async () => {
    const { service, store, payment } = await prepared();
    const live = store.readPrepared(payment.prepareId, ACCOUNT, REGTEST);
    // Read as live, superseded by the time the lock is held.
    endPrepare(store, payment.prepareId, 'superseded');
    jest.spyOn(store, 'readPrepared').mockReturnValueOnce(live);
    expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId }))).toEqual({
      status: 410,
      code: 'PrepareExpired',
      reason: 'superseded',
    });
    // Read, then swept before the lock.
    jest.spyOn(store, 'readPrepared').mockReturnValueOnce(live).mockReturnValueOnce(undefined);
    expect(await walletCodeAsync(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId }))).toEqual({
      status: 404,
      code: 'PrepareNotFound',
    });
  });

  it('answers the row of a parallel submit that took the lock first', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const unsubmitted = await store.findPrepared(payment.prepareId, ACCOUNT, REGTEST);
    await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex });
    // This request read the prepared payment before the other one queued it.
    jest.spyOn(store, 'findPrepared').mockResolvedValueOnce(unsubmitted);
    jest.spyOn(store, 'outgoingOfPrepare').mockResolvedValueOnce(undefined);
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex }),
    ).resolves.toMatchObject({
      httpStatus: 200,
      body: { status: 'broadcast', alreadySubmitted: true },
    });
  });

  it('answers a payment sent before the outbox existed as broadcast also when only the lock shows it submitted', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const unsubmitted = await store.findPrepared(payment.prepareId, ACCOUNT, REGTEST);
    (store.prepared.get(payment.prepareId) as { submittedAt: Date | null }).submittedAt = new Date();
    for (const dto of [{ prepareId: payment.prepareId, transactionHex }, { prepareId: payment.prepareId }]) {
      jest.spyOn(store, 'findPrepared').mockResolvedValueOnce(unsubmitted);
      await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toEqual({
        httpStatus: 200,
        body: { txid: payment.txid, prepareId: payment.prepareId, status: 'broadcast', alreadySubmitted: true },
      });
    }
    expect(store.outbox.size).toBe(0);
  });

  it('queues its own row when another account’s row with the same txid failed, and answers only its own', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    store.outbox.set('foreign', {
      blockchain: REGTEST,
      walletAccountId: OTHER_ACCOUNT,
      prepareId: randomUUID(),
      txid: payment.txid,
      status: 'failed',
      attempts: 9,
      inputs: payment.inputs,
    } as any);
    await expect(service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex })).resolves.toEqual({
      httpStatus: 200,
      body: { txid: payment.txid, prepareId: payment.prepareId, status: 'broadcast', alreadySubmitted: false },
    });
    expect(store.rowOf(payment.prepareId)).toMatchObject({ walletAccountId: ACCOUNT, rawHex: transactionHex });
    expect(store.outbox.size).toBe(2);
    expect(store.notifications).toEqual([REGTEST]);
  });

  it('marks nothing submitted when the prepared payment has a row already', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    store.outbox.set('earlier', {
      blockchain: REGTEST,
      walletAccountId: ACCOUNT,
      prepareId: payment.prepareId,
      txid: payment.txid,
      status: 'queued',
      attempts: 0,
      inputs: payment.inputs,
    } as any);
    // This request read no row before it took the lock.
    jest.spyOn(store, 'outgoingOfPrepare').mockResolvedValueOnce(undefined);
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex }),
    ).resolves.toMatchObject({ httpStatus: 202, body: { status: 'queued', alreadySubmitted: true } });
    expect(store.prepared.get(payment.prepareId)?.submittedAt).toBeNull();
    expect(store.notifications).toEqual([]);
    expect(store.outbox.size).toBe(1);
  });

  it('deletes ended prepared payments past retention in the sweep, a live one never', async () => {
    const { service, store, payment } = await prepared();
    store.fund(100_000, 'b', CHANGE);
    const start = Date.now();
    store.now = () => start;
    const left = await service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [CHANGE] }));
    endPrepare(store, payment.prepareId, 'released');
    store.now = () => start + PREPARE_RETENTION_MS;
    await service.prepare(OTHER_ACCOUNT, REGTEST, prepareDto({ addresses: [RECEIVE] }));
    expect(store.prepared.has(payment.prepareId)).toBe(true);
    await store.underSpendLock(REGTEST, null, (spend) => spend.sweepEnded());
    expect(store.prepared.has(payment.prepareId)).toBe(false);
    expect(store.prepared.has(left.prepareId)).toBe(true);
    // Its id is unknown then: the client prepares again.
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual({
      status: 404,
      code: 'PrepareNotFound',
    });
  });

  it('never forgets an ended payment whose transaction is out: no 404 that invites to pay again', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    endPrepare(store, payment.prepareId, 'released');
    store.seen.add(payment.txid);
    const start = Date.now();
    store.now = () => start + 30 * DAY_MS;
    const sweep = () => store.underSpendLock(REGTEST, null, (spend) => spend.sweepEnded());
    await sweep();
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual({
      status: 409,
      code: 'PrepareAlreadySubmitted',
    });
    for (const dto of [{ prepareId: payment.prepareId, transactionHex }, { prepareId: payment.prepareId }]) {
      await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toMatchObject({
        httpStatus: 200,
        body: { status: 'broadcast', alreadySubmitted: true },
      });
    }
    // It dropped out of the mempool: nothing is out. The sweep looks at a payment it kept a day later, not before.
    store.seen.delete(payment.txid);
    await sweep();
    expect(store.prepared.has(payment.prepareId)).toBe(true);
    store.now = () => start + 31 * DAY_MS;
    await sweep();
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual({
      status: 404,
      code: 'PrepareNotFound',
    });
  });

  it('sends a payment however long its review was open, exactly as prepared, and answers a repeat much later', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const start = Date.now();
    // Hours, days and years pass; the estimates rise meanwhile, which is no reason to refuse the fee.
    for (const waited of [60 * 60_000, 3 * DAY_MS, 400 * DAY_MS]) {
      store.now = () => start + waited;
      await store.underSpendLock(REGTEST, null, (spend) => spend.sweepEnded());
      await expect(service.check(ACCOUNT, REGTEST, payment.prepareId)).resolves.toMatchObject({ txid: payment.txid });
    }
    store.fees = { estimates: { '1': 90, '6': 80, '144': 70 }, ageMs: 1_000 };
    const dto = { prepareId: payment.prepareId, transactionHex };
    await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toMatchObject({ body: { alreadySubmitted: false } });
    expect(store.rowOf(payment.prepareId)).toMatchObject({
      txid: payment.txid,
      rawHex: transactionHex,
      amount: '40000',
      fee: '282',
      destination: DESTINATION,
    });
    // The answer was lost: the same submit, days later, is answered with the same row, also by its id alone.
    store.now = () => start + 500 * DAY_MS;
    for (const repeat of [dto, { prepareId: payment.prepareId }]) {
      await expect(service.submit(ACCOUNT, REGTEST, repeat)).resolves.toMatchObject({
        body: { txid: payment.txid, status: 'broadcast', alreadySubmitted: true },
      });
    }
    expect(store.outbox.size).toBe(1);
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual({
      status: 409,
      code: 'PrepareAlreadySubmitted',
    });
  });

  it('queues only one of two prepared payments with a common coin, whichever account or device holds them', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const theirs = await service.prepare(OTHER_ACCOUNT, REGTEST, prepareDto({ amount: '30000' }));
    expect(theirs.inputs).toEqual(payment.inputs);
    for (const [account, own] of [
      [ACCOUNT, payment],
      [OTHER_ACCOUNT, theirs],
    ] as const) {
      await expect(service.check(account, REGTEST, own.prepareId)).resolves.toMatchObject({ id: own.prepareId });
    }
    // Queued: spent for the other one, before the node or the sync service knows the transaction.
    store.onQueue = () => undefined;
    await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex });
    const spent = { status: 410, code: 'PrepareExpired', reason: 'inputsSpent' };
    expect(await refusalOf(() => service.check(OTHER_ACCOUNT, REGTEST, theirs.prepareId))).toEqual(spent);
    expect(
      await refusalOf(() =>
        service.submit(OTHER_ACCOUNT, REGTEST, { prepareId: theirs.prepareId, transactionHex: signedHex(theirs) }),
      ),
    ).toEqual(spent);
    expect(store.outbox.size).toBe(1);
  });

  it('two devices: the newer review supersedes the older one, whose confirmation is refused before it signs', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const second = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000' }));
    const superseded = { status: 410, code: 'PrepareExpired', reason: 'superseded' };
    expect(await refusalOf(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual(superseded);
    expect(
      await refusalOf(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex })),
    ).toEqual(superseded);
    await service.submit(ACCOUNT, REGTEST, { prepareId: second.prepareId, transactionHex: signedHex(second) });
    expect(store.outbox.size).toBe(1);
  });

  it('refuses a payment whose coin was spent elsewhere, at the check and at the submit', async () => {
    const spent = { status: 410, code: 'PrepareExpired', reason: 'inputsSpent' };
    const cases: Array<(store: ReturnType<typeof funded>['store']) => void> = [
      // The same seed in another wallet: in the mempool, then in a block (the sync service removed the output).
      (store) => (store.outputs[0].spentBy = 'f'.repeat(64)),
      (store) => store.outputs.splice(0),
    ];
    for (const spend of cases) {
      const { service, store, payment, transactionHex } = await prepared();
      spend(store);
      expect(await refusalOf(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual(spent);
      expect(
        await refusalOf(() => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex })),
      ).toEqual(spent);
      expect(store.outbox.size).toBe(0);
      expect(store.prepared.get(payment.prepareId)?.submittedAt).toBeNull();
    }
    // The payment's own transaction, seen in the mempool before its row was stored, is no other spend.
    const { service, store, payment } = await prepared();
    store.outputs[0].spentBy = payment.txid;
    await expect(service.check(ACCOUNT, REGTEST, payment.prepareId)).resolves.toMatchObject({ id: payment.prepareId });
  });

  it('never takes missing data for an unspent coin: an address that is not synced is refused until it is', async () => {
    const pending = { status: 409, code: 'AccountSyncPending' };
    for (const unsync of [
      // The watch expired and took the outputs along (the coin may be spent elsewhere meanwhile); read again after a
      // rollback, or failed last time, with the output of before still stored.
      (store: ReturnType<typeof funded>['store']) => void (store.outputs.splice(0), store.watched.delete(RECEIVE)),
      (store: ReturnType<typeof funded>['store']) => void store.watched.set(RECEIVE, 'pending'),
      (store: ReturnType<typeof funded>['store']) => void store.watched.set(RECEIVE, 'error'),
    ]) {
      const { service, store, payment, transactionHex } = await prepared();
      const signed = { prepareId: payment.prepareId, transactionHex };
      const coins = [...store.outputs];
      for (const ask of [
        () => service.check(ACCOUNT, REGTEST, payment.prepareId),
        () => service.confirmationTarget(ACCOUNT, REGTEST, payment.prepareId),
        () => service.submit(ACCOUNT, REGTEST, signed),
      ]) {
        unsync(store);
        expect(await walletCodeAsync(ask)).toEqual(pending);
        // The sync service is asked to watch the address of the coin again, so the refusal can end.
        expect(store.watched.has(RECEIVE)).toBe(true);
      }
      expect(store.outbox.size).toBe(0);
      expect(store.live(store.prepared.get(payment.prepareId) as never)).toBe(true);

      // Its own transaction is out: answered as sent, whatever is synced, so nobody pays again.
      store.seen.add(payment.txid);
      expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual({
        status: 409,
        code: 'PrepareAlreadySubmitted',
      });
      await expect(service.submit(ACCOUNT, REGTEST, signed)).resolves.toMatchObject({
        httpStatus: 200,
        body: { status: 'broadcast', alreadySubmitted: true },
      });
      store.seen.delete(payment.txid);

      // Synced again with the coin: the same payment is sent.
      store.outputs.splice(0, store.outputs.length, ...coins);
      store.synced(RECEIVE);
      await expect(service.submit(ACCOUNT, REGTEST, signed)).resolves.toMatchObject({
        body: { status: 'broadcast', alreadySubmitted: false },
      });
    }
    // Synced again without it: it was spent elsewhere.
    const { service, store, payment, transactionHex } = await prepared();
    const submit = () => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex });
    store.outputs.splice(0);
    store.watched.delete(RECEIVE);
    expect(await walletCodeAsync(submit)).toEqual(pending);
    store.synced(RECEIVE);
    expect(await refusalOf(submit)).toMatchObject({ reason: 'inputsSpent' });
  });

  it('waits only briefly to ask for an address again, and refuses the same while the lock is taken', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const pending = { status: 409, code: 'AccountSyncPending' };
    for (const ask of [
      () => service.check(ACCOUNT, REGTEST, payment.prepareId),
      () => service.confirmationTarget(ACCOUNT, REGTEST, payment.prepareId),
      () => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex }),
    ]) {
      store.watched.delete(RECEIVE);
      store.watchWaits.splice(0);
      store.watchBusy = true;
      expect(await walletCodeAsync(ask)).toEqual(pending);
      expect(store.watched.has(RECEIVE)).toBe(false);
      // The next call asks for the address.
      store.watchBusy = false;
      expect(await walletCodeAsync(ask)).toEqual(pending);
      expect(store.watched.get(RECEIVE)).toBe('pending');
      expect(store.watchWaits).toEqual([CHECK_LOCK_TIMEOUT_MS, CHECK_LOCK_TIMEOUT_MS]);
    }
    expect(store.outbox.size).toBe(0);
  });

  it('answers 409 TooManyAddresses when the account cannot ask for the address of a coin again, as prepare', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    store.watched.delete(RECEIVE);
    store.watchRefused = true;
    for (const ask of [
      () => service.check(ACCOUNT, REGTEST, payment.prepareId),
      () => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex }),
    ]) {
      expect(await walletCodeAsync(ask)).toEqual({ status: 409, code: 'TooManyAddresses' });
    }
    expect(store.outbox.size).toBe(0);
  });

  it('refuses a fee only when it is certainly below what the node relays', async () => {
    const tooLow = { status: 410, code: 'PrepareExpired', reason: 'feeTooLow' };
    /** A payment of its own, as a refusal ends it. 282 sat; the smallest signed size is 139 vB: 141 vB less the 8 bytes a
     * signature can be shorter by. */
    const at = async (rate: number | undefined, overdue = false) => {
      const { service, store, payment, transactionHex } = await prepared();
      store.relay = rate === undefined ? undefined : { rate };
      store.relayOverdue = overdue;
      return {
        store,
        payment,
        check: () => service.check(ACCOUNT, REGTEST, payment.prepareId),
        submit: () => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex }),
      };
    };
    for (const rate of [2.05, 50]) {
      expect(await refusalOf((await at(rate)).check)).toEqual(tooLow);
      const { store, submit } = await at(rate);
      expect(await refusalOf(submit)).toEqual(tooLow);
      expect(store.outbox.size).toBe(0);
    }
    // The signed transaction has a size, 141 vB: at 2.02 sat/vB the node asks for 284 sat. Before the signature the
    // smallest one asks for 280, so the check lets it pass and the submit does not.
    const edge = await at(2.02);
    await expect(edge.check()).resolves.toMatchObject({ id: edge.payment.prepareId });
    expect(await refusalOf(edge.submit)).toEqual(tooLow);
    for (const [rate, overdue] of [
      [2, false],
      // The request waited for its locks since the node said so, and the node gave no answer (in time): no reason. The
      // node itself judges the payment when it is broadcast.
      [50, true],
      [undefined, false],
    ] as const) {
      const { payment, check, submit } = await at(rate, overdue);
      await expect(check()).resolves.toMatchObject({ id: payment.prepareId });
      await expect(submit()).resolves.toMatchObject({ body: { alreadySubmitted: false } });
    }
  });

  it('asks the node for its lowest fee at every check and submit, before any lock, and judges by that answer alone', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const asks = [
      () => service.check(ACCOUNT, REGTEST, payment.prepareId),
      () => service.confirmationTarget(ACCOUNT, REGTEST, payment.prepareId),
      () => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex }),
    ];
    // The node asked more a moment ago: each request hears what it asks now.
    store.relay = { rate: 50 };
    await store.relayFeeNow(REGTEST);
    store.relay = { rate: 1 };
    store.relayQuestions.splice(0);
    for (const ask of asks) {
      await expect(ask()).resolves.toBeDefined();
      expect(store.relayQuestions.splice(0)).toEqual([{ blockchain: REGTEST, locked: false }]);
    }
    expect(store.outbox.size).toBe(1);

    // And the other way round: what the node relayed at the check says nothing for the submit.
    const next = await prepared();
    await next.service.check(ACCOUNT, REGTEST, next.payment.prepareId);
    next.store.relay = { rate: 50 };
    expect(
      await refusalOf(() =>
        next.service.submit(ACCOUNT, REGTEST, {
          prepareId: next.payment.prepareId,
          transactionHex: next.transactionHex,
        }),
      ),
    ).toMatchObject({ status: 410, reason: 'feeTooLow' });
    expect(next.store.outbox.size).toBe(0);
  });

  // The 410 tells the customer to start a new payment. That one can spend other coins, so nothing else would keep the
  // refused one from being made as well.
  describe.each<[string, (store: ReturnType<typeof funded>['store']) => () => void]>([
    [
      'feeTooLow',
      (store) => {
        const before = store.relay;
        store.relay = { rate: 50 };
        return () => void (store.relay = before);
      },
    ],
    [
      'inputsSpent',
      (store) => {
        store.outputs[0].spentBy = 'f'.repeat(64);
        return () => void delete store.outputs[0].spentBy;
      },
    ],
  ])('a signed payment refused with 410 %s', (reason, refuse) => {
    it.each(['submit', 'check', 'confirm/begin'] as const)(
      'is ended by the refusal at %s: a delayed submit never sends it beside the payment made instead',
      async (place) => {
        const { service, store, payment, transactionHex } = await prepared();
        const asks = {
          submit: () => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex }),
          check: () => service.check(ACCOUNT, REGTEST, payment.prepareId),
          'confirm/begin': () => service.confirmationTarget(ACCOUNT, REGTEST, payment.prepareId),
          'submit by its id': () => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId }),
        };
        const refused = { status: 410, code: 'PrepareExpired', reason };
        const passes = refuse(store);
        expect(await refusalOf(asks[place])).toEqual(refused);
        passes();

        // The customer pays the same recipient from other addresses: this supersedes nothing and is sent.
        store.fund(100_000, 'b', CHANGE);
        const instead = await service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [CHANGE] }));
        expect(instead.inputs).not.toEqual(expect.arrayContaining(payment.inputs));
        await service.submit(ACCOUNT, REGTEST, { prepareId: instead.prepareId, transactionHex: signedHex(instead) });

        // The cause of the refusal is gone, and every later request still gets the same answer.
        for (const ask of Object.values(asks)) {
          expect(await refusalOf(ask)).toEqual(refused);
        }
        expect([...store.outbox.values()].map((row) => row.prepareId)).toEqual([instead.prepareId]);
      },
    );
  });

  describe('a broadcast payment the node takes no more only for its fee', () => {
    /** A payment the node took, dropped and refuses now for its fee; `again` prepares one of another amount. */
    async function dropped(lastError = 'mempool min fee not met, 282 < 1410') {
      const context = await prepared();
      const { service, store, payment, transactionHex } = context;
      await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex });
      const row = store.rowOf(payment.prepareId) as OutgoingRow;
      Object.assign(row, { broadcastAt: new Date(), lastError });
      const again = () => service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', feeRateSatPerVb: 9 }));
      const send = (next: { prepareId: string; psbt: string; inputs: { address: string }[] }) =>
        service.submit(ACCOUNT, REGTEST, { prepareId: next.prepareId, transactionHex: signedHex(next as never) });
      return { ...context, row, again, send };
    }
    const noFunds = { status: 422, code: 'InsufficientFunds' };

    it.each(['mempool min fee not met, 282 < 1410', 'the node says: Min Relay Fee Not Met, 14 < 141'])(
      'frees its coins for a new payment, which conflicts with it: %s',
      async (lastError) => {
        const { service, store, payment, transactionHex, row, again, send } = await dropped(lastError);
        const next = await again();
        expect(next.inputs).toEqual(payment.inputs);
        await expect(service.check(ACCOUNT, REGTEST, next.prepareId)).resolves.toMatchObject({ id: next.prepareId });
        // It stays what it is: it was sent, and nobody is told otherwise.
        await expect(
          service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex }),
        ).resolves.toMatchObject({ httpStatus: 200, body: { status: 'broadcast', alreadySubmitted: true } });
        await expect(send(next)).resolves.toMatchObject({ body: { txid: next.txid, status: 'broadcast' } });
        // Both spend the same coin, and now the new one reserves it.
        expect(store.outbox.size).toBe(2);
        expect(row.status).toBe('broadcast');
        expect(await walletCodeAsync(again)).toEqual(noFunds);
      },
    );

    it.each<[string, (context: Awaited<ReturnType<typeof dropped>>) => void]>([
      ['the node has it', ({ row }) => void (row.lastError = null)],
      ['its last answer says nothing about it', ({ row }) => void (row.lastError = 'Electrum connection closed')],
      ['the chain sync sees it', ({ store, payment }) => void store.seen.add(payment.txid)],
      ['a provider broadcasts it', ({ row }) => void Object.assign(row, { handoverUntil: new Date() })],
    ])('keeps its coins reserved while %s', async (_name, change) => {
      const context = await dropped();
      const next = await context.again();
      change(context);
      // Prepared while the coins were free: refused before the device signs and at the submit, and nothing is queued.
      for (const ask of [() => context.service.check(ACCOUNT, REGTEST, next.prepareId), () => context.send(next)]) {
        expect(await refusalOf(ask)).toEqual({ status: 410, code: 'PrepareExpired', reason: 'inputsSpent' });
      }
      expect(context.store.outbox.size).toBe(1);
      expect(await walletCodeAsync(context.again)).toEqual(noFunds);
    });

    /** `max` has no change, so the same coins, destination and fee are the same transaction. */
    async function droppedMax() {
      const { service, store } = funded();
      const all = (feeRateSatPerVb = 2) =>
        service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: 'max', feeRateSatPerVb }));
      const payment = await all();
      const transactionHex = signedHex(payment);
      await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex });
      const row = store.rowOf(payment.prepareId) as OutgoingRow;
      Object.assign(row, { broadcastAt: new Date(), lastError: 'mempool min fee not met, 220 < 1100' });
      return { service, store, payment, transactionHex, row, all };
    }

    it('answers the same payment prepared again as the one that is out, and prepares one with another fee', async () => {
      const { service, store, payment, row, all } = await droppedMax();
      const refusal = await all().catch((error: HttpException) => error);
      expect((refusal as HttpException).getStatus()).toBe(409);
      expect((refusal as HttpException).getResponse()).toMatchObject({
        code: 'PaymentUnresolved',
        prepareId: payment.prepareId,
        // It may stay `broadcast` for good: the customer is not asked to wait.
        reason: 'alreadySent',
        retryable: false,
        userMessage: WALLET_ERROR_REASONS.alreadySent.userMessage,
      });
      expect(store.prepared.size).toBe(1);
      await expect(service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId })).resolves.toMatchObject({
        body: { status: 'broadcast' },
      });
      // Sent by another account with the same seed: refused as well, without an id that is not the account's.
      Object.assign(row, { walletAccountId: OTHER_ACCOUNT });
      const foreign = (await all().catch((error: HttpException) => error)) as HttpException;
      expect(foreign.getResponse()).toMatchObject({ code: 'PaymentUnresolved', reason: 'alreadySent' });
      expect((foreign.getResponse() as { prepareId?: string }).prepareId).toBeUndefined();
      Object.assign(row, { walletAccountId: ACCOUNT });

      const next = await all(9);
      expect(next.inputs).toEqual(payment.inputs);
      expect(next.txid).not.toBe(payment.txid);
      // Refused by the node after it had taken it: the same payment can be sent again.
      row.status = 'rejected';
      await expect(all()).resolves.toMatchObject({ txid: payment.txid });
    });

    it.each([
      ['queued', undefined, true, WALLET_ERROR_CATALOG.PaymentUnresolved.userMessage],
      ['broadcast', 'alreadySent', false, WALLET_ERROR_REASONS.alreadySent.userMessage],
      ['replaced', 'alreadySent', false, WALLET_ERROR_REASONS.alreadySent.userMessage],
    ] as const)('refuses a transaction that is %s with reason %s', async (state, reason, retryable, userMessage) => {
      const spend = { outState: async () => state, sentAs: async () => ({ prepareId: 'p', openCryptoPayId: null }) };
      const refused = refuseSentAgain(spend as never, ACCOUNT, 'txid').catch((error: HttpException) => error);
      const answer = ((await refused) as HttpException).getResponse();
      expect(answer).toMatchObject({ code: 'PaymentUnresolved', prepareId: 'p', retryable, userMessage });
      expect((answer as { reason?: string }).reason).toBe(reason);
    });

    it.each([
      ['queued', { httpStatus: 202, body: { status: 'queued', alreadySubmitted: true } }],
      ['broadcast', { httpStatus: 200, body: { status: 'broadcast', alreadySubmitted: true } }],
      ['confirmed', { httpStatus: 200, body: { status: 'broadcast', alreadySubmitted: true } }],
      ['replaced', null],
    ] as const)('never queues a live prepare of a transaction that is %s already', async (status, answer) => {
      const { service, store, payment, transactionHex, row } = await droppedMax();
      const again = randomUUID();
      const live = { ...store.prepared.get(payment.prepareId), id: again, submittedAt: null };
      store.prepared.set(again, live as never);
      row.status = status;
      for (const ask of [
        () => service.check(ACCOUNT, REGTEST, again),
        () => service.confirmationTarget(ACCOUNT, REGTEST, again),
        () => service.cancel(ACCOUNT, REGTEST, again),
      ]) {
        expect(await walletCodeAsync(ask)).toEqual({ status: 409, code: 'PrepareAlreadySubmitted' });
      }
      for (const dto of [{ prepareId: again, transactionHex }, { prepareId: again }]) {
        if (answer === null) {
          expect(await walletCodeAsync(() => service.submit(ACCOUNT, REGTEST, dto))).toEqual({
            status: 409,
            code: 'PaymentCancelled',
          });
        } else {
          await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toMatchObject(answer);
        }
      }
      expect(store.outbox.size).toBe(1);
      expect(store.notifications).toEqual([REGTEST]);
    });

    it('answers a payment whose own row was refused by its transaction, while that is out through another row', async () => {
      const { service, store, payment, transactionHex, row } = await droppedMax();
      const second = randomUUID();
      store.prepared.set(second, { ...store.prepared.get(payment.prepareId), id: second } as never);
      const refused = { ...row, prepareId: second, status: 'rejected', broadcastAt: null } as OutgoingRow;
      store.outbox.set('second', refused as never);
      const asks = [{ prepareId: second, transactionHex }, { prepareId: second }];
      for (const status of ['rejected', 'failed'] as const) {
        refused.status = status;
        for (const [first, httpStatus] of [
          ['broadcast', 200],
          ['queued', 202],
        ] as const) {
          row.status = first;
          for (const dto of asks) {
            await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toMatchObject({
              httpStatus,
              body: { prepareId: second, status: first },
            });
          }
        }
        // The node refused the first one after it had taken it: other nodes may hold it, and the answer says so.
        row.status = 'rejected';
        for (const dto of asks) {
          expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, dto))).toEqual({
            status: 422,
            code: 'BroadcastRejected',
            reason: 'refusedAfterSent',
          });
        }
      }
      // Never taken anywhere: its own refusal, with the cause.
      row.broadcastAt = null;
      refused.status = 'rejected';
      expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, asks[0]))).toMatchObject({ reason: 'feeTooLow' });
    });

    it('frees only a coin that conflicts with every payment linked to it, also when the new one is refused too', async () => {
      const { service, store, payment, row, send } = await dropped();
      const added = store.fund(300_000, 'b');
      const both = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '350000', feeRateSatPerVb: 9 }));
      expect(both.inputs).toHaveLength(2);
      await send(both);
      const second = store.rowOf(both.prepareId) as OutgoingRow;
      Object.assign(second, { broadcastAt: new Date(), lastError: row.lastError });
      // The larger coin alone would not conflict with the first payment, which can still be in a block.
      const third = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', feeRateSatPerVb: 20 }));
      expect(third.inputs).toEqual(payment.inputs);
      expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '200000' })))).toEqual(
        noFunds,
      );
      // Once the first one ended, nothing but the second one has the coins.
      row.status = 'rejected';
      const fourth = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', feeRateSatPerVb: 20 }));
      expect(fourth.inputs).toEqual([expect.objectContaining({ txid: added.txid })]);
    });
  });

  it('names the cause of a refused broadcast: the fee, or a conflict in the mempool', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const dto = { prepareId: payment.prepareId, transactionHex };
    await service.submit(ACCOUNT, REGTEST, dto);
    const row = store.rowOf(payment.prepareId) as OutgoingRow;
    row.status = 'rejected';
    for (const [lastError, reason, replacesTxid = null] of [
      ['mempool min fee not met, 282 < 1410', 'feeTooLow'],
      ['min relay fee not met, 14 < 141', 'feeTooLow'],
      // Another transaction in the mempool spends its coins: a higher fee is no advice.
      ['insufficient fee, rejecting replacement', 'inputsSpent'],
      ['txn-mempool-conflict', 'inputsSpent'],
      // A cancellation or speed-up conflicts with the version it replaces by its nature: it pays too little more.
      ['insufficient fee, rejecting replacement', 'feeTooLow', 'a'.repeat(64)],
      ['min relay fee not met, 14 < 141', 'feeTooLow', 'a'.repeat(64)],
      ['bad-txns-inputs-missingorspent', undefined],
      [null, undefined],
    ] as [string | null, string | undefined, string?][]) {
      row.lastError = lastError;
      row.replacesTxid = replacesTxid;
      expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, dto))).toEqual({
        status: 422,
        code: 'BroadcastRejected',
        reason,
      });
      // The payment a cancellation or speed-up was to replace is out: no sentence of it invites a new payment.
      const answer = (await service.submit(ACCOUNT, REGTEST, dto).catch((error) => error)) as HttpException;
      const { userMessage } = answer.getResponse() as { userMessage: string };
      expect(userMessage === REPLACEMENT_NOT_SENT).toBe(replacesTxid !== null);
    }
    row.status = 'failed';
    const failed = (await service.submit(ACCOUNT, REGTEST, dto).catch((error) => error)) as HttpException;
    expect(failed.getResponse()).toMatchObject({ code: 'BroadcastFailed', userMessage: expect.any(String) });
    row.replacesTxid = 'a'.repeat(64);
    const replacement = (await service.submit(ACCOUNT, REGTEST, dto).catch((error) => error)) as HttpException;
    expect(replacement.getResponse()).toMatchObject({ code: 'BroadcastFailed', userMessage: REPLACEMENT_NOT_SENT });
    row.status = 'rejected';
    row.replacesTxid = null;
    // The node had accepted it before: other nodes may still hold it, so the answer says so and no cause to pay again.
    row.lastError = 'mempool min fee not met, 282 < 1410';
    row.broadcastAt = new Date();
    expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, dto))).toMatchObject({
      code: 'BroadcastRejected',
      reason: 'refusedAfterSent',
    });
    await expect(service.prepare(ACCOUNT, REGTEST, prepareDto())).resolves.toMatchObject({ inputs: payment.inputs });
  });

  it.each<[string, (store: ReturnType<typeof funded>['store'], prepareId: string) => void, string | null]>([
    // In a block: its coin is gone from the synced address.
    ['whose coin its own transaction spent', (store) => void store.outputs.splice(0), 'inputsSpent'],
    ['whose fee the node no longer relays', (store) => void (store.relay = { rate: 50 }), 'feeTooLow'],
    ['that was released', (store, id) => endPrepare(store, id, 'released'), 'released'],
    ['that was superseded', (store, id) => endPrepare(store, id, 'superseded'), 'superseded'],
  ])('answers a payment %s as submitted once its transaction is out, never with 410', async (_name, end, reason) => {
    const { service, store, payment, transactionHex } = await prepared();
    end(store, payment.prepareId);
    const signed = { prepareId: payment.prepareId, transactionHex };
    const expired = { status: 410, code: 'PrepareExpired', reason };
    expect(await refusalOf(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual(expired);
    expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, signed))).toEqual(expired);

    // The signed transaction was sent outside of this service, and the chain sync sees it.
    store.seen.add(payment.txid);
    for (const ask of [
      () => service.check(ACCOUNT, REGTEST, payment.prepareId),
      () => service.confirmationTarget(ACCOUNT, REGTEST, payment.prepareId),
    ]) {
      expect(await walletCodeAsync(ask)).toEqual({ status: 409, code: 'PrepareAlreadySubmitted' });
    }
    for (const dto of [signed, { prepareId: payment.prepareId }]) {
      await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toEqual({
        httpStatus: 200,
        body: { txid: payment.txid, prepareId: payment.prepareId, status: 'broadcast', alreadySubmitted: true },
      });
    }
    expect(store.outbox.size).toBe(0);
  });

  it('answers an ended payment queued, not broadcast, while another prepared payment only has it queued', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    // The same transaction, prepared and submitted again (here by hand: the change position of a prepare is random).
    const again = randomUUID();
    store.prepared.set(again, { ...store.prepared.get(payment.prepareId), id: again } as never);
    endPrepare(store, payment.prepareId, 'superseded');
    store.onQueue = () => undefined;
    await expect(service.submit(ACCOUNT, REGTEST, { prepareId: again, transactionHex })).resolves.toMatchObject({
      httpStatus: 202,
      body: { alreadySubmitted: false },
    });
    const signed = { prepareId: payment.prepareId, transactionHex };
    const byId = { prepareId: payment.prepareId };
    const row = store.rowOf(again) as OutgoingRow;
    for (const [status, httpStatus, answer] of [
      ['queued', 202, 'queued'],
      ['broadcast', 200, 'broadcast'],
      ['confirmed', 200, 'broadcast'],
    ] as const) {
      row.status = status;
      for (const dto of [signed, byId]) {
        await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toEqual({
          httpStatus,
          body: { txid: payment.txid, prepareId: payment.prepareId, status: answer, alreadySubmitted: true },
        });
      }
      expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual({
        status: 409,
        code: 'PrepareAlreadySubmitted',
      });
    }
    // One transaction, one row, one notification of the broadcaster.
    expect(store.outbox.size).toBe(1);
    expect(store.notifications).toEqual([REGTEST]);
    // The node refused it: it is out nowhere, and the ended payment is what it was.
    row.status = 'rejected';
    for (const dto of [signed, byId]) {
      expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, dto))).toMatchObject({ reason: 'superseded' });
    }
    expect(store.outbox.size).toBe(1);
  });

  it.each([
    ['speedUp', 'PaymentSpedUp', 'f'.repeat(64)],
    ['cancel', 'PaymentCancelled', undefined],
  ] as const)(
    'answers a prepare whose transaction another prepare submitted with its outcome once a %s of it is in a block',
    async (kind, code, replacedBy) => {
      const { service, store, payment, transactionHex } = await prepared();
      // Three prepares of one transaction: the submitted one, an ended one and one that is still live.
      const [submitted, live] = [randomUUID(), randomUUID()];
      for (const id of [submitted, live]) {
        store.prepared.set(id, { ...store.prepared.get(payment.prepareId), id } as never);
      }
      endPrepare(store, payment.prepareId, 'superseded');
      await service.submit(ACCOUNT, REGTEST, { prepareId: submitted, transactionHex });
      const row = store.rowOf(submitted) as OutgoingRow;
      const replacement = { ...row, prepareId: randomUUID(), txid: 'f'.repeat(64), replacesTxid: payment.txid };
      store.outbox.set('replacement', { ...replacement, replacementKind: kind, status: 'broadcast' } as never);
      const change = (status: OutgoingRow['status'], of: OutgoingRow['status']) => {
        (store.outbox.get('replacement') as OutgoingRow).status = status;
        row.status = of;
      };
      const asks = [payment.prepareId, live].flatMap((prepareId) => [{ prepareId, transactionHex }, { prepareId }]);
      const answersAll = async (answer: (dto: (typeof asks)[number]) => Promise<void>) => {
        for (const dto of asks) {
          expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, dto.prepareId))).toEqual({
            status: 409,
            code: 'PrepareAlreadySubmitted',
          });
          await answer(dto);
        }
      };
      const sent = (dto: (typeof asks)[number]) =>
        expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toMatchObject({
          httpStatus: 200,
          body: { txid: payment.txid, prepareId: dto.prepareId, status: 'broadcast', alreadySubmitted: true },
        });
      const replaced = async (dto: (typeof asks)[number]) => {
        const refusal = await service.submit(ACCOUNT, REGTEST, dto).catch((error: HttpException) => error);
        expect((refusal as HttpException).getStatus()).toBe(409);
        const { code: answered, replacedBy: by } = (refusal as HttpException).getResponse() as Record<string, unknown>;
        expect([answered, by]).toEqual([code, replacedBy]);
      };
      // The coin is spent by a version of the payment.
      store.outputs.splice(0);
      // The replacement is only out: one of the two gets into a block.
      await answersAll(sent);
      change('confirmed', 'replaced');
      await answersAll(replaced);

      // A day later the sweep keeps the ended one, and it answers the same, however often it sweeps.
      const start = Date.now();
      for (const days of [2, 400]) {
        store.now = () => start + days * DAY_MS;
        await store.underSpendLock(REGTEST, null, (spend) => spend.sweepEnded());
        await answersAll(replaced);
      }
      // A reorg takes the replacement out of its block: the payment is out again, and still nobody is asked to pay again.
      change('broadcast', 'broadcast');
      await answersAll(sent);
      expect(store.outbox.size).toBe(2);
      expect(store.notifications).toEqual([REGTEST]);
    },
  );

  /** An ended payment, a second prepared payment of the same transaction, and how the outbox takes that one. */
  async function preparedTwice() {
    const context = await prepared();
    const { store, payment } = context;
    const again = randomUUID();
    store.prepared.set(again, { ...store.prepared.get(payment.prepareId), id: again } as never);
    endPrepare(store, payment.prepareId, 'superseded');
    /** The second one as a committed submit leaves it. */
    const submitAgain = (row: Partial<OutgoingRow> = {}) => {
      (store.prepared.get(again) as { submittedAt: Date | null }).submittedAt = new Date();
      store.outbox.set('again', {
        blockchain: REGTEST,
        walletAccountId: ACCOUNT,
        prepareId: again,
        txid: payment.txid,
        status: 'queued',
        broadcastAt: null,
        lastError: null,
        inputs: payment.inputs,
        ...row,
      } as never);
    };
    const sweep = () => store.underSpendLock(REGTEST, null, (spend) => spend.sweepEnded());
    return { ...context, again, submitAgain, sweep };
  }

  const alreadySubmitted = { status: 409, code: 'PrepareAlreadySubmitted' };

  describe('the same payment prepared again and again', () => {
    /** 30 prepares of one transaction, each after the one before was released or superseded; the ids, oldest first. */
    async function preparedOften() {
      const context = await prepared();
      const { service, store, payment } = context;
      // One output, so every prepare builds the same transaction.
      const again = () => service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: 'max' }));
      const ids: string[] = [];
      const first = await again();
      ids.push(first.prepareId);
      for (let count = 1; count < 30; count++) {
        if (count % 2 === 0) {
          await service.cancel(ACCOUNT, REGTEST, ids[ids.length - 1]);
        }
        const next = await again();
        expect(next.txid).toBe(first.txid);
        ids.push(next.prepareId);
      }
      store.prepared.delete(payment.prepareId);
      const live = ids[ids.length - 1];
      return { ...context, first, ids, live, earlier: ids.slice(0, -1), transactionHex: signedHex(first) };
    }

    it('stores a few ended rows of it only, and refuses none of the prepares', async () => {
      const { store, ids, live } = await preparedOften();
      expect(new Set(ids).size).toBe(30);
      expect([...store.prepared.keys()]).toEqual(ids.slice(-1 - MAX_ENDED_PREPARES_PER_TRANSACTION));
      expect(store.live(store.prepared.get(live) as never)).toBe(true);
    });

    it('answers every earlier id as ended while nothing was sent, and never accepts a submit of it', async () => {
      const { service, store, earlier, transactionHex } = await preparedOften();
      for (const id of earlier) {
        const stored = store.prepared.has(id);
        for (const ask of [
          () => service.check(ACCOUNT, REGTEST, id),
          () => service.submit(ACCOUNT, REGTEST, { prepareId: id, transactionHex }),
          () => service.submit(ACCOUNT, REGTEST, { prepareId: id }),
        ]) {
          const refusal = await refusalOf(ask);
          expect(refusal).toMatchObject({ status: 410, code: 'PrepareExpired' });
          // The cause goes with the row.
          expect(refusal.reason === undefined).toBe(!stored);
        }
        await expect(service.cancel(ACCOUNT, REGTEST, id)).resolves.toBeUndefined();
        // Another account learns nothing of it.
        expect(await walletCodeAsync(() => service.check(OTHER_ACCOUNT, REGTEST, id))).toEqual({
          status: 404,
          code: 'PrepareNotFound',
        });
      }
      expect(store.outbox.size).toBe(0);
    });

    it.each([
      ['queued', null],
      ['broadcast', new Date()],
      ['rejected', new Date()],
    ] as const)('answers every earlier id with the outcome once the last one is submitted: %s', async (status, at) => {
      const { service, store, first, live, earlier, transactionHex } = await preparedOften();
      store.onQueue = (row) => Object.assign(row, { status, broadcastAt: at });
      await service.submit(ACCOUNT, REGTEST, { prepareId: live, transactionHex }).catch(() => undefined);
      const start = Date.now();
      // Also long after: the sweep deletes the ended rows, and the submitted one answers for them.
      for (const days of [0, 2, 400]) {
        store.now = () => start + days * DAY_MS;
        await store.underSpendLock(REGTEST, null, (spend) => spend.sweepEnded());
        expect(store.prepared.size).toBe(days === 0 ? 1 + MAX_ENDED_PREPARES_PER_TRANSACTION : 1);
        for (const id of earlier) {
          expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, id))).toEqual(alreadySubmitted);
          expect(await walletCodeAsync(() => service.cancel(ACCOUNT, REGTEST, id))).toEqual(alreadySubmitted);
          for (const dto of [{ prepareId: id, transactionHex }, { prepareId: id }]) {
            if (status === 'rejected') {
              expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, dto))).toMatchObject({
                status: 422,
                code: 'BroadcastRejected',
              });
            } else {
              await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toMatchObject({
                httpStatus: status === 'queued' ? 202 : 200,
                body: { txid: first.txid, prepareId: id, status, alreadySubmitted: true },
              });
            }
          }
        }
      }
      expect(store.outbox.size).toBe(1);
    });

    it('answers an earlier id as ended again when the node refused the last one at once, and as sent if it shows up', async () => {
      const { service, store, first, live, earlier, transactionHex } = await preparedOften();
      store.onQueue = (row) => Object.assign(row, { status: 'rejected', lastError: 'min relay fee not met' });
      await service.submit(ACCOUNT, REGTEST, { prepareId: live, transactionHex }).catch(() => undefined);
      const start = Date.now();
      store.now = () => start + 2 * DAY_MS;
      await store.underSpendLock(REGTEST, null, (spend) => spend.sweepEnded());
      // Nothing stays behind for good but the submitted one.
      expect([...store.prepared.keys()]).toEqual([live]);
      expect(await refusalOf(() => service.check(ACCOUNT, REGTEST, earlier[0]))).toMatchObject({ status: 410 });
      store.seen.add(first.txid);
      expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, earlier[0]))).toEqual(alreadySubmitted);
    });
  });

  // Every place that could tell a client to pay again. The other submit holds the locks while the request reads, and
  // commits before the request gets them: only a decision under the locks sees it.
  it.each<[string, (service: BitcoinSendService, prepareId: string, transactionHex: string) => Promise<unknown>]>([
    ['check', (service, prepareId) => service.check(ACCOUNT, REGTEST, prepareId)],
    ['confirm/begin', (service, prepareId) => service.confirmationTarget(ACCOUNT, REGTEST, prepareId)],
    ['cancel', (service, prepareId) => service.cancel(ACCOUNT, REGTEST, prepareId)],
    ['submit', (service, prepareId, transactionHex) => service.submit(ACCOUNT, REGTEST, { prepareId, transactionHex })],
    ['submit by its id', (service, prepareId) => service.submit(ACCOUNT, REGTEST, { prepareId })],
  ])('never misses a submit of the same transaction through another prepare at %s', async (place, ask) => {
    // The ended payment is still there under the locks, or was swept (`cancel` never read it then).
    for (const swept of place === 'cancel' ? [false] : [false, true]) {
      const { service, store, payment, transactionHex, submitAgain } = await preparedTwice();
      const lock = store.underSpendLock.bind(store);
      jest.spyOn(store, 'underSpendLock').mockImplementationOnce(async (blockchain, account, work, waitMs) => {
        submitAgain();
        if (swept) {
          store.prepared.delete(payment.prepareId);
        }
        return lock(blockchain, account, work, waitMs);
      });
      const run = () => ask(service, payment.prepareId, transactionHex);
      if (place.startsWith('submit')) {
        await expect(run()).resolves.toEqual({
          httpStatus: 202,
          body: { txid: payment.txid, prepareId: payment.prepareId, status: 'queued', alreadySubmitted: true },
        });
      } else {
        expect(await walletCodeAsync(run)).toEqual(alreadySubmitted);
      }
      expect(store.outbox.size).toBe(1);
    }
  });

  it('answers 404 at the check when the payment was swept before its 410 was confirmed and nothing is out', async () => {
    const { service, store, payment } = await prepared();
    endPrepare(store, payment.prepareId, 'released');
    const lock = store.underSpendLock.bind(store);
    jest.spyOn(store, 'underSpendLock').mockImplementationOnce(async (blockchain, account, work, waitMs) => {
      store.prepared.delete(payment.prepareId);
      return lock(blockchain, account, work, waitMs);
    });
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual({
      status: 404,
      code: 'PrepareNotFound',
    });
  });

  it('keeps an ended payment past its day while another prepare can pay the same transaction, or did', async () => {
    const { service, store, payment, transactionHex, again, sweep } = await preparedTwice();
    const start = Date.now();
    store.now = () => start + 30 * DAY_MS;
    await sweep();
    expect(await refusalOf(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toMatchObject({
      status: 410,
      reason: 'superseded',
    });
    // The other one is paid now, long after this one ended: this one is answered as paid.
    store.onQueue = () => undefined;
    await service.submit(ACCOUNT, REGTEST, { prepareId: again, transactionHex });
    await sweep();
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual(alreadySubmitted);
    // Refused at once: nothing is out, and the submitted one still keeps it, as the chain may show the payment later.
    (store.rowOf(again) as OutgoingRow).status = 'rejected';
    await sweep();
    expect(await refusalOf(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toMatchObject({ status: 410 });
    store.seen.add(payment.txid);
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual(alreadySubmitted);
  });

  it('deletes both prepares of a transaction once both ended a day ago; another account’s one keeps neither', async () => {
    const { store, payment, again, sweep } = await preparedTwice();
    const theirs = randomUUID();
    store.prepared.set(theirs, {
      ...store.prepared.get(again),
      id: theirs,
      walletAccountId: OTHER_ACCOUNT,
    } as never);
    const start = Date.now();
    store.now = () => start + DAY_MS;
    endPrepare(store, again, 'released');
    await sweep();
    // The later one ended only now: it is no longer live, so it keeps nothing.
    expect([payment.prepareId, again, theirs].map((id) => store.prepared.has(id))).toEqual([false, true, true]);
    store.now = () => start + 2 * DAY_MS;
    await sweep();
    expect([...store.prepared.keys()]).toEqual([theirs]);
  });

  it('never releases a payment whose transaction is out: that answer would say nothing was sent', async () => {
    const { service, store, payment, again, submitAgain } = await preparedTwice();
    const release = (id: string) => walletCodeAsync(() => service.cancel(ACCOUNT, REGTEST, id));
    submitAgain({ status: 'broadcast' });
    expect(await release(payment.prepareId)).toEqual(alreadySubmitted);
    // Sent outside of this service, while the payment is still live: it stays as it is.
    store.outbox.clear();
    (store.prepared.get(again) as { submittedAt: Date | null }).submittedAt = null;
    store.seen.add(payment.txid);
    expect(await release(again)).toEqual(alreadySubmitted);
    expect(store.live(store.prepared.get(again) as never)).toBe(true);
    // Nowhere: released.
    store.seen.clear();
    await expect(service.cancel(ACCOUNT, REGTEST, again)).resolves.toBeUndefined();
    expect(store.live(store.prepared.get(again) as never)).toBe(false);
  });

  it('answers a payment as sent when another prepare of its transaction is marked submitted without a row', async () => {
    const { service, store, payment, transactionHex, again } = await preparedTwice();
    // Marked by the sweep while the transaction was in a block; the chain sync no longer stores that.
    (store.prepared.get(again) as { submittedAt: Date | null }).submittedAt = new Date();
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual(alreadySubmitted);
    for (const dto of [{ prepareId: payment.prepareId, transactionHex }, { prepareId: payment.prepareId }]) {
      await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toMatchObject({
        httpStatus: 200,
        body: { status: 'broadcast', alreadySubmitted: true },
      });
    }
    expect(store.outbox.size).toBe(0);
  });

  it('answers a payment the node refused after it had taken it through another prepare as that one, never 410', async () => {
    const { service, store, payment, transactionHex, submitAgain, sweep } = await preparedTwice();
    submitAgain({ status: 'rejected', broadcastAt: new Date(), lastError: 'bad-txns-inputs-missingorspent' });
    // Other nodes may still hold the transaction, so no answer invites to pay again: as the submitted one.
    const refused = { status: 422, code: 'BroadcastRejected', reason: 'refusedAfterSent' };
    const asks = [{ prepareId: payment.prepareId, transactionHex }, { prepareId: payment.prepareId }];
    const start = Date.now();
    for (const days of [0, 2, 400]) {
      store.now = () => start + days * DAY_MS;
      await sweep();
      expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual(alreadySubmitted);
      expect(await walletCodeAsync(() => service.cancel(ACCOUNT, REGTEST, payment.prepareId))).toEqual(
        alreadySubmitted,
      );
      for (const dto of asks) {
        expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, dto))).toEqual(refused);
      }
    }

    // A third one, still live, can be sent; what passes by itself stays what it is.
    const third = randomUUID();
    const live = {
      ...store.prepared.get(payment.prepareId),
      id: third,
      submittedAt: null,
      expiresAt: new Date(payment.expiresAt),
      endReason: null,
    };
    store.prepared.set(third, live as never);
    await expect(service.check(ACCOUNT, REGTEST, third)).resolves.toMatchObject({ id: third });
    const tip = store.tip;
    store.tip = undefined;
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, third))).toEqual({
      status: 503,
      code: 'ChainSyncStale',
    });
    store.tip = tip;
    // One that can no longer be sent answers that refusal as well, and ends with it.
    const fourth = randomUUID();
    store.prepared.set(fourth, { ...live, id: fourth } as never);
    const relay = store.relay;
    for (const rate of [{ rate: 50 }, relay]) {
      store.relay = rate;
      expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, { prepareId: fourth, transactionHex }))).toEqual(
        refused,
      );
      expect(store.prepared.get(fourth)?.endReason).toBe('feeTooLow');
    }
    // By its id alone it answers that refusal and ends, so a signed submit that arrives later sends nothing.
    expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, { prepareId: third }))).toEqual(refused);
    expect(store.live(store.prepared.get(third) as never)).toBe(false);
    expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, { prepareId: third, transactionHex }))).toEqual(
      refused,
    );
    expect(store.outbox.size).toBe(1);
  });

  it('answers a payment the sweep marked with how far its transaction got since, not with the refusal before', async () => {
    const { service, store, payment, transactionHex, submitAgain, sweep } = await preparedTwice();
    submitAgain({ status: 'rejected', broadcastAt: new Date(), lastError: 'bad-txns-inputs-missingorspent' });
    const start = Date.now();
    store.now = () => start + 2 * DAY_MS;
    await sweep();
    // Marked submitted, without a row of its own.
    expect(store.prepared.get(payment.prepareId)?.submittedAt).toBeTruthy();
    expect(store.rowOf(payment.prepareId)).toBeUndefined();
    const asks = [{ prepareId: payment.prepareId, transactionHex }, { prepareId: payment.prepareId }];
    const refused = { status: 422, code: 'BroadcastRejected', reason: 'refusedAfterSent' };
    for (const dto of asks) {
      expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, dto))).toEqual(refused);
    }

    // Prepared once more and submitted: the same transaction, which the node takes this time.
    const later = { ...(store.outbox.get('again') as OutgoingRow), prepareId: randomUUID(), lastError: null };
    for (const [status, httpStatus, answer] of [
      ['queued', 202, 'queued'],
      ['broadcast', 200, 'broadcast'],
      ['confirmed', 200, 'broadcast'],
    ] as const) {
      store.outbox.set('later', { ...later, status } as never);
      for (const dto of asks) {
        await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toEqual({
          httpStatus,
          body: { txid: payment.txid, prepareId: payment.prepareId, status: answer, alreadySubmitted: true },
        });
      }
    }
    // The node refused it at once: nothing newer is out, so the refusal before stays the answer.
    store.outbox.set('later', { ...later, status: 'rejected', broadcastAt: null } as never);
    for (const dto of asks) {
      expect(await refusalOf(() => service.submit(ACCOUNT, REGTEST, dto))).toEqual(refused);
    }
    // Seen by the chain sync, without any newer row.
    store.seen.add(payment.txid);
    for (const dto of asks) {
      await expect(service.submit(ACCOUNT, REGTEST, dto)).resolves.toMatchObject({ body: { status: 'broadcast' } });
    }
    expect(store.outbox.size).toBe(2);
  });

  it('refuses a payment while the chain sync is not current, by the rule of prepare, and sends it once it is', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    const fresh = store.tip;
    const signed = { prepareId: payment.prepareId, transactionHex };
    const asks = [
      () => service.check(ACCOUNT, REGTEST, payment.prepareId),
      () => service.confirmationTarget(ACCOUNT, REGTEST, payment.prepareId),
      () => service.submit(ACCOUNT, REGTEST, signed),
    ];
    const stale = { status: 503, code: 'ChainSyncStale' };
    for (const tip of [
      undefined,
      { height: 105, nodeHeight: 105, ageMs: MAX_TIP_AGE_MS + 1 },
      { height: 105, nodeHeight: 105 + MAX_INDEX_LAG_BLOCKS + 1, ageMs: 0 },
    ]) {
      store.tip = tip;
      for (const ask of [...asks, () => service.prepare(OTHER_ACCOUNT, REGTEST, prepareDto())]) {
        expect(await walletCodeAsync(ask)).toEqual(stale);
      }
    }
    // Neither does old data end it: a coin that looks spent is no 410 that invites a new payment.
    store.outputs[0].spentBy = 'f'.repeat(64);
    for (const ask of asks) {
      expect(await walletCodeAsync(ask)).toEqual(stale);
    }
    delete store.outputs[0].spentBy;
    // Out already: answered as sent, whatever the age of the tip.
    store.seen.add(payment.txid);
    expect(await walletCodeAsync(asks[0])).toEqual({ status: 409, code: 'PrepareAlreadySubmitted' });
    await expect(asks[2]()).resolves.toMatchObject({ body: { status: 'broadcast', alreadySubmitted: true } });
    store.seen.delete(payment.txid);
    expect(store.outbox.size).toBe(0);
    expect(store.live(store.prepared.get(payment.prepareId) as never)).toBe(true);

    // At the limits prepare accepts, the same payment is sent.
    store.tip = { height: 105, nodeHeight: 105 + MAX_INDEX_LAG_BLOCKS, ageMs: MAX_TIP_AGE_MS };
    await expect(asks[0]()).resolves.toMatchObject({ id: payment.prepareId });
    await expect(asks[2]()).resolves.toMatchObject({ body: { alreadySubmitted: false } });
    // A submitted payment answers its status without a current tip.
    store.tip = undefined;
    await expect(asks[2]()).resolves.toMatchObject({ body: { status: 'broadcast', alreadySubmitted: true } });
    store.tip = fresh;
  });

  it('waits only briefly for the locks at the check, which it needs for a 410 alone', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    store.lockWaits.splice(0);
    await service.check(ACCOUNT, REGTEST, payment.prepareId);
    expect(store.lockWaits).toEqual([]);
    store.relay = { rate: 50 };
    for (const ask of [
      () => service.check(ACCOUNT, REGTEST, payment.prepareId),
      () => service.confirmationTarget(ACCOUNT, REGTEST, payment.prepareId),
      () => service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex }),
    ]) {
      expect(await refusalOf(ask)).toMatchObject({ status: 410, reason: 'feeTooLow' });
    }
    expect(store.lockWaits).toEqual([CHECK_LOCK_TIMEOUT_MS, CHECK_LOCK_TIMEOUT_MS, SPEND_LOCK_TIMEOUT_MS]);
    // Not free in time: refused as busy, never with a 410 that was not confirmed.
    jest.spyOn(store, 'underSpendLock').mockRejectedValueOnce(walletError(503, 'SpendLockBusy'));
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual({
      status: 503,
      code: 'SpendLockBusy',
    });
  });

  it('answers the check with 409, not 410, when a submit of the payment queues it meanwhile', async () => {
    const { service, store, payment, transactionHex } = await prepared();
    store.relay = { rate: 50 };
    const snapshot = store.underReadSnapshot.bind(store);
    // The submit passed its checks before the fee rose, and commits after the check read its snapshot.
    jest.spyOn(store, 'underReadSnapshot').mockImplementationOnce(async (blockchain, read) => {
      const answer = snapshot(blockchain, read);
      await answer.catch(() => undefined);
      store.relay = undefined;
      await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex });
      return answer;
    });
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual({
      status: 409,
      code: 'PrepareAlreadySubmitted',
    });
    expect(store.outbox.size).toBe(1);
  });

  it('checks only a payment of the account, and refuses while another payment is unresolved', async () => {
    const { service, store, payment } = await prepared();
    for (const [account, blockchain, id] of [
      [OTHER_ACCOUNT, REGTEST, payment.prepareId],
      [ACCOUNT, 'BitcoinTestnet4', payment.prepareId],
      [ACCOUNT, REGTEST, randomUUID()],
      [ACCOUNT, REGTEST, 'not-a-uuid'],
    ]) {
      expect(await walletCodeAsync(() => service.check(account, blockchain, id))).toEqual({
        status: 404,
        code: 'PrepareNotFound',
      });
    }
    expect(await walletCodeAsync(() => service.check(ACCOUNT, 'Litecoin', payment.prepareId))).toEqual({
      status: 404,
      code: 'EsploraNotConfigured',
    });
    store.fund(100_000, 'b', CHANGE);
    const other = await service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [CHANGE] }));
    store.onQueue = () => undefined;
    await service.submit(ACCOUNT, REGTEST, { prepareId: other.prepareId, transactionHex: signedHex(other) });
    expect(await walletCodeAsync(() => service.check(ACCOUNT, REGTEST, payment.prepareId))).toEqual({
      status: 409,
      code: 'PaymentUnresolved',
    });
    // The check changed nothing and took no lock on the row.
    expect(store.live(store.prepared.get(payment.prepareId) as never)).toBe(true);
    expect(store.preparedLocks).toEqual([other.prepareId]);
  });
});

describe('outgoing transactions in the account view', () => {
  const row = (change: Partial<OutgoingRow>): OutgoingRow => ({
    txid: 'a'.repeat(64),
    prepareId: null,
    status: 'queued',
    attempts: 0,
    lastError: 'node said no',
    amount: '40000',
    fee: '282',
    destination: DESTINATION,
    createdAt: new Date('2026-12-01T10:00:00Z'),
    broadcastAt: null,
    confirmedAt: null,
    blockHeight: null,
    ...change,
  });

  it('maps a row and shows the node’s reason only for rejected and failed transactions', () => {
    expect(outgoingView(row({}))).toEqual({
      txid: 'a'.repeat(64),
      prepareId: null,
      status: 'queued',
      amount: 40_000,
      fee: 282,
      destination: DESTINATION,
      createdAt: '2026-12-01T10:00:00.000Z',
      broadcastAt: null,
      confirmedAt: null,
      blockHeight: null,
      attempts: 0,
      reason: null,
      replacesTxid: null,
      cancellable: false,
      cancellation: null,
      // README.md "Sales": an ordinary payment pays no sale.
      sale: null,
    });
    const confirmed = row({
      status: 'confirmed',
      broadcastAt: new Date('2026-12-01T10:00:01Z'),
      confirmedAt: new Date('2026-12-01T10:10:00Z'),
      blockHeight: 106,
    });
    expect(outgoingView(confirmed)).toMatchObject({
      broadcastAt: '2026-12-01T10:00:01.000Z',
      confirmedAt: '2026-12-01T10:10:00.000Z',
      blockHeight: 106,
      reason: null,
    });
    expect(outgoingView(row({ status: 'rejected' })).reason).toBe('node said no');
    expect(outgoingView(row({ status: 'failed' })).reason).toBe('node said no');
  });

  it('lists the account’s rows of the blockchain', async () => {
    const { service, store } = funded();
    const payment = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex: signedHex(payment) });
    expect(await service.outgoing(ACCOUNT, REGTEST, null)).toEqual([
      expect.objectContaining({ txid: payment.txid, status: 'broadcast', prepareId: payment.prepareId }),
    ]);
    expect(await service.outgoing(OTHER_ACCOUNT, REGTEST, null)).toEqual([]);
    expect(store.outbox.size).toBe(1);
  });
});
