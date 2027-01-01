import * as btc from '@scure/btc-signer';
import {
  CancelFacts,
  INCREMENTAL_RELAY_SAT_PER_VB,
  cancelRefusal,
  cancellationState,
  replacementFee,
  vsizeOf,
} from '../../src/bitcoin/bitcoin-cancel';
import { MAX_LIVE_PREPARES } from '../../src/bitcoin/bitcoin-limits';
import { outgoingView } from '../../src/bitcoin/bitcoin-send.service';
import { OutgoingRow } from '../../src/bitcoin/bitcoin-send.store';
import { RBF_SEQUENCE } from '../../src/bitcoin/psbt-builder';
import { parseRawTransaction } from '../../src/bitcoin/raw-transaction';
import { WALLET_ERROR_CATALOG } from '../../src/common/wallet-error-catalog';
import { walletCode, walletCodeAsync } from '../bitcoin-fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import {
  ACCOUNT,
  CHANGE,
  DESTINATION,
  OTHER_ACCOUNT,
  RECEIVE,
  prepareDto,
  sendSetup,
  signedHex,
} from './send.fixtures';

const REGTEST = 'BitcoinRegtest';
const TXID = 'a'.repeat(64);
// Every feature on but the passkey confirmation of a payment, which test/send/transaction-confirmation.spec.ts tests
// (with the cancelling replacement as well).
const NO_CONFIRMATION = { transactionPasskeyConfirmation: false };

const facts = (change: Partial<CancelFacts> = {}): CancelFacts => ({
  status: 'broadcast',
  replacesTxid: null,
  cancelStatus: null,
  hasDescendant: false,
  ...change,
});

describe('the fee of a replacement', () => {
  it('computes the vsize of a serialized transaction from its weight', () => {
    expect(vsizeOf(222, 113)).toBe(141);
    expect(vsizeOf(100, 100)).toBe(100);
  });

  const base = { inputCount: 1, totalInput: 100_000, originalFee: 282, originalVsize: 141 };

  it('adds the incremental relay fee of Bitcoin Core since 29.1, 0.1 sat/vB', () => {
    expect(INCREMENTAL_RELAY_SAT_PER_VB).toBe(0.1);
  });

  it('pays the payment’s fee plus the incremental relay fee for its own size when the market is cheaper', () => {
    // One P2WPKH input and one P2WPKH output: at most 110 vB; 0.1 sat/vB for 110 vB is 11 sat.
    expect(replacementFee({ ...base, marketRate: 1 })).toEqual({
      fee: 282 + 11,
      vsize: 110,
      feeRate: 2.7,
      refund: 100_000 - 293,
    });
  });

  it('cancels a payment of 0.1 sat/vB at its fee plus 0.1 sat/vB for its own size', () => {
    // A payment of 141 vB at 0.1 sat/vB paid 15 sat. Rule 3 (absolute fee): at least 15; rule 4 (own size at the
    // incremental relay fee): at least 15 + ceil(0.1 × 110) = 26; a higher rate than 15 / 141: more than 11.7 sat.
    expect(replacementFee({ ...base, originalFee: 15, originalVsize: 141, marketRate: 0.1 })).toEqual({
      fee: 26,
      vsize: 110,
      feeRate: 0.3,
      refund: 100_000 - 26,
    });
    // A market of 0.2 sat/vB asks for 22 sat, less than rule 4.
    expect(replacementFee({ ...base, originalFee: 15, originalVsize: 141, marketRate: 0.2 }).fee).toBe(26);
    // A market of 0.5 sat/vB asks for 55 sat, more.
    expect(replacementFee({ ...base, originalFee: 15, originalVsize: 141, marketRate: 0.5 }).fee).toBe(55);
  });

  it('pays the market rate when it is higher', () => {
    expect(replacementFee({ ...base, marketRate: 20 })).toMatchObject({ fee: 2_200, feeRate: 20, refund: 97_800 });
    expect(replacementFee({ ...base, marketRate: 3.3 })).toMatchObject({ fee: 363, feeRate: 3.3, refund: 99_637 });
  });

  it('pays a higher fee rate than a payment that was larger than its replacement could be', () => {
    // A payment of 50 vB that paid 1,000 sat (20 sat/vB): its fee plus 11 sat would pay only 9.2 sat/vB for 110 vB.
    expect(replacementFee({ ...base, originalFee: 1_000, originalVsize: 50, marketRate: 1 })).toMatchObject({
      fee: 2_201,
      feeRate: 20.1,
    });
  });

  it('refuses a refund below the dust limit of a P2WPKH output', () => {
    expect(walletCode(() => replacementFee({ ...base, totalInput: 293 + 293, marketRate: 1 }))).toEqual({
      status: 422,
      code: 'CancelNotAffordable',
    });
    expect(replacementFee({ ...base, totalInput: 293 + 294, marketRate: 1 }).refund).toBe(294);
  });
});

