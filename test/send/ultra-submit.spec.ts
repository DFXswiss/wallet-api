import { randomUUID } from 'node:crypto';
import { vsizeOf } from '../../src/bitcoin/bitcoin-cancel';
import { CHECK_LOCK_TIMEOUT_MS, PREPARE_EXPIRES_AT } from '../../src/bitcoin/bitcoin-limits';
import { BitcoinSendService, MAX_TIP_AGE_MS } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { leastVsize } from '../../src/bitcoin/coin-selection';
import { RBF_SEQUENCE } from '../../src/bitcoin/psbt-builder';
import { parseRawTransaction } from '../../src/bitcoin/raw-transaction';
import {
  P2WSH_MULTISIG_SPEND,
  REQUIRED_SIGNATURES,
  buildUnsignedMultisigPayment,
  combineMultisigPsbts,
  finalizeMultisigPayment,
} from '../../src/bitcoin/ultra/ultra-psbt';
import { UltraService } from '../../src/bitcoin/ultra/ultra.service';
import { UltraPreparedRow, UltraStore } from '../../src/bitcoin/ultra/ultra.store';
import { walletError } from '../../src/common/wallet-error';
import { isolatedConfig, walletCodeAsync } from '../bitcoin-fixtures';
import { cosign, cosigners, previousTransactionTo, ultraAddress, ultraDescriptor } from '../ultra.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { ACCOUNT, DESTINATION, MemorySendStore } from './send.fixtures';

const REGTEST = 'BitcoinRegtest';

/** A payment both keys signed, as its row, and the submit of it without a confirmation. */
function setup(change: Partial<UltraPreparedRow> = {}, transactionPasskeyConfirmation = true) {
  const [a, b] = cosigners();
  const derived = ultraAddress(0, 0);
  const destination = ultraAddress(0, 1);
  const previous = previousTransactionTo(derived.script, 50_000, 10);
  const unsigned = buildUnsignedMultisigPayment(
    [
      {
        txid: previous.txid,
        vout: 0,
        value: 50_000,
        script: derived.script,
        previousTransaction: Buffer.from(previous.hex, 'hex'),
        witnessScript: derived.witnessScript,
        derivations: derived.derivations,
      },
    ],
    [{ value: 49_000, script: destination.script }],
    RBF_SEQUENCE,
  );
  const row: UltraPreparedRow = {
    id: randomUUID(),
    walletAccountId: ACCOUNT,
    multisigDescriptorId: randomUUID(),
    txid: unsigned.txid,
    psbt: unsigned.storedPsbt,
    inputs: [{ txid: previous.txid, vout: 0, value: 50_000, address: derived.address }],
    outputs: [{ address: destination.address, value: 49_000, kind: 'destination' }],
    submittedAt: null,
    live: true,
    endReason: null,
    ...change,
  };
  const store = new MemorySendStore();
  const config = isolatedConfig({ ENVIRONMENT: 'loc' });
  const send = store as unknown as BitcoinSendStore;
  const sendService = new BitcoinSendService(config, send, featuresWith({ transactionPasskeyConfirmation }));
  const service = new UltraService(
    config,
    {} as never,
    { findPrepared: async () => row } as unknown as UltraStore,
    send,
    sendService,
  );
  const psbt = cosign(cosign(unsigned.psbt, a), b);
  const submit = () => service.submit(ACCOUNT, REGTEST, { preparedId: row.id, psbt }, 'session');
  const combine = () => service.combine(ACCOUNT, REGTEST, { preparedId: row.id, psbts: [psbt] });
  const check = () => sendService.check(ACCOUNT, REGTEST, row.id);
  const broadcast = {
    httpStatus: 200,
    body: { txid: row.txid, prepareId: row.id, status: 'broadcast', alreadySubmitted: true },
  };
  /** Stores the row for the locks of the submit, with `fee`, and its coin at a synced address. */
  const stored = (fee: number) => {
    store.addOutput(previous.hex, previous.txid, 0, 50_000, derived.address);
    store.prepared.set(row.id, {
      ...row,
      blockchain: REGTEST,
      amount: '49000',
      fee: String(fee),
      feeRate: 1,
      expiresAt: new Date(row.live ? PREPARE_EXPIRES_AT : 0),
    } as never);
  };
  const signed = finalizeMultisigPayment(row.psbt, combineMultisigPsbts(row.psbt, row.txid, [psbt]));
  const signedVsize = vsizeOf(signed.length, parseRawTransaction(signed).withoutWitness.length);
  const smallestVsize = leastVsize(1, [destination.script.length], P2WSH_MULTISIG_SPEND, REQUIRED_SIGNATURES);
  const address = derived.address;
  return { store, row, submit, combine, check, broadcast, stored, signedVsize, smallestVsize, address };
}

