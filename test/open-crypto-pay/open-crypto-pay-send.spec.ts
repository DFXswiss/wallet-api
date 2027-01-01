import type { HttpException } from '@nestjs/common';
import * as btc from '@scure/btc-signer';
import { CHECK_LOCK_TIMEOUT_MS, MAX_LIVE_PREPARES, PREPARE_EXPIRES_AT } from '../../src/bitcoin/bitcoin-limits';
import {
  HandoverPrepare,
  MAX_HANDOVER_INPUTS,
  handoverFeeRate,
  outgoingView,
} from '../../src/bitcoin/bitcoin-send.service';
import { MAX_FEE_RATE_SAT_PER_VB } from '../../src/bitcoin/fee-estimates';
import { FINAL_SEQUENCE, RBF_SEQUENCE } from '../../src/bitcoin/psbt-builder';
import { walletError } from '../../src/common/wallet-error';
import { walletCode, walletCodeAsync } from '../bitcoin-fixtures';
import { ACCOUNT, CHANGE, OTHER_ACCOUNT, RECEIVE, prepareDto, sendSetup, signedHex } from '../send/send.fixtures';
import { featuresWith } from '../wallet-features.fixtures';

// The Bitcoin payment of an OpenCryptoPay link in the send service: the provider broadcasts it, this service never does.

const BLOCKCHAIN = 'BitcoinRegtest';
const PAYMENT = '00000000-0000-4000-8000-00000000d001';
const OTHER_PAYMENT = '00000000-0000-4000-8000-00000000d003';
const KEY = { link: 'https://api.dfx.swiss/v1/lnurlp/pl_1', paymentId: 'plp_1' };
const HOUR = 60 * 60_000;

const PAY = { openCryptoPayId: PAYMENT, key: KEY, recover: false };
const TAKE_BACK = { openCryptoPayId: PAYMENT, key: KEY, recover: true };

function handover(overrides: Partial<HandoverPrepare> = {}): HandoverPrepare {
  return { openCryptoPayId: PAYMENT, key: KEY, expiresAt: new Date(Date.now() + 120_000), minFeeRate: 0, ...overrides };
}

/** A funded wallet whose payments stay queued, as the broadcaster never takes one of the provider. */
function setup(features = featuresWith({ transactionPasskeyConfirmation: false })) {
  const { service, store } = sendSetup({ features });
  store.fund(100_000, 'a');
  store.synced(CHANGE);
  store.onQueue = () => undefined;
  const prepare = (overrides: Partial<HandoverPrepare> = {}) =>
    service.prepare(ACCOUNT, BLOCKCHAIN, prepareDto(), handover(overrides));
  /** A payment handed over for the first time `ago` milliseconds ago, without an answer. */
  const lost = async (ago: number) => {
    const prepared = await prepare();
    const transactionHex = signedHex(prepared);
    await service.submit(ACCOUNT, BLOCKCHAIN, { prepareId: prepared.prepareId, transactionHex }, undefined, PAY);
    const row = store.rowOf(prepared.prepareId);
    if (!row) {
      throw new Error('not queued');
    }
    row.handoverSentAt = new Date(Date.now() - ago);
    return { prepared, row };
  };
  return { service, store, prepare, lost };
}