describe('the state of a cancellation', () => {
  it.each<[Partial<CancelFacts>, string | null]>([
    [{}, null],
    [{ cancelStatus: 'queued' }, 'pending'],
    [{ cancelStatus: 'broadcast' }, 'pending'],
    [{ cancelStatus: 'confirmed' }, 'cancelled'],
    [{ status: 'replaced', cancelStatus: 'confirmed' }, 'cancelled'],
    [{ status: 'confirmed', cancelStatus: 'rejected' }, 'confirmedFirst'],
    [{ status: 'confirmed', cancelStatus: 'broadcast' }, 'confirmedFirst'],
    [{ cancelStatus: 'rejected' }, 'failed'],
    [{ cancelStatus: 'failed' }, 'failed'],
    // Feature bitcoinSpeedUp: a speed-up of the payment in a block reached its destination before the cancellation,
    // and a payment replaced while its cancellation is not in a block was replaced by the cancellation.
    [{ currentStatus: 'confirmed', cancelStatus: 'rejected' }, 'confirmedFirst'],
    [{ status: 'replaced', currentStatus: 'confirmed', cancelStatus: 'broadcast' }, 'confirmedFirst'],
    [{ status: 'replaced', cancelStatus: 'broadcast' }, 'cancelled'],
    // A stuck one is still out; one a newer speed-up outbid is no longer what the payment waits for.
    [{ cancelStatus: 'broadcast', cancelStuck: true }, 'pending'],
    [{ cancelStatus: 'broadcast', cancelOutdated: true }, 'failed'],
  ])('%j is %s', (change, state) => {
    expect(cancellationState(facts(change))).toBe(state);
  });

  const codeOf = (change: Partial<CancelFacts>) => {
    const refusal = cancelRefusal(facts(change));
    return refusal === null ? null : (refusal.getResponse() as { code: string }).code;
  };

  it.each<[Partial<CancelFacts>, string | null]>([
    [{}, null],
    [{ cancelStatus: 'rejected' }, null],
    [{ cancelStatus: 'failed' }, null],
    [{ replacesTxid: TXID }, 'PaymentNotCancellable'],
    [{ status: 'confirmed' }, 'PaymentConfirmed'],
    [{ status: 'queued' }, 'PaymentNotBroadcast'],
    [{ status: 'rejected' }, 'PaymentNotCancellable'],
    [{ status: 'failed' }, 'PaymentNotCancellable'],
    [{ status: 'replaced', cancelStatus: 'confirmed' }, 'PaymentNotCancellable'],
    [{ cancelStatus: 'queued' }, 'CancelPending'],
    [{ cancelStatus: 'broadcast' }, 'CancelPending'],
    [{ cancelStatus: 'confirmed' }, 'CancelPending'],
    // A stuck one can be outbid, and one a speed-up outbid is history; never one that is only queued, and one at a time.
    [{ cancelStatus: 'broadcast', cancelStuck: true }, null],
    [{ cancelStatus: 'broadcast', cancelOutdated: true }, null],
    [{ cancelStatus: 'queued', cancelStuck: true }, 'CancelPending'],
    [{ cancelStatus: 'broadcast', cancelStuck: true, cancelPrepared: true }, 'CancelPending'],
    [{ hasDescendant: true }, 'PaymentHasDescendants'],
    // Feature bitcoinSpeedUp: the live speed-up decides whether the payment is out or in a block.
    [{ currentStatus: 'confirmed' }, 'PaymentConfirmed'],
    [{ currentStatus: 'queued' }, 'PaymentNotBroadcast'],
    [{ currentStatus: 'broadcast' }, null],
  ])('%j is refused with %s', (change, code) => {
    expect(codeOf(change)).toBe(code);
  });

  it('has a user message for every code of the route', () => {
    for (const code of [
      'PaymentNotFound',
      'PaymentConfirmed',
      'PaymentNotBroadcast',
      'PaymentNotCancellable',
      'CancelPending',
      'PaymentHasDescendants',
      'CancelNotAffordable',
      'PaymentCancelled',
    ]) {
      expect(WALLET_ERROR_CATALOG[code]?.userMessage).toEqual(expect.any(String));
    }
    expect(WALLET_ERROR_CATALOG.PaymentNotBroadcast.retryable).toBe(true);
  });
});