/** Another prepared payment of the same transaction with an outbox row in `status`. */
function queuedElsewhere(store: MemorySendStore, row: UltraPreparedRow, status: string): void {
  store.outbox.set('other', {
    blockchain: REGTEST,
    walletAccountId: ACCOUNT,
    prepareId: randomUUID(),
    txid: row.txid,
    status,
    inputs: row.inputs,
  } as never);
}

/** `change` is committed by another request while the next one waits for the locks. */
function beforeLock(store: MemorySendStore, change: () => void): void {
  const lock = store.underSpendLock.bind(store);
  jest.spyOn(store, 'underSpendLock').mockImplementationOnce(async (blockchain, account, work, waitMs) => {
    change();
    return lock(blockchain, account, work, waitMs);
  });
}

describe('Ultra combine of an ended payment', () => {
  const ended = { live: false, endReason: 'superseded' as const };

  it('refuses it under the locks of submit, with a short wait, and takes no lock for a live or submitted one', async () => {
    const { store, combine, stored } = setup(ended);
    stored(1_000);
    expect(await walletCodeAsync(combine)).toEqual({ status: 410, code: 'PrepareExpired' });
    expect(store.locks).toEqual([[REGTEST, ACCOUNT]]);
    expect(store.lockWaits).toEqual([CHECK_LOCK_TIMEOUT_MS]);
    // Not free in time: refused as busy, never with a 410 that was not confirmed.
    jest.spyOn(store, 'underSpendLock').mockRejectedValueOnce(walletError(503, 'SpendLockBusy'));
    expect(await walletCodeAsync(combine)).toEqual({ status: 503, code: 'SpendLockBusy' });
    for (const change of [{}, { ...ended, submittedAt: new Date() }]) {
      const other = setup(change);
      await expect(other.combine()).resolves.toMatchObject({ complete: true });
      expect(other.store.locks).toEqual([]);
    }
  });

  it('never misses a submit of the same transaction that commits meanwhile, also when the payment was swept', async () => {
    for (const swept of [false, true]) {
      const { store, row, combine, submit, broadcast, stored } = setup(ended, false);
      stored(1_000);
      for (const ask of [combine, submit]) {
        store.outbox.clear();
        beforeLock(store, () => {
          queuedElsewhere(store, row, 'queued');
          if (swept) {
            store.prepared.delete(row.id);
          }
        });
        await expect(ask()).resolves.toMatchObject(
          ask === combine ? { complete: true } : { httpStatus: 202, body: { ...broadcast.body, status: 'queued' } },
        );
      }
      expect(store.outbox.size).toBe(1);
    }
  });

  it('combines one a parallel submit of the payment queued meanwhile', async () => {
    const { store, row, combine, stored } = setup(ended);
    stored(1_000);
    beforeLock(store, () => {
      (store.prepared.get(row.id) as { submittedAt: Date | null }).submittedAt = new Date();
    });
    await expect(combine()).resolves.toMatchObject({ complete: true });
  });

  it('answers 404 once it was swept and its transaction is nowhere', async () => {
    const { combine, submit } = setup(ended, false);
    for (const ask of [combine, submit]) {
      expect(await walletCodeAsync(ask)).toEqual({ status: 404, code: 'PrepareNotFound' });
    }
  });
});

// The whole submit on Postgres: ultra.db-spec.ts.
describe('Ultra submit of a payment that is out, while transactionPasskeyConfirmation is on', () => {
  it('answers one marked submitted without an outbox row, once its transaction was in a block', async () => {
    const { store, submit, broadcast } = setup({ submittedAt: new Date(), live: false });
    await expect(submit()).resolves.toEqual(broadcast);
    expect(store.outbox.size).toBe(0);
  });

  it('answers one whose transaction was sent elsewhere, live or ended', async () => {
    for (const change of [{}, { live: false, endReason: 'superseded' as const }]) {
      const { store, row, submit, broadcast } = setup(change);
      store.seen.add(row.txid);
      await expect(submit()).resolves.toEqual(broadcast);
      expect(store.outbox.size).toBe(0);
    }
  });

  it('still asks for the confirmation of a payment that is not out', async () => {
    const { store, submit } = setup();
    expect(await walletCodeAsync(submit)).toEqual({ status: 403, code: 'TransactionConfirmationRequired' });
    expect(store.outbox.size).toBe(0);
  });
});