describe('the fee rate of a payment the provider broadcasts', () => {
  it('is at least the lowest rate of the provider: a chosen speed is raised, a typed rate refused', () => {
    expect(handoverFeeRate(3, false, undefined, 2)).toBe(3);
    expect(handoverFeeRate(1, false, undefined, 2)).toBe(2);
    expect(handoverFeeRate(1, false, undefined, 1.23)).toBe(1.3);
    expect(handoverFeeRate(1, false, undefined, 1.1)).toBe(1.1);
    expect(handoverFeeRate(1, true, undefined, 0)).toBe(1);
    expect(handoverFeeRate(2, true, undefined, 2)).toBe(2);
    expect(walletCode(() => handoverFeeRate(1, true, undefined, 2))).toEqual({
      status: 422,
      code: 'FeeRateOutOfRange',
    });
  });

  it('is never lifted above the highest rate of the wallet, however it was chosen', () => {
    const max = MAX_FEE_RATE_SAT_PER_VB;
    expect(handoverFeeRate(1, false, undefined, max)).toBe(max);
    for (const minFeeRate of [max + 0.01, 50_000, Number.POSITIVE_INFINITY, Number.NaN]) {
      for (const typed of [true, false]) {
        expect(walletCode(() => handoverFeeRate(1, typed, undefined, minFeeRate))).toEqual({
          status: 409,
          code: 'OpenCryptoPayMethodUnavailable',
        });
      }
    }
  });
});

describe('preparing a Bitcoin payment of OpenCryptoPay', () => {
  it('ends with the quote, however far away that is', async () => {
    const { store, prepare } = setup();
    for (const ahead of [60_000, 3 * HOUR]) {
      const expiresAt = new Date(Date.now() + ahead);
      const prepared = await prepare({ expiresAt });
      expect(prepared.expiresAt).toBe(expiresAt.toISOString());
      expect(store.prepared.get(prepared.prepareId)).toMatchObject({
        openCryptoPayId: PAYMENT,
        handoverUntil: expiresAt,
        expiresAt,
      });
    }
  });

  it('ends the oldest prepared payment at the cap instead of refusing', async () => {
    const { store, prepare } = setup();
    const [oldest] = store.fillLive(ACCOUNT);
    await prepare();
    expect(oldest.endReason).toBe('superseded');
    expect(await store.countLive(ACCOUNT)).toBe(MAX_LIVE_PREPARES);
  });

  it('refuses a quote that ran out, and reserves nothing', async () => {
    const { store, prepare } = setup();
    expect(await walletCodeAsync(() => prepare({ expiresAt: new Date(Date.now() - 1) }))).toEqual({
      status: 410,
      code: 'OpenCryptoPayExpired',
    });
    expect(store.prepared.size).toBe(0);
  });

  it('refuses a typed rate below the lowest one of the provider and raises a chosen speed to it', async () => {
    const { service, prepare } = setup();
    expect(await walletCodeAsync(() => prepare({ minFeeRate: 5 }))).toEqual({
      status: 422,
      code: 'FeeRateOutOfRange',
    });
    const chosen = prepareDto({ feeRateSatPerVb: undefined, feeRate: 'slow' });
    const raised = await service.prepare(ACCOUNT, BLOCKCHAIN, chosen, handover({ minFeeRate: 5 }));
    expect(raised.feeRate).toBe(5);
  });

  it('refuses an oversized lowest rate of the provider, and reserves nothing', async () => {
    const { service, store } = setup();
    const chosen = prepareDto({ feeRateSatPerVb: undefined, feeRate: 'slow' });
    const oversized = handover({ minFeeRate: MAX_FEE_RATE_SAT_PER_VB + 1 });
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, BLOCKCHAIN, chosen, oversized))).toEqual({
      status: 409,
      code: 'OpenCryptoPayMethodUnavailable',
    });
    expect(store.prepared.size).toBe(0);
  });

  it('signals no BIP 125, whatever is asked; an ordinary payment still does', async () => {
    const { service } = setup();
    const sequences = ({ psbt }: { psbt: string }) => {
      const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(psbt, 'base64')));
      return Array.from({ length: tx.inputsLength }, (_, index) => tx.getInput(index).sequence);
    };
    const paid = await service.prepare(ACCOUNT, BLOCKCHAIN, prepareDto({ rbf: true }), handover());
    expect(paid.rbf).toBe(false);
    expect(new Set(sequences(paid))).toEqual(new Set([FINAL_SEQUENCE]));
    const ordinary = await service.prepare(ACCOUNT, BLOCKCHAIN, prepareDto());
    expect(ordinary.rbf).toBe(true);
    expect(new Set(sequences(ordinary))).toEqual(new Set([RBF_SEQUENCE]));
  });

  it('spends at most the inputs whose transaction fits the request of the hand-over', async () => {
    const { service, store } = sendSetup();
    for (let index = 0; index <= MAX_HANDOVER_INPUTS; index++) {
      store.fund(2_000, 'b', RECEIVE, true, index);
    }
    store.synced(CHANGE);
    const all = prepareDto({ amount: 'max' });
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, BLOCKCHAIN, all, handover()))).toEqual({
      status: 422,
      code: 'TooManyInputs',
    });
    const over = await service.prepare(ACCOUNT, BLOCKCHAIN, all);
    expect(over.inputs).toHaveLength(MAX_HANDOVER_INPUTS + 1);
    // Half of the 16 KiB the provider takes for the request line and all headers, also with one input more.
    expect(signedHex(over).length).toBeLessThan(8_192);
  });

  it('refuses a second payment of the same link or payment', async () => {
    const { store, prepare } = setup();
    store.openCryptoPayStands = true;
    expect(await walletCodeAsync(() => prepare())).toEqual({ status: 409, code: 'OpenCryptoPayUnresolved' });
    expect(store.openCryptoPayReads).toEqual([[ACCOUNT, KEY]]);
    expect(store.prepared.size).toBe(0);
  });

  it('leaves an ordinary payment as it was', async () => {
    const { service, store } = setup();
    store.openCryptoPayStands = true;
    const prepared = await service.prepare(ACCOUNT, BLOCKCHAIN, prepareDto());
    expect(store.prepared.get(prepared.prepareId)).toMatchObject({ openCryptoPayId: null, handoverUntil: null });
    expect(store.openCryptoPayReads).toEqual([]);
  });
});