describe('the cancellation in the account view', () => {
  const row = (change: Partial<OutgoingRow>): OutgoingRow => ({
    txid: TXID,
    prepareId: null,
    status: 'broadcast',
    attempts: 1,
    lastError: null,
    amount: '40000',
    fee: '282',
    destination: DESTINATION,
    createdAt: new Date('2026-12-01T10:00:00Z'),
    broadcastAt: null,
    confirmedAt: null,
    blockHeight: null,
    ...change,
  });

  it('is cancellable only while the feature is on', () => {
    expect(outgoingView(row({}), true)).toMatchObject({ cancellable: true, cancellation: null, replacesTxid: null });
    expect(outgoingView(row({}), false).cancellable).toBe(false);
    expect(outgoingView(row({ hasDescendant: true }), true).cancellable).toBe(false);
  });

  it('shows the newest replacement, with the node’s reason only when it failed', () => {
    const cancel = { cancelTxid: 'b'.repeat(64), cancelFee: '392', cancelAmount: '99608', cancelError: 'too late' };
    expect(outgoingView(row({ ...cancel, cancelStatus: 'broadcast' }), true)).toMatchObject({
      cancellable: false,
      cancellation: { txid: 'b'.repeat(64), state: 'pending', fee: 392, refund: 99_608, reason: null },
    });
    expect(outgoingView(row({ ...cancel, cancelStatus: 'rejected' }), true)).toMatchObject({
      cancellable: true,
      cancellation: { state: 'failed', reason: 'too late' },
    });
    expect(outgoingView(row({ ...cancel, cancelStatus: 'failed', cancelError: null }), true).cancellation?.reason).toBe(
      null,
    );
    expect(outgoingView(row({ ...cancel, status: 'replaced', cancelStatus: 'confirmed' }), true)).toMatchObject({
      status: 'replaced',
      cancellable: false,
      cancellation: { state: 'cancelled', reason: null },
    });
    expect(outgoingView(row({ replacesTxid: 'c'.repeat(64) }), true)).toMatchObject({
      replacesTxid: 'c'.repeat(64),
      cancellable: false,
    });
  });
});