describe('Ultra prepare of a payment that is out', () => {
  it('answers the same payment as that one, and prepares one with another fee', async () => {
    const id = randomUUID();
    const store = new MemorySendStore();
    const derived = ultraAddress(0, 0);
    const previous = previousTransactionTo(derived.script, 50_000, 10);
    store.addOutput(previous.hex, previous.txid, 0, 50_000, derived.address);
    const addresses = [
      { address: derived.address, chain: 0, index: 0, status: 'synced', txCount: 1 },
      { address: ultraAddress(1, 0).address, chain: 1, index: 0, status: 'synced', txCount: 0 },
    ];
    const ultraStore = {
      descriptors: async () => [{ id, walletAccountId: ACCOUNT, descriptor: ultraDescriptor(), scannedAt: new Date() }],
      addresses: async () => addresses,
    };
    const config = isolatedConfig({ ENVIRONMENT: 'loc' });
    const send = store as unknown as BitcoinSendStore;
    const service = new UltraService(
      config,
      {} as never,
      ultraStore as unknown as UltraStore,
      send,
      new BitcoinSendService(config, send),
    );
    const prepare = (feeRate = 2) =>
      service.prepare(ACCOUNT, REGTEST, { id, destination: DESTINATION, sendAll: true, feeRate });
    const first = await prepare();
    store.outbox.set('first', {
      blockchain: REGTEST,
      walletAccountId: ACCOUNT,
      prepareId: first.preparedId,
      txid: first.txid,
      status: 'broadcast',
      broadcastAt: new Date(),
      lastError: 'mempool min fee not met',
      inputs: first.inputs,
    } as never);
    await expect(prepare()).rejects.toMatchObject({
      response: { code: 'PaymentUnresolved', prepareId: first.preparedId, reason: 'alreadySent', retryable: false },
    });
    expect(store.prepared.size).toBe(1);
    await expect(prepare(9)).resolves.toMatchObject({ inputs: first.inputs });
  });
});