describe('submitting a Bitcoin payment of OpenCryptoPay', () => {
  it('queues it for the hand-over and answers a repeat and the outcome from the stored row', async () => {
    const { service, store, prepare } = setup();
    const prepared = await prepare();
    const dto = { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) };
    expect(await service.submit(ACCOUNT, BLOCKCHAIN, dto, undefined, PAY)).toMatchObject({
      httpStatus: 202,
      body: { status: 'queued', txid: prepared.txid, alreadySubmitted: false },
    });
    expect(store.rowOf(prepared.prepareId)).toMatchObject({ openCryptoPayId: PAYMENT, handover: true });
    for (const repeat of [dto, { prepareId: prepared.prepareId }]) {
      expect(await service.submit(ACCOUNT, BLOCKCHAIN, repeat, undefined, PAY)).toMatchObject({
        body: { status: 'queued', alreadySubmitted: true },
      });
    }
    expect(store.outbox.size).toBe(1);
  });

  it('finds it only on the routes of its payment, and an ordinary payment only on the ordinary ones', async () => {
    const { service, store, prepare } = setup();
    const prepared = await prepare();
    const dto = { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) };
    for (const [account, payment] of [
      [ACCOUNT, undefined],
      [ACCOUNT, TAKE_BACK],
      [ACCOUNT, { ...PAY, openCryptoPayId: OTHER_PAYMENT }],
      [OTHER_ACCOUNT, PAY],
    ] as const) {
      expect(await walletCodeAsync(() => service.submit(account, BLOCKCHAIN, dto, undefined, payment))).toEqual({
        status: 404,
        code: 'PrepareNotFound',
      });
    }
    const ordinary = await service.prepare(ACCOUNT, BLOCKCHAIN, prepareDto());
    const other = { prepareId: ordinary.prepareId, transactionHex: signedHex(ordinary) };
    expect(await walletCodeAsync(() => service.submit(ACCOUNT, BLOCKCHAIN, other, undefined, PAY))).toEqual({
      status: 404,
      code: 'PrepareNotFound',
    });
    expect(store.outbox.size).toBe(0);
  });

  it('refuses it when the same payment was paid another way since it was prepared', async () => {
    const { service, store, prepare } = setup();
    const prepared = await prepare();
    const dto = { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) };
    store.openCryptoPayStands = true;
    expect(await walletCodeAsync(() => service.submit(ACCOUNT, BLOCKCHAIN, dto, undefined, PAY))).toEqual({
      status: 409,
      code: 'OpenCryptoPayUnresolved',
    });
    expect(store.outbox.size).toBe(0);
  });

  it('is checked before it is signed, with the refusals of its submit', async () => {
    const { service, store, prepare } = setup();
    const prepared = await prepare();
    const check = () => walletCodeAsync(() => service.check(ACCOUNT, BLOCKCHAIN, prepared.prepareId));
    expect(await service.check(ACCOUNT, BLOCKCHAIN, prepared.prepareId)).toMatchObject({ txid: prepared.txid });
    store.openCryptoPayStands = true;
    expect(await check()).toEqual({ status: 409, code: 'OpenCryptoPayUnresolved' });
    store.openCryptoPayStands = false;
    store.now = () => Date.now() + 120_001;
    expect(await check()).toEqual({ status: 410, code: 'PrepareExpired' });
    // An ordinary payment does not end with time, nor does it ask for another payment of the link.
    const plain = setup();
    const ordinary = await plain.service.prepare(ACCOUNT, BLOCKCHAIN, prepareDto());
    plain.store.now = () => Date.now() + 365 * 24 * HOUR;
    plain.store.openCryptoPayStands = true;
    expect(await plain.service.check(ACCOUNT, BLOCKCHAIN, ordinary.prepareId)).toMatchObject({ live: true });
  });

  it('refuses it once it expired', async () => {
    const { service, store, prepare } = setup();
    const prepared = await prepare();
    const dto = { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) };
    store.now = () => Date.now() + 120_001;
    expect(await walletCodeAsync(() => service.submit(ACCOUNT, BLOCKCHAIN, dto, undefined, PAY))).toEqual({
      status: 410,
      code: 'PrepareExpired',
    });
  });

  it('is refused after its quote only under the locks of submit, which see an attempt that queued it meanwhile', async () => {
    const { service, store, prepare } = setup();
    const prepared = await prepare();
    const { prepareId, txid } = prepared;
    const dto = { prepareId, transactionHex: signedHex(prepared) };
    const refuse = (id: unknown = prepareId) => service.refuseQuoteEnded(ACCOUNT, BLOCKCHAIN, id, PAY);
    const expired = { status: 410, code: 'OpenCryptoPayExpired' };
    store.locks.length = 0;
    store.lockWaits.length = 0;
    for (const id of [prepareId, 'no-uuid', OTHER_PAYMENT]) {
      expect(await walletCodeAsync(() => refuse(id))).toEqual(expired);
    }
    expect(store.locks).toEqual([1, 2, 3].map(() => [BLOCKCHAIN, ACCOUNT]));
    // The wait handed to the locks, not the time that passes: it only reads, so it waits as briefly as the check.
    expect(store.lockWaits).toEqual([1, 2, 3].map(() => CHECK_LOCK_TIMEOUT_MS));
    jest.spyOn(store, 'underSpendLock').mockRejectedValueOnce(walletError(503, 'SpendLockBusy'));
    expect(await walletCodeAsync(() => refuse())).toEqual({ status: 503, code: 'SpendLockBusy' });
    // Another payment of the link stands meanwhile: nobody is asked to pay it again.
    store.openCryptoPayStands = true;
    expect(await walletCodeAsync(() => refuse())).toEqual({ status: 409, code: 'OpenCryptoPayUnresolved' });
    store.openCryptoPayStands = false;
    // Its transaction is out, sent elsewhere.
    store.seen.add(txid);
    await expect(refuse()).resolves.toBeUndefined();
    store.seen.clear();
    // The earlier attempt holds the locks and commits before this one gets them.
    const lock = store.underSpendLock.bind(store);
    jest.spyOn(store, 'underSpendLock').mockImplementationOnce(async (blockchain, account, work, waitMs) => {
      await service.submit(ACCOUNT, BLOCKCHAIN, dto, undefined, PAY);
      return lock(blockchain, account, work, waitMs);
    });
    await expect(refuse()).resolves.toBeUndefined();
    store.now = () => Date.now() + 120_001;
    expect(await service.submit(ACCOUNT, BLOCKCHAIN, dto, undefined, PAY)).toMatchObject({
      body: { txid, status: 'queued', alreadySubmitted: true },
    });
    expect(store.outbox.size).toBe(1);
  });

  it('ends with a refusal that asks for a new payment, and answers the same before and after its quote', async () => {
    const { service, store, prepare } = setup();
    const prepared = await prepare();
    const dto = { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) };
    const submit = () => service.submit(ACCOUNT, BLOCKCHAIN, dto, undefined, PAY);
    const answer = (run: () => Promise<unknown>) => run().catch((error: HttpException) => error.getResponse());
    const refused = { statusCode: 410, code: 'PrepareExpired', reason: 'feeTooLow' };
    const relay = store.relay;
    store.relay = { rate: 50, ageMs: 0 };
    expect(await answer(submit)).toMatchObject(refused);
    store.relay = relay;
    expect(await answer(submit)).toMatchObject(refused);
    expect(await answer(() => service.refuseQuoteEnded(ACCOUNT, BLOCKCHAIN, dto.prepareId, PAY))).toMatchObject(
      refused,
    );
    expect(store.outbox.size).toBe(0);
  });

  it('needs the confirmation of every Bitcoin payment while that feature is on', async () => {
    const { service, store, prepare } = setup(featuresWith({}));
    const prepared = await prepare();
    const dto = { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) };
    expect(await walletCodeAsync(() => service.submit(ACCOUNT, BLOCKCHAIN, dto, undefined, PAY))).toEqual({
      status: 403,
      code: 'TransactionConfirmationRequired',
    });
    expect(store.outbox.size).toBe(0);
  });
});