describe('prepareCancel', () => {
  /** A broadcast payment of 40,000 sat with change, and a service with `bitcoinCancel` on. */
  async function sent(dto = prepareDto()) {
    const context = sendSetup({ features: featuresWith(NO_CONFIRMATION) });
    context.store.fund(100_000, 'a');
    context.store.synced(CHANGE);
    const payment = await context.service.prepare(ACCOUNT, REGTEST, dto);
    await context.service.submit(ACCOUNT, REGTEST, {
      prepareId: payment.prepareId,
      transactionHex: signedHex(payment),
    });
    return { ...context, payment };
  }

  it('builds a replacement of every input with one output to the payment’s change address', async () => {
    const { service, store, payment } = await sent();
    const signed = parseRawTransaction(Buffer.from(signedHex(payment), 'hex'));
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    expect(cancel).toMatchObject({
      blockchain: REGTEST,
      replacesTxid: payment.txid,
      refundAddress: CHANGE,
      // The market (fast 3 sat/vB) asks for 330 sat, more than the payment's 282 sat plus 0.1 sat/vB for 110 vB.
      fee: 330,
      feeRate: 3,
      vsize: 110,
      refund: 99_670,
      originalFee: 282,
      originalAmount: 40_000,
      // The signed payment as it was submitted (SEC-276): the device proves the payment's fee from it.
      originalTransaction: signedHex(payment),
      totalInput: 100_000,
      inputs: payment.inputs,
      outputs: [{ address: CHANGE, value: 99_670, kind: 'destination' }],
    });
    expect(parseRawTransaction(Buffer.from(cancel.originalTransaction, 'hex')).txid).toBe(payment.txid);
    expect(signed.inputs).toHaveLength(1);
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(cancel.psbt, 'base64')));
    expect(psbt.inputsLength).toBe(1);
    expect(psbt.outputsLength).toBe(1);
    expect(psbt.getInput(0).sequence).toBe(RBF_SEQUENCE);
    expect(psbt.getInput(0).nonWitnessUtxo).toBeDefined();
    expect(store.prepared.get(cancel.prepareId)).toMatchObject({ replacesTxid: payment.txid, fee: '330' });
    expect(store.locks).toContainEqual([REGTEST, ACCOUNT]);

    // Submitted like any payment; the outbox row names the payment it replaces.
    await service.submit(ACCOUNT, REGTEST, { prepareId: cancel.prepareId, transactionHex: signedHex(cancel) });
    const views = await service.outgoing(ACCOUNT, REGTEST, null);
    expect(views.find((view) => view.txid === payment.txid)).toMatchObject({
      cancellable: false,
      cancellation: { txid: cancel.txid, state: 'pending', fee: 330, refund: 99_670 },
    });
    expect(views.find((view) => view.txid === cancel.txid)).toMatchObject({
      replacesTxid: payment.txid,
      destination: CHANGE,
      amount: 99_670,
    });
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid))).toEqual({
      status: 409,
      code: 'CancelPending',
    });
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, cancel.txid))).toEqual({
      status: 409,
      code: 'PaymentNotCancellable',
    });

    // Once the replacement is in a block, a repeat submit of the payment tells that it was cancelled.
    store.rowOf(cancel.prepareId)!.status = 'confirmed';
    store.rowOf(payment.prepareId)!.status = 'replaced';
    expect(
      await walletCodeAsync(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex: signedHex(payment) }),
      ),
    ).toEqual({ status: 409, code: 'PaymentCancelled' });
  });

  it('pays the refund to the first input’s address when the payment had no change', async () => {
    const { service, payment } = await sent(prepareDto({ amount: 'max' }));
    expect(payment.changeAddress).toBeNull();
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    expect(cancel.refundAddress).toBe(RECEIVE);
    expect(cancel.fee).toBeGreaterThan(payment.fee);
  });

  /**
   * What the device proves from the answer (SEC-276, DFXswiss/packages#348): `originalTransaction` hashes to
   * `replacesTxid`, spends exactly the inputs of the PSBT, and its fee is the PSBT's proven input amounts (each from its
   * previous transaction) minus its outputs.
   */
  function provenOriginalFee(cancel: { psbt: string; originalTransaction: string; replacesTxid: string }): number {
    const original = parseRawTransaction(Buffer.from(cancel.originalTransaction, 'hex'));
    expect(original.txid).toBe(cancel.replacesTxid);
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(cancel.psbt, 'base64')));
    const amounts = new Map<string, bigint>();
    for (let i = 0; i < psbt.inputsLength; i++) {
      const input = psbt.getInput(i);
      // The previous transaction of the input, as the device reads it from the PSBT.
      const previous = input.nonWitnessUtxo as { outputs: { amount: bigint }[] };
      amounts.set(
        `${Buffer.from(input.txid as Uint8Array).toString('hex')}:${input.index}`,
        previous.outputs[input.index as number].amount,
      );
    }
    expect(original.inputs.map((input) => `${input.txid}:${input.vout}`).sort()).toEqual([...amounts.keys()].sort());
    const inputs = [...amounts.values()].reduce((sum, amount) => sum + amount, 0n);
    const outputs = original.outputs.reduce((sum, output) => sum + output.value, 0n);
    return Number(inputs - outputs);
  }

  it('returns the signed payment whose proven fee is the reported originalFee, with and without change', async () => {
    for (const dto of [prepareDto(), prepareDto({ amount: 'max' })]) {
      const { service, payment } = await sent(dto);
      const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
      expect(cancel.originalTransaction).toBe(signedHex(payment));
      expect(provenOriginalFee(cancel)).toBe(cancel.originalFee);
      expect(cancel.originalFee).toBe(payment.fee);
    }
  });

  it('may be tried again after a failed replacement', async () => {
    const { service, store, payment } = await sent();
    const first = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    await service.submit(ACCOUNT, REGTEST, { prepareId: first.prepareId, transactionHex: signedHex(first) });
    store.rowOf(first.prepareId)!.status = 'rejected';
    store.rowOf(first.prepareId)!.lastError = 'insufficient fee';
    const view = (await service.outgoing(ACCOUNT, REGTEST, null)).find((entry) => entry.txid === payment.txid);
    expect(view).toMatchObject({ cancellable: true, cancellation: { state: 'failed', reason: 'insufficient fee' } });
    // The same transaction again: wallet-api keeps one prepared payment per attempt.
    expect((await service.prepareCancel(ACCOUNT, REGTEST, payment.txid)).replacesTxid).toBe(payment.txid);
  });

  /** A cancellation of the payment that is out, which the node refuses only for its fee since. */
  async function stuckCancel() {
    const context = await sent();
    const cancel = await context.service.prepareCancel(ACCOUNT, REGTEST, context.payment.txid);
    await context.service.submit(ACCOUNT, REGTEST, {
      prepareId: cancel.prepareId,
      transactionHex: signedHex(cancel),
    });
    const row = context.store.rowOf(cancel.prepareId)!;
    row.lastError = 'mempool min fee not met, 330 < 1100';
    return { ...context, cancel, row };
  }

  it('lets a cancellation the node refuses only for its fee be outbid by another one', async () => {
    const { service, store, payment, cancel } = await stuckCancel();
    const viewOf = async () =>
      (await service.outgoing(ACCOUNT, REGTEST, null)).find((entry) => entry.txid === payment.txid);
    expect(await viewOf()).toMatchObject({
      cancellable: true,
      cancellation: { txid: cancel.txid, state: 'pending' },
    });
    const next = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    // Priced against the stuck one (330 sat plus 0.1 sat/vB for 110 vB), not against the payment; what the device
    // proves stays the payment.
    expect(next).toMatchObject({
      fee: 341,
      refund: 99_659,
      inputs: payment.inputs,
      replacesTxid: payment.txid,
      originalFee: 282,
      originalTransaction: signedHex(payment),
    });
    await expect(service.check(ACCOUNT, REGTEST, next.prepareId)).resolves.toMatchObject({ txid: next.txid });
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: next.prepareId, transactionHex: signedHex(next) }),
    ).resolves.toMatchObject({ body: { txid: next.txid, status: 'broadcast' } });
    expect(store.rowOf(next.prepareId)).toMatchObject({ replacesTxid: payment.txid, fee: '341' });
    // The newer one decides now: it is on its way.
    expect(await viewOf()).toMatchObject({ cancellable: false, cancellation: { txid: next.txid, state: 'pending' } });
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid))).toEqual({
      status: 409,
      code: 'CancelPending',
    });
  });

  it('keeps a cancellation that may still be taken, or whose refund is spent, from being outbid', async () => {
    const { service, store, payment, cancel, row } = await stuckCancel();
    const next = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    const refund = { txid: cancel.txid, vout: 0, value: cancel.refund, address: CHANGE };
    const child = { ...row, txid: 'd'.repeat(64), prepareId: null, replacesTxid: null, lastError: null };
    const stuckFor = row.lastError;
    for (const [change, back] of [
      // The node took it back.
      [() => (row.lastError = null), () => (row.lastError = stuckFor)],
      // The node named another cause.
      [() => (row.lastError = 'bad-txns-inputs-missingorspent'), () => (row.lastError = stuckFor)],
      // The chain sync has it.
      [() => store.seen.add(cancel.txid), () => store.seen.delete(cancel.txid)],
      // A payment of the account spends the refund.
      [() => store.outbox.set('child', { ...child, inputs: [refund] }), () => store.outbox.delete('child')],
    ]) {
      change();
      for (const attempt of [
        () => service.check(ACCOUNT, REGTEST, next.prepareId),
        () => service.submit(ACCOUNT, REGTEST, { prepareId: next.prepareId, transactionHex: signedHex(next) }),
        () => service.prepareCancel(ACCOUNT, REGTEST, payment.txid),
      ]) {
        expect(await walletCodeAsync(attempt)).toEqual({ status: 409, code: 'CancelPending' });
      }
      back();
    }
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: next.prepareId, transactionHex: signedHex(next) }),
    ).resolves.toMatchObject({ body: { txid: next.txid } });
  });

  it('refuses a cancellation that pays no more than the stuck one', async () => {
    const { service, payment, row } = await stuckCancel();
    const next = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    row.fee = String(next.fee);
    const refusal = await service.check(ACCOUNT, REGTEST, next.prepareId).catch((error) => error.getResponse());
    expect(refusal).toMatchObject({ code: 'PrepareExpired', reason: 'feeTooLow' });
  });

  it('prepares one replacement at a time: a new one ends an older one that was not submitted', async () => {
    const { service, payment } = await sent();
    const first = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    // A retry after a lost answer, a reload, or another device: the payment stays cancellable, the older one ends.
    expect((await service.outgoing(ACCOUNT, REGTEST, null))[0]).toMatchObject({ cancellable: true });
    const second = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    expect(second.prepareId).not.toBe(first.prepareId);
    expect(
      await walletCodeAsync(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: first.prepareId, transactionHex: signedHex(first) }),
      ),
    ).toEqual({ status: 410, code: 'PrepareExpired' });
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: second.prepareId, transactionHex: signedHex(second) }),
    ).resolves.toMatchObject({ body: { txid: second.txid } });
  });

  it('does not prepare the cancellation again whose transaction is out already', async () => {
    const { service, store, payment } = await sent();
    const first = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    // Signed and sent outside of this service: no payment of the account to name, and nothing is stored or ended.
    store.seen.add(first.txid);
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid))).toEqual({
      status: 409,
      code: 'PaymentUnresolved',
    });
    expect(store.prepared.size).toBe(2);
    expect(store.prepared.get(first.prepareId)?.endReason).toBeNull();
  });

  it('refuses to queue a replacement while another prepared replacement of the payment is live', async () => {
    const { service, store, payment } = await sent();
    const first = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    // A second live one can only come from outside this route's rule (for example a row from before it): submit
    // refuses either of them while the other one is live.
    const second = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    store.prepared.get(first.prepareId)!.expiresAt = new Date(first.expiresAt);
    expect(
      await walletCodeAsync(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: second.prepareId, transactionHex: signedHex(second) }),
      ),
    ).toEqual({ status: 409, code: 'CancelPending' });
  });

  it('checks the payment again when a replacement is submitted', async () => {
    const { service, store, payment } = await sent();
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    // The payment reached a block meanwhile: the replacement is not queued.
    store.rowOf(payment.prepareId)!.status = 'confirmed';
    expect(
      await walletCodeAsync(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: cancel.prepareId, transactionHex: signedHex(cancel) }),
      ),
    ).toEqual({ status: 409, code: 'PaymentConfirmed' });
    expect(store.rowOf(cancel.prepareId)).toBeUndefined();
    // The payment's row is gone (it can only be another account's then): 404.
    store.rowOf(payment.prepareId)!.walletAccountId = OTHER_ACCOUNT;
    expect(
      await walletCodeAsync(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: cancel.prepareId, transactionHex: signedHex(cancel) }),
      ),
    ).toEqual({ status: 404, code: 'PaymentNotFound' });
    // Back to broadcast: its own prepared replacement does not count as a second one, and it is queued.
    store.rowOf(payment.prepareId)!.walletAccountId = ACCOUNT;
    store.rowOf(payment.prepareId)!.status = 'broadcast';
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: cancel.prepareId, transactionHex: signedHex(cancel) }),
    ).resolves.toMatchObject({ body: { txid: cancel.txid } });
  });

  it('does not queue a replacement prepared before bitcoinCancel was switched off', async () => {
    const features = featuresWith(NO_CONFIRMATION);
    const context = sendSetup({ features });
    context.store.fund(100_000, 'a');
    context.store.synced(CHANGE);
    const { service, store } = context;
    const payment = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex: signedHex(payment) });
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    const switched = jest
      .spyOn(features, 'isEnabled')
      .mockImplementation((feature) => feature !== 'bitcoinCancel' && feature !== 'transactionPasskeyConfirmation');
    expect(
      await walletCodeAsync(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: cancel.prepareId, transactionHex: signedHex(cancel) }),
      ),
    ).toEqual({ status: 403, code: 'WalletFeatureDisabled' });
    expect(store.rowOf(cancel.prepareId)).toBeUndefined();
    // A payment that is no replacement is submitted as before while the feature is off.
    expect(
      (await service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex: signedHex(payment) }))
        .body,
    ).toMatchObject({ txid: payment.txid });
    // Switched on again, the same prepared replacement is queued.
    switched.mockRestore();
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: cancel.prepareId, transactionHex: signedHex(cancel) }),
    ).resolves.toMatchObject({ body: { txid: cancel.txid } });
  });

  it('shows the replacement that is out, not a newer refused one', async () => {
    const { service, store, payment } = await sent();
    const first = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    await service.submit(ACCOUNT, REGTEST, { prepareId: first.prepareId, transactionHex: signedHex(first) });
    // A newer replacement (made before this fix, or by another way) that the node refused.
    const firstRow = store.rowOf(first.prepareId)!;
    store.outbox.set('newer', { ...firstRow, txid: 'e'.repeat(64), prepareId: null, status: 'rejected' });
    const view = (await service.outgoing(ACCOUNT, REGTEST, null)).find((entry) => entry.txid === payment.txid);
    expect(view).toMatchObject({ cancellable: false, cancellation: { txid: first.txid, state: 'pending' } });
  });

  it('decides by the broadcast row when one txid has a newer failed row of the account', async () => {
    const { service, store, payment } = await sent();
    const row = store.rowOf(payment.prepareId)!;
    store.outbox.set('again', { ...row, prepareId: null, status: 'failed', createdAt: new Date() });
    await expect(service.prepareCancel(ACCOUNT, REGTEST, payment.txid)).resolves.toMatchObject({
      replacesTxid: payment.txid,
    });
  });

  it('answers 404 for a txid that is no payment of the account', async () => {
    const { service, payment } = await sent();
    for (const txid of ['nope', 'A'.repeat(64), 'f'.repeat(64)]) {
      expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, txid))).toEqual({
        status: 404,
        code: 'PaymentNotFound',
      });
    }
    expect(await walletCodeAsync(() => service.prepareCancel(OTHER_ACCOUNT, REGTEST, payment.txid))).toEqual({
      status: 404,
      code: 'PaymentNotFound',
    });
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, 'Litecoin', payment.txid))).toEqual({
      status: 404,
      code: 'EsploraNotConfigured',
    });
  });

  it('refuses a payment that is still queued, and while another payment is queued', async () => {
    const { service, store, payment } = await sent();
    store.rowOf(payment.prepareId)!.status = 'queued';
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid))).toEqual({
      status: 409,
      code: 'PaymentNotBroadcast',
    });
    store.rowOf(payment.prepareId)!.status = 'broadcast';
    // Another payment of the account, still queued.
    store.fund(50_000, 'b');
    store.onQueue = () => undefined;
    const other = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    await service.submit(ACCOUNT, REGTEST, { prepareId: other.prepareId, transactionHex: signedHex(other) });
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid))).toEqual({
      status: 409,
      code: 'PaymentUnresolved',
    });
  });

  it('refuses a payment whose change another payment spends', async () => {
    const { service, store, payment } = await sent();
    const row = store.rowOf(payment.prepareId)!;
    store.outbox.set('child', {
      ...row,
      txid: 'd'.repeat(64),
      prepareId: null,
      inputs: [{ txid: payment.txid, vout: 0, value: 1, address: CHANGE }],
    });
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid))).toEqual({
      status: 409,
      code: 'PaymentHasDescendants',
    });
  });

  it('ends the oldest live prepare of the account at the cap instead of refusing', async () => {
    const { service, store, payment } = await sent();
    const [oldest, next] = store.fillLive(ACCOUNT);
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    expect(cancel.replacesTxid).toBe(payment.txid);
    expect(await store.countLive(ACCOUNT)).toBe(MAX_LIVE_PREPARES);
    expect([store.live(oldest), oldest.endReason, store.live(next)]).toEqual([false, 'superseded', true]);
  });

  it('sends a cancellation however long ago it was prepared, while its payment still waits', async () => {
    const { service, store, payment } = await sent();
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    expect(cancel.expiresAt).toBe('9999-12-31T23:59:59.999Z');
    const later = Date.now() + 30 * 24 * 60 * 60_000;
    store.now = () => later;
    // The coin is spent by the payment it cancels, also as the sync service saw it in the mempool: no other spend.
    store.outputs[0].spentBy = payment.txid;
    await expect(service.check(ACCOUNT, REGTEST, cancel.prepareId)).resolves.toMatchObject({ txid: cancel.txid });
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: cancel.prepareId, transactionHex: signedHex(cancel) }),
    ).resolves.toMatchObject({ body: { txid: cancel.txid, alreadySubmitted: false } });
  });

  it('sends a cancellation of a stuck payment also while the address of its coin is not synced', async () => {
    const { service, store, payment } = await sent();
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    // The payment itself has the coin while it is broadcast, so nothing about it needs a proof of the sync service.
    store.outputs.splice(0);
    store.watched.delete(cancel.inputs[0].address);
    await expect(service.check(ACCOUNT, REGTEST, cancel.prepareId)).resolves.toMatchObject({ txid: cancel.txid });
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: cancel.prepareId, transactionHex: signedHex(cancel) }),
    ).resolves.toMatchObject({ body: { txid: cancel.txid, alreadySubmitted: false } });
  });

  it('refuses a cancellation at its check for the reasons its submit has', async () => {
    const { service, store, payment } = await sent();
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    const row = store.rowOf(payment.prepareId)!;
    const check = () => service.check(ACCOUNT, REGTEST, cancel.prepareId);
    row.status = 'confirmed';
    expect(await walletCodeAsync(check)).toEqual({ status: 409, code: 'PaymentConfirmed' });
    row.status = 'broadcast';
    // A replacement that pays no more than the payment is refused by every node.
    row.fee = String(cancel.fee);
    const refusal = await check().catch((error) => error.getResponse());
    expect(refusal).toMatchObject({ code: 'PrepareExpired', reason: 'feeTooLow' });
  });

  it('waits for the sync service like prepare', async () => {
    const { service, store, payment } = await sent();
    store.fees = undefined;
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid))).toEqual({
      status: 503,
      code: 'FeeEstimatesStale',
    });
    // No estimate at all: the fallback rates outside prd (here stg on regtest), none on prd.
    store.fees = { estimates: {}, ageMs: 1_000 };
    await expect(service.prepareCancel(ACCOUNT, REGTEST, payment.txid)).resolves.toMatchObject({
      replacesTxid: payment.txid,
    });
    const prd = sendSetup({ environment: 'prd', features: featuresWith(NO_CONFIRMATION) });
    prd.store.fees = { estimates: {}, ageMs: 1_000 };
    expect(await walletCodeAsync(() => prd.service.prepareCancel(ACCOUNT, 'Bitcoin', 'b'.repeat(64)))).toEqual({
      status: 503,
      code: 'FeeEstimatesUnavailable',
    });
    store.fees = { estimates: { '1': 3 }, ageMs: 1_000 };
    store.tip = undefined;
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid))).toEqual({
      status: 503,
      code: 'ChainSyncStale',
    });
  });
});