describe('Ultra submit, with the checks of the Bitcoin submit', () => {
  it('answers an ended payment queued, not broadcast, while another prepared payment only has it queued', async () => {
    // With the confirmation on, its refusal finds the transaction; without, the lock does.
    for (const confirmation of [true, false]) {
      const { store, row, submit, broadcast, stored } = setup({ live: false, endReason: 'superseded' }, confirmation);
      stored(1_000);
      queuedElsewhere(store, row, 'queued');
      await expect(submit()).resolves.toEqual({
        httpStatus: 202,
        body: { ...broadcast.body, status: 'queued' },
      });
      (store.outbox.get('other') as { status: string }).status = 'broadcast';
      await expect(submit()).resolves.toEqual(broadcast);
      expect(store.outbox.size).toBe(1);
    }
  });

  it('never queues a live payment whose transaction another prepared payment has queued or out', async () => {
    for (const [status, httpStatus] of [
      ['queued', 202],
      ['broadcast', 200],
    ] as const) {
      const { store, row, submit, check, stored } = setup({}, false);
      stored(1_000);
      queuedElsewhere(store, row, status);
      // Its coins are free: the node refuses it for its fee now.
      Object.assign(store.outbox.get('other')!, { broadcastAt: new Date(), lastError: 'mempool min fee not met' });
      expect(await walletCodeAsync(check)).toEqual({ status: 409, code: 'PrepareAlreadySubmitted' });
      await expect(submit()).resolves.toMatchObject({ httpStatus, body: { status, alreadySubmitted: true } });
      expect(store.outbox.size).toBe(1);
    }
  });

  it('answers a payment another prepare submitted with its outcome once a speed-up of it is in a block', async () => {
    // With the confirmation on, its refusal finds the transaction; without, the lock does. A swept one is marked submitted.
    for (const [change, confirmation] of [
      [{ live: false, endReason: 'superseded' as const }, true],
      [{ live: false, endReason: 'superseded' as const }, false],
      [{ live: false, endReason: 'superseded' as const, submittedAt: new Date() }, true],
    ] as const) {
      const { store, row, submit, stored } = setup(change, confirmation);
      stored(1_000);
      queuedElsewhere(store, row, 'replaced');
      store.outbox.set('speed-up', {
        ...store.outbox.get('other'),
        txid: 'f'.repeat(64),
        prepareId: randomUUID(),
        status: 'confirmed',
        replacesTxid: row.txid,
        replacementKind: 'speedUp',
      } as never);
      expect(await walletCodeAsync(submit)).toEqual({ status: 409, code: 'PaymentSpedUp' });
      expect(store.outbox.size).toBe(2);
    }
  });

  it('answers a swept payment with how far its transaction got since the node refused it, not with that refusal', async () => {
    const { store, row, submit, broadcast } = setup({ live: false, submittedAt: new Date() });
    queuedElsewhere(store, row, 'rejected');
    const refused = { ...store.outbox.get('other'), broadcastAt: new Date() };
    store.outbox.set('other', refused as never);
    expect(await walletCodeAsync(submit)).toEqual({ status: 422, code: 'BroadcastRejected' });
    // Prepared and submitted once more, and taken by the node this time.
    for (const status of ['broadcast', 'confirmed']) {
      store.outbox.set('later', { ...refused, prepareId: randomUUID(), status } as never);
      await expect(submit()).resolves.toEqual(broadcast);
    }
  });

  it('refuses while the chain sync is not current, and sends once it is', async () => {
    const { store, submit, check, stored } = setup({}, false);
    stored(1_000);
    const tip = store.tip;
    store.tip = undefined;
    for (const ask of [check, submit]) {
      expect(await walletCodeAsync(ask)).toEqual({ status: 503, code: 'ChainSyncStale' });
    }
    expect(store.outbox.size).toBe(0);
    store.tip = tip;
    await expect(submit()).resolves.toMatchObject({ httpStatus: 200, body: { alreadySubmitted: false } });
  });

  it('refuses a coin whose address is not synced, asks for the address again, and sends once it is', async () => {
    const { store, submit, stored, address } = setup({}, false);
    stored(1_000);
    store.watched.delete(address);
    // Another request of the account holds the lock: the same refusal, and the next call asks for the address.
    store.watchBusy = true;
    expect(await walletCodeAsync(submit)).toEqual({ status: 409, code: 'AccountSyncPending' });
    expect(store.watched.has(address)).toBe(false);
    store.watchBusy = false;
    expect(await walletCodeAsync(submit)).toEqual({ status: 409, code: 'AccountSyncPending' });
    expect(store.watched.get(address)).toBe('pending');
    expect(store.watchWaits).toEqual([CHECK_LOCK_TIMEOUT_MS, CHECK_LOCK_TIMEOUT_MS]);
    expect(store.outbox.size).toBe(0);
    store.synced(address);
    await expect(submit()).resolves.toMatchObject({ httpStatus: 200, body: { alreadySubmitted: false } });
    expect(store.outbox.size).toBe(1);
  });

  it.each(['submit', 'check'] as const)(
    'is ended by a 410 at %s: a delayed submit never sends it beside the payment of other coins made instead',
    async (place) => {
      for (const reason of ['feeTooLow', 'inputsSpent'] as const) {
        const { store, row, submit, check, stored } = setup({}, false);
        stored(1_000);
        const relay = store.relay;
        if (reason === 'feeTooLow') {
          store.relay = { rate: 50 };
        } else {
          store.outputs[0].spentBy = 'f'.repeat(64);
        }
        const refused = { response: { statusCode: 410, code: 'PrepareExpired', reason } };
        await expect(place === 'submit' ? submit() : check()).rejects.toMatchObject(refused);
        // The cause is gone, and the customer has paid from another wallet of the account meanwhile.
        store.relay = relay;
        delete store.outputs[0].spentBy;
        const coins = [{ txid: 'b'.repeat(64), vout: 0, value: 50_000, address: DESTINATION }];
        queuedElsewhere(store, { ...row, txid: 'c'.repeat(64), inputs: coins }, 'broadcast');
        for (const ask of [submit, check]) {
          await expect(ask()).rejects.toMatchObject(refused);
        }
        expect([...store.outbox.keys()]).toEqual(['other']);
      }
    },
  );

  it('counts the fee for the size of the signed transaction, not for the smallest one it could have', async () => {
    const { store, submit, check, stored, signedVsize, smallestVsize, row } = setup({}, false);
    expect(smallestVsize).toBeLessThan(signedVsize);
    // Exactly what the node asks for the smallest size at 10 sat/vB: enough before the signature, too little after it.
    stored(10 * smallestVsize);
    store.relay = { rate: 10 };
    await expect(check()).resolves.toMatchObject({ id: row.id });
    expect(await walletCodeAsync(submit)).toEqual({ status: 410, code: 'PrepareExpired' });
    expect(store.outbox.size).toBe(0);
    stored(10 * signedVsize);
    await expect(submit()).resolves.toMatchObject({ body: { alreadySubmitted: false } });
  });

  it.each([
    ['too old', { rate: 50, ageMs: MAX_TIP_AGE_MS + 1 }],
    ['missing', undefined],
  ])('leaves the fee to the node while the stored lowest rate is %s', async (_, relay) => {
    const { store, submit, check, stored, row } = setup({}, false);
    stored(1_000);
    store.relay = relay;
    await expect(check()).resolves.toMatchObject({ id: row.id });
    await expect(submit()).resolves.toMatchObject({ body: { alreadySubmitted: false } });
    expect(store.outbox.size).toBe(1);
  });
});