describe('a Bitcoin payment of OpenCryptoPay whose answer never came', () => {
  it('is neither cancelled nor sped up', async () => {
    const { row } = await setup().lost(0);
    expect(row.status).toBe('queued');
    for (const status of ['queued', 'broadcast'] as const) {
      const view = outgoingView({ ...row, status, handover: true }, true, true);
      expect(view.cancellable).toBe(false);
      expect(view.speedUp).toMatchObject({ possible: false });
    }
  });

  it('holds back every other payment for an hour, and only its own coins after that', async () => {
    const recent = setup();
    await recent.lost(HOUR - 60_000);
    recent.store.fund(90_000, 'c');
    expect(await walletCodeAsync(() => recent.service.prepare(ACCOUNT, BLOCKCHAIN, prepareDto()))).toEqual({
      status: 409,
      code: 'PaymentUnresolved',
    });

    const old = setup();
    const { row } = await old.lost(HOUR + 60_000);
    expect(await walletCodeAsync(() => old.service.prepare(ACCOUNT, BLOCKCHAIN, prepareDto()))).toMatchObject({
      code: 'InsufficientFunds',
    });
    const other = old.store.fund(90_000, 'c');
    const prepared = await old.service.prepare(ACCOUNT, BLOCKCHAIN, prepareDto());
    expect(prepared.inputs.map(({ txid }) => txid)).toEqual([other.txid]);
    expect(prepared.inputs.map(({ txid }) => txid)).not.toContain(row.inputs[0].txid);
  });

  it('is named by the refusal of every other payment and by the account, an ordinary payment by neither', async () => {
    const { service, store, lost } = setup();
    const { prepared } = await lost(0);
    store.fund(90_000, 'c');
    const refusal = async () => {
      try {
        await service.prepare(ACCOUNT, BLOCKCHAIN, prepareDto());
      } catch (error) {
        return (error as HttpException).getResponse();
      }
      throw new Error('not refused');
    };
    expect(await refusal()).toMatchObject({
      code: 'PaymentUnresolved',
      prepareId: prepared.prepareId,
      openCryptoPayId: PAYMENT,
    });
    expect(await service.unresolved(ACCOUNT, BLOCKCHAIN)).toMatchObject({ openCryptoPayId: PAYMENT });

    const plain = setup();
    const ordinary = await plain.service.prepare(ACCOUNT, BLOCKCHAIN, prepareDto());
    await plain.service.submit(ACCOUNT, BLOCKCHAIN, {
      prepareId: ordinary.prepareId,
      transactionHex: signedHex(ordinary),
    });
    expect(await plain.service.unresolved(ACCOUNT, BLOCKCHAIN)).not.toHaveProperty('openCryptoPayId');
  });

  it('can be taken back only an hour after the last hand-over, and only when it was handed over', async () => {
    const { service, store, lost } = setup();
    const take = (payment = PAYMENT, account = ACCOUNT) =>
      walletCodeAsync(() =>
        service.prepareRecovery(account, BLOCKCHAIN, payment, { changeAddress: CHANGE, feeRateSatPerVb: 2 }),
      );
    const refused = { status: 409, code: 'OpenCryptoPayNotRecoverable' };
    expect(await take()).toEqual(refused);
    const { row } = await lost(HOUR - 60_000);
    expect(await take()).toEqual(refused);
    row.handoverSentAt = null;
    expect(await take()).toEqual(refused);
    row.handoverSentAt = new Date(Date.now() - 2 * HOUR);
    expect(await take(OTHER_PAYMENT)).toEqual(refused);
    expect(await take(PAYMENT, OTHER_ACCOUNT)).toEqual(refused);
    // The provider accepted it: the merchant counts on it for as long as a node keeps it in its mempool.
    row.status = 'broadcast';
    expect(await take()).toEqual(refused);
    row.handoverSentAt = new Date(Date.now() - 14 * 24 * HOUR + 60_000);
    expect(await take()).toEqual(refused);
    row.status = 'confirmed';
    expect(await take()).toEqual(refused);
    expect([...store.prepared.values()].filter(({ replacesTxid }) => replacesTxid)).toEqual([]);
  });

  it('can be taken back 14 days after the provider accepted it, when the chain sync does not see it', async () => {
    const { service, lost } = setup();
    const { row } = await lost(14 * 24 * HOUR + 60_000);
    row.status = 'broadcast';
    const recovery = { changeAddress: CHANGE, feeRateSatPerVb: 2 };
    expect(await service.prepareRecovery(ACCOUNT, BLOCKCHAIN, PAYMENT, recovery)).toMatchObject({
      originalTransaction: row.rawHex,
    });
  });

  it('is taken back by a transaction of the same coins to the wallet, which this service broadcasts', async () => {
    const { service, store, lost } = setup(
      featuresWith({ transactionPasskeyConfirmation: false, bitcoinCancel: false, bitcoinSpeedUp: false }),
    );
    const { prepared, row } = await lost(HOUR + 60_000);
    const back = await service.prepareRecovery(ACCOUNT, BLOCKCHAIN, PAYMENT, {
      changeAddress: CHANGE,
      feeRateSatPerVb: 2,
    });
    expect(back.inputs).toEqual(prepared.inputs);
    expect(back.outputs).toEqual([{ address: CHANGE, value: back.amount, kind: 'destination' }]);
    // What the device proves it from: the signed payment, whose inputs the recovery spends, and its fee.
    expect(back).toMatchObject({ originalTransaction: signedHex(prepared), originalFee: prepared.fee });
    const original = btc.Transaction.fromRaw(new Uint8Array(Buffer.from(back.originalTransaction, 'hex')));
    expect(original.id).toBe(row.txid);
    expect(back.inputs.map(({ txid, vout }) => `${txid}:${vout}`)).toEqual(
      Array.from({ length: original.inputsLength }, (_, index) => {
        const input = original.getInput(index);
        return `${Buffer.from(input.txid as Uint8Array).toString('hex')}:${input.index}`;
      }),
    );
    expect(back.amount + back.fee).toBe(prepared.totalInput);
    // High enough to replace the payment should the provider have broadcast it after all.
    expect(back.fee).toBeGreaterThan(prepared.fee);
    // It has no time limit, and the check before signing knows its own rule although `bitcoinCancel` is off.
    expect(back.expiresAt).toBe(PREPARE_EXPIRES_AT);
    expect(await service.check(ACCOUNT, BLOCKCHAIN, back.prepareId)).toMatchObject({ replacesTxid: row.txid });

    const dto = { prepareId: back.prepareId, transactionHex: signedHex(back) };
    expect(await walletCodeAsync(() => service.submit(ACCOUNT, BLOCKCHAIN, dto))).toEqual({
      status: 404,
      code: 'PrepareNotFound',
    });
    expect(await walletCodeAsync(() => service.submit(ACCOUNT, BLOCKCHAIN, dto, undefined, PAY))).toEqual({
      status: 404,
      code: 'PrepareNotFound',
    });
    expect(await service.submit(ACCOUNT, BLOCKCHAIN, dto, undefined, TAKE_BACK)).toMatchObject({
      body: { status: 'queued', txid: back.txid },
    });
    expect(store.rowOf(back.prepareId)).toMatchObject({ handover: false, replacesTxid: row.txid });
    // One at a time.
    expect(
      await walletCodeAsync(() =>
        service.prepareRecovery(ACCOUNT, BLOCKCHAIN, PAYMENT, { changeAddress: CHANGE, feeRateSatPerVb: 2 }),
      ),
    ).toEqual({ status: 409, code: 'OpenCryptoPayNotRecoverable' });
  });

  it('is taken back again at a higher fee while the node refuses the first recovery only for its fee', async () => {
    const { service, store, lost } = setup();
    const { row } = await lost(HOUR + 60_000);
    const take = (feeRateSatPerVb: number) =>
      service.prepareRecovery(ACCOUNT, BLOCKCHAIN, PAYMENT, { changeAddress: CHANGE, feeRateSatPerVb });
    const send = (back: Awaited<ReturnType<typeof take>>) => {
      const dto = { prepareId: back.prepareId, transactionHex: signedHex(back) };
      return service.submit(ACCOUNT, BLOCKCHAIN, dto, undefined, TAKE_BACK);
    };
    const first = await take(5);
    expect(first.fee).toBe(550);
    await send(first);
    const firstRow = store.rowOf(first.prepareId)!;
    firstRow.status = 'broadcast';
    const refused = { status: 409, code: 'OpenCryptoPayNotRecoverable' };
    expect(await walletCodeAsync(() => take(10))).toEqual(refused);

    const stuckFor = 'mempool min fee not met, 550 < 1100';
    firstRow.lastError = stuckFor;
    // The device takes no fee above the rate it asked for, so a rate that does not outbid the first one is refused with
    // the lowest one that does: 550 sat plus 0.1 sat/vB for 110 vB.
    const tooLow = await take(5).catch((error: HttpException) => error.getResponse());
    expect(tooLow).toMatchObject({ code: 'FeeRateOutOfRange', min: 5.1 });
    expect((await take(5.1)).fee).toBe(561);
    const next = await take(10);
    expect(next).toMatchObject({
      fee: 1_100,
      inputs: first.inputs,
      originalTransaction: row.rawHex,
      originalFee: Number(row.fee),
    });

    // Not while the first one may still be taken: at its check and at its submit.
    for (const [change, back] of [
      [() => (firstRow.lastError = null), () => (firstRow.lastError = stuckFor)],
      [() => store.seen.add(first.txid), () => store.seen.delete(first.txid)],
      [() => (firstRow.status = 'confirmed'), () => (firstRow.status = 'broadcast')],
    ]) {
      change();
      for (const attempt of [() => service.check(ACCOUNT, BLOCKCHAIN, next.prepareId), () => send(next)]) {
        expect(await walletCodeAsync(attempt)).toEqual(refused);
      }
      back();
    }
    // Nor one that pays no more than the first one.
    firstRow.fee = String(next.fee);
    const noMore = await service.check(ACCOUNT, BLOCKCHAIN, next.prepareId).catch((error) => error.getResponse());
    expect(noMore).toMatchObject({ code: 'PrepareExpired', reason: 'feeTooLow' });
    firstRow.fee = String(first.fee);
    // That answer ended it: it stays refused, and another one is prepared and sent.
    expect(await send(next).catch((error) => error.getResponse())).toMatchObject({
      code: 'PrepareExpired',
      reason: 'feeTooLow',
    });
    const last = await take(10);
    expect(await send(last)).toMatchObject({ body: { status: 'queued', txid: last.txid } });
    expect(store.rowOf(last.prepareId)).toMatchObject({ handover: false, replacesTxid: row.txid });
    // One at a time again.
    expect(await walletCodeAsync(() => take(20))).toEqual(refused);
  });

  it('is not prepared to be taken back again by a transaction that is out already', async () => {
    const { service, store, lost } = setup();
    await lost(HOUR + 60_000);
    const take = () =>
      service.prepareRecovery(ACCOUNT, BLOCKCHAIN, PAYMENT, { changeAddress: CHANGE, feeRateSatPerVb: 2 });
    const back = await take();
    store.seen.add(back.txid);
    const stored = store.prepared.size;
    expect(await walletCodeAsync(take)).toEqual({ status: 409, code: 'PaymentUnresolved' });
    expect(store.prepared.size).toBe(stored);
  });

  it('is not taken back any more when it was found or handed over again since', async () => {
    for (const change of [{ status: 'confirmed' as const }, { handoverSentAt: new Date() }]) {
      const { service, store, lost } = setup();
      const { row } = await lost(HOUR + 60_000);
      const back = await service.prepareRecovery(ACCOUNT, BLOCKCHAIN, PAYMENT, {
        changeAddress: CHANGE,
        feeRateSatPerVb: 2,
      });
      Object.assign(row, change);
      expect((await walletCodeAsync(() => service.check(ACCOUNT, BLOCKCHAIN, back.prepareId))).status).toBe(409);
      const dto = { prepareId: back.prepareId, transactionHex: signedHex(back) };
      expect((await walletCodeAsync(() => service.submit(ACCOUNT, BLOCKCHAIN, dto, undefined, TAKE_BACK))).status).toBe(
        409,
      );
      expect(store.outbox.size).toBe(1);
    }
  });

  it('is not taken back by a transaction that was prepared for another one of its transactions', async () => {
    const { service, store, lost } = setup();
    await lost(HOUR + 60_000);
    const back = await service.prepareRecovery(ACCOUNT, BLOCKCHAIN, PAYMENT, {
      changeAddress: CHANGE,
      feeRateSatPerVb: 2,
    });
    const stored = store.prepared.get(back.prepareId);
    Object.assign(stored as object, { replacesTxid: 'ff'.repeat(32) });
    expect(await walletCodeAsync(() => service.check(ACCOUNT, BLOCKCHAIN, back.prepareId))).toEqual({
      status: 409,
      code: 'OpenCryptoPayNotRecoverable',
    });
  });

  it('is not taken back at the cap by a refusal: the oldest prepared payment ends', async () => {
    const { service, store, lost } = setup();
    await lost(HOUR + 60_000);
    const [oldest] = store.fillLive(ACCOUNT);
    await service.prepareRecovery(ACCOUNT, BLOCKCHAIN, PAYMENT, { changeAddress: CHANGE, feeRateSatPerVb: 2 });
    expect(oldest.endReason).toBe('superseded');
  });
});
