import { DataSource, QueryRunner } from 'typeorm';
import { decodeTransaction } from '../../../simulators/evm/transaction';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import type { EvmPayment } from '../../../src/evm/evm-api.types';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import {
  OPEN_CRYPTO_PAY_EVM_SYNC_UPDATE,
  OpenCryptoPayEvm1799583000000,
} from '../../../src/migrations/1799583000000-OpenCryptoPayEvm';
import { SyncDatabase } from '../../../src/sync/database';
import { EVM_HANDOVER_EXPIRED_ERROR, EvmOutgoing, EvmPaymentSyncStore } from '../../../src/sync/evm/evm-payment-store';
import { rollBackPayments } from '../../../src/sync/evm/evm-payment-versions';
import { DueEvmHandover, OpenCryptoPayEvmStore } from '../../../src/sync/open-crypto-pay/open-crypto-pay-evm-store';
import { OpenCryptoPaySyncStore } from '../../../src/sync/open-crypto-pay/open-crypto-pay-store';
import { TestKey, recipientOf, startSimulator } from '../../evm/support/evm.fixtures';
import { LINK } from '../../lnurl/lnurl.fixtures';
import { offer } from '../../open-crypto-pay/open-crypto-pay.fixtures';
import { insertAccount, nativeAsset } from '../evm/support/accounts.fixtures';
import { codeOf, paymentNetwork, paymentsOf, signPayment } from '../evm/support/payments.fixtures';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

// The payment of an OpenCryptoPay link on an EVM network on a real Postgres database (migration
// 1799583000000-OpenCryptoPayEvm): the hand-over store as the role of the sync service, the broadcaster that never sends
// such a payment, the end of one that was never handed over, the recovery at its nonce, and the migration itself. The
// chain is the simulator of the EVM tests; the provider is this test. Needs SYNC_TEST_DATABASE_URL.

// Each test starts a simulator and reads a chain into the database first.
jest.setTimeout(60_000);

const NETWORK = 'Base';
const ASSET = nativeAsset(NETWORK);
const TO = recipientOf('0c9e01');
const MINUTE = 60_000;
const TABLES = `"evm_account_address", "evm_address", "evm_balance", "evm_transaction", "evm_transfer", "evm_chain_head",
  "evm_block", "evm_fee", "evm_prepared_payment", "evm_outgoing_transaction"`;
const NEW_COLUMNS = [
  'evm_outgoing_transaction.handover_attempt_at',
  'evm_outgoing_transaction.handover_attempts',
  'evm_outgoing_transaction.handover_sent_at',
  'evm_outgoing_transaction.handover_unseen_since',
  'evm_outgoing_transaction.handover_until',
  'evm_outgoing_transaction.open_crypto_pay_id',
  'evm_prepared_payment.handover_until',
  'evm_prepared_payment.open_crypto_pay_id',
];

describe('the payment of an OpenCryptoPay link on an EVM network (Postgres)', () => {
  let source: DataSource;
  let db: SyncDatabase;
  /** As the sync service connects: with its role alone. */
  let limited: SyncDatabase;
  let started: Awaited<ReturnType<typeof startSimulator>>;
  let seed = 140;
  let links = 0;

  beforeAll(async () => {
    source = await freshSchema();
    db = syncDatabase();
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${SYNC_ROLE}`);
    limited = SyncDatabase.connect(url.toString(), new MemoryLogger());
  }, 60_000);

  beforeEach(async () => {
    await source.query(`TRUNCATE ${TABLES}`);
    await source.query(`DELETE FROM "open_crypto_pay_payment"`);
    started = await startSimulator();
  });

  afterEach(() => started.simulator.close());

  afterAll(async () => {
    await limited?.close();
    await db?.close();
    await source?.destroy();
  });

  /** An account whose address holds the start balance of the simulator and is read. */
  async function wallet() {
    const key = new TestKey((seed += 1));
    const account = await insertAccount(source, key.address);
    const net = paymentNetwork(NETWORK, started, db);
    net.chain.mine(2);
    await net.round();
    net.chain.mine(1);
    await net.round();
    return { ...net, key, account, payments: paymentsOf(source), handovers: new OpenCryptoPayEvmStore(limited) };
  }
  type Wallet = Awaited<ReturnType<typeof wallet>>;

  /** A payment of the account whose link the sync service read; every one is another payment of the provider. */
  async function link(account: string) {
    const paymentId = `plp_evm${(links += 1)}`;
    const [{ id }]: [{ id: string }] = await source.query(
      `INSERT INTO "open_crypto_pay_payment" ("wallet_account_id", "link") VALUES ($1, $2) RETURNING "id"`,
      [account, LINK],
    );
    await new OpenCryptoPaySyncStore(limited).offered(id, offer({ paymentId }));
    return { id, key: { link: LINK, paymentId } };
  }

  /** Prepared for the link, estimated and signed by the device; `submit` stores it for the provider. */
  async function signed(own: Wallet) {
    const paid = await link(own.account);
    const handover = { openCryptoPayId: paid.id, key: paid.key, assetId: ASSET, recipient: TO, amount: '1000' };
    const asked = await own.payments.prepareHandover(own.account, NETWORK, {
      ...handover,
      fee: 'normal',
      until: new Date(Date.now() + 5 * MINUTE),
      minGasPrice: 0n,
    });
    await own.estimates.run();
    const prepared = await own.payments.payment(own.account, NETWORK, asked.prepareId);
    const raw = signPayment(own.key, prepared);
    const body = { prepareId: prepared.prepareId, transaction: raw };
    return {
      ...paid,
      handover,
      prepared,
      prepareId: prepared.prepareId,
      raw,
      hash: decodeTransaction(raw).hash,
      body,
      submit: () => own.payments.submit(own.account, NETWORK, body, 'session', handover),
    };
  }
  type Signed = Awaited<ReturnType<typeof signed>>;

  /** Signed and stored: the hand-over job may take it. */
  async function queued(own: Wallet): Promise<Signed> {
    const paid = await signed(own);
    await paid.submit();
    return paid;
  }

  /** An ordinary payment of the account, prepared and estimated. */
  async function ordinary(own: Wallet): Promise<EvmPayment> {
    const transfer = { assetId: ASSET, recipient: TO, amount: '1000', fee: 'normal' as const };
    const { prepareId } = await own.payments.prepareTransfer(own.account, NETWORK, transfer);
    await own.estimates.run();
    return own.payments.payment(own.account, NETWORK, prepareId);
  }

  const row = async ({ prepareId }: { prepareId: string }) =>
    (await source.query(`SELECT * FROM "evm_outgoing_transaction" WHERE "prepare_id" = $1`, [prepareId]))[0];

  /** The row as the broadcaster names a payment. */
  const outgoing = async (paid: { prepareId: string }): Promise<EvmOutgoing> => {
    const { id, from, nonce } = await row(paid);
    return { id: String(id), from, nonce: String(nonce) } as unknown as EvmOutgoing;
  };

  const take = async (own: Wallet, leaseMs = MINUTE): Promise<DueEvmHandover> =>
    (await own.handovers.take([NETWORK], leaseMs)) as DueEvmHandover;

  /**
   * As if every time a row waits for had passed, and as if a restart or a roll-back had made every payment of a provider
   * due for a node.
   */
  const makeDue = () =>
    source.query(
      `UPDATE "evm_outgoing_transaction" SET
         "next_attempt_at" = CASE WHEN "next_attempt_at" IS NOT NULL OR "handover_until" IS NOT NULL
           THEN now() - interval '1 second' END,
         "next_look_at" = CASE WHEN "next_look_at" IS NOT NULL THEN now() - interval '1 second' END,
         "handover_attempt_at" = CASE WHEN "handover_attempt_at" IS NOT NULL THEN now() - interval '1 second' END`,
    );

  const quoteRanOut = () =>
    source.query(
      `UPDATE "evm_outgoing_transaction" SET "handover_until" = now() - interval '1 second'
       WHERE "handover_until" IS NOT NULL`,
    );

  describe('the hand-over store', () => {
    it('stores a signed payment for the provider and for no node, bound to its link', async () => {
      const own = await wallet();
      const paid = await signed(own);
      expect(paid.prepared).toMatchObject({ state: 'prepared', action: { assetId: ASSET, amount: '1000' } });
      expect(paid.prepared.signing.transaction.to.toLowerCase()).toBe(TO);
      // The route of every other payment does not take it, and this one takes no other payment.
      expect(await codeOf(own.payments.submit(own.account, NETWORK, paid.body, 'session'))).toBe('PrepareNotFound');
      const other = { ...paid.handover, amount: '1001' };
      expect(await codeOf(own.payments.submit(own.account, NETWORK, paid.body, 'session', other))).toBe(
        'PrepareNotFound',
      );
      expect(await paid.submit()).toMatchObject({ httpStatus: 202, body: { state: 'queued', hash: paid.hash } });
      expect(await row(paid)).toMatchObject({
        status: 'queued',
        open_crypto_pay_id: paid.id,
        handover_until: expect.any(Date),
        handover_attempt_at: expect.any(Date),
        handover_sent_at: null,
        handover_attempts: 0,
        next_attempt_at: null,
        sends: 0,
      });
      expect(await own.payments.payment(own.account, NETWORK, paid.prepareId)).toMatchObject({
        state: 'queued',
        speedUp: { possible: false, reason: 'SpeedUpNotPossible' },
        cancel: { possible: false, reason: 'PaymentNotCancellable' },
        openCryptoPayId: paid.id,
      });
      // The account names the payment of the link, so a device finds it again after a reload; no other payment has one.
      expect(paid.prepared.openCryptoPayId).toBe(paid.id);
      expect(await own.payments.outgoing(own.account, NETWORK)).toMatchObject([
        { prepareId: paid.prepareId, openCryptoPayId: paid.id },
      ]);
      expect(await ordinary(await wallet())).not.toHaveProperty('openCryptoPayId');
      // A repeat answers the stored payment.
      expect(await paid.submit()).toMatchObject({ httpStatus: 202, body: { state: 'queued', hash: paid.hash } });
      expect(await source.query(`SELECT 1 FROM "evm_outgoing_transaction"`)).toHaveLength(1);
    });

    it('refuses to pay a link twice while a payment of it stands', async () => {
      const own = await wallet();
      const paid = await queued(own);
      const again = await link(own.account);
      const second = {
        ...{ openCryptoPayId: again.id, key: again.key, assetId: ASSET, recipient: TO, amount: '1000' },
        ...{ fee: 'normal' as const, until: new Date(Date.now() + 5 * MINUTE), minGasPrice: 0n },
      };
      expect(await codeOf(own.payments.prepareHandover(own.account, NETWORK, second))).toBe('OpenCryptoPayUnresolved');
      // Any other payment of the account waits for it as for every queued one.
      const transfer = { assetId: ASSET, recipient: TO, amount: '1000', fee: 'normal' as const };
      expect(await codeOf(own.payments.prepareTransfer(own.account, NETWORK, transfer))).toBe('PaymentUnresolved');
      // The same payment of the provider stands also once it was accepted.
      await own.handovers.handedOver(await take(own), { kind: 'accepted' }, MINUTE);
      expect(await row(paid)).toMatchObject({ status: 'broadcast' });
      // And no other payment of the account takes the next nonce behind one its provider took and no block has.
      expect(await codeOf(own.payments.prepareTransfer(own.account, NETWORK, transfer))).toBe('PaymentUnresolved');
      const same = { ...second, key: { link: `${LINK}x`, paymentId: paid.key.paymentId } };
      expect(await codeOf(own.payments.prepareHandover(own.account, NETWORK, same))).toBe('OpenCryptoPayUnresolved');
    });

    it('records a hand-over as it takes the transaction, and takes it once', async () => {
      const own = await wallet();
      const paid = await queued(own);
      expect(await own.handovers.take(['Polygon'], MINUTE)).toBeUndefined();
      const [first, second] = await Promise.all([
        own.handovers.take([NETWORK], MINUTE),
        own.handovers.take([NETWORK], MINUTE),
      ]);
      expect([first, second].filter(Boolean)).toHaveLength(1);
      expect(first ?? second).toMatchObject({
        txid: paid.hash,
        rawHex: paid.raw.toLowerCase(),
        attempts: 1,
        previousSentAt: null,
        network: NETWORK,
        from: own.key.address,
        nonce: String(paid.prepared.signing.transaction.nonce),
        offer: { paymentId: paid.key.paymentId },
      });
      // Also when this process ended now: the provider may have it, and the follower looks for it.
      expect(await row(paid)).toMatchObject({
        status: 'queued',
        handover_attempts: 1,
        handover_sent_at: expect.any(Date),
        next_look_at: expect.any(Date),
        next_attempt_at: null,
      });
      expect(await own.handovers.take([NETWORK], MINUTE)).toBeUndefined();
      await makeDue();
      expect(await take(own)).toMatchObject({ attempts: 2, previousSentAt: expect.any(Date) });
    });

    it('takes only what a provider broadcasts, and nothing after its quote ran out', async () => {
      const own = await wallet();
      const other = await wallet();
      const usual = await ordinary(own);
      await own.payments.submit(
        own.account,
        NETWORK,
        { prepareId: usual.prepareId, transaction: signPayment(own.key, usual) },
        'session',
      );
      expect(await own.handovers.take([NETWORK], MINUTE)).toBeUndefined();
      await queued(other);
      await quoteRanOut();
      expect(await own.handovers.take([NETWORK], MINUTE)).toBeUndefined();
    });

    it('writes each outcome of a hand-over', async () => {
      const handedOver = async (outcome: Parameters<OpenCryptoPayEvmStore['handedOver']>[1]) => {
        const own = await wallet();
        const paid = await queued(own);
        await own.handovers.handedOver(await take(own), outcome, MINUTE);
        return { own, paid, stored: await row(paid) };
      };
      const accepted = await handedOver({ kind: 'accepted' });
      expect(accepted.stored).toMatchObject({
        status: 'broadcast',
        last_error: null,
        handover_attempt_at: null,
        next_look_at: expect.any(Date),
        next_attempt_at: null,
      });

      const rejected = await handedOver({ kind: 'rejected', error: 'Invalid transaction hex' });
      expect(rejected.stored).toMatchObject({
        status: 'rejected',
        last_error: 'Invalid transaction hex',
        handover_attempt_at: null,
      });
      // Its nonce and what it reserved are free: the next payment of the address takes the same nonce.
      const next = await ordinary(rejected.own);
      expect(next.signing.transaction.nonce).toBe(rejected.paid.prepared.signing.transaction.nonce);

      const unknown = await handedOver({ kind: 'unknown', error: 'timeout' });
      expect(unknown.stored).toMatchObject({
        status: 'queued',
        last_error: 'timeout',
        handover_sent_at: expect.any(Date),
        handover_attempt_at: expect.any(Date),
      });
      // Nothing is released, and it is handed over again only after the pause.
      const transfer = { assetId: ASSET, recipient: TO, amount: '1000', fee: 'normal' as const };
      expect(await codeOf(unknown.own.payments.prepareTransfer(unknown.own.account, NETWORK, transfer))).toBe(
        'PaymentUnresolved',
      );
      expect(await unknown.own.handovers.take([NETWORK], MINUTE)).toBeUndefined();

      const notSent = await handedOver({ kind: 'notSent', error: 'unreachable' });
      expect(notSent.stored).toMatchObject({ status: 'queued', last_error: 'unreachable', handover_sent_at: null });
    });

    // The first lease ran out before its answer was written, and the second hand-over may have been broadcast.
    it('lets no late outcome of an earlier hand-over free the nonce, but a late acceptance counts', async () => {
      const own = await wallet();
      const paid = await queued(own);
      const first = await take(own, 0);
      const second = await take(own);
      expect([first.attempts, second.attempts]).toEqual([1, 2]);
      await own.handovers.handedOver(second, { kind: 'unknown', error: 'timeout' }, MINUTE);
      const before = await row(paid);
      await own.handovers.handedOver(first, { kind: 'rejected', error: 'late' }, 0);
      await own.handovers.handedOver(first, { kind: 'notSent', error: 'late' }, 0);
      expect(await row(paid)).toEqual(before);
      expect(before).toMatchObject({ status: 'queued', last_error: 'timeout', handover_sent_at: expect.any(Date) });
      await own.handovers.handedOver(first, { kind: 'accepted' }, MINUTE);
      expect(await row(paid)).toMatchObject({ status: 'broadcast', handover_attempt_at: null });
    });
  });

  describe('the broadcaster', () => {
    it('hands a queued payment of a provider to no node, whatever its times say, and sends every other payment', async () => {
      const own = await wallet();
      const other = await wallet();
      const paid = await queued(own);
      const usual = await ordinary(other);
      const usualRaw = signPayment(other.key, usual);
      await other.payments.submit(
        other.account,
        NETWORK,
        { prepareId: usual.prepareId, transaction: usualRaw },
        'session',
      );

      // Only the ordinary one waits for a node.
      expect(await own.store.pendingSends(NETWORK)).toMatchObject({ queued: 1 });
      // As a restart, a retry or the roll-back of a reorganization leaves a queued row: due at once.
      await makeDue();
      expect(await own.store.pendingSends(NETWORK)).toMatchObject({ queued: 1 });
      expect(await own.store.startSend(NETWORK, await outgoing(paid))).toBeNull();
      const taken = await own.store.takeQueued(NETWORK, 1_000, MINUTE);
      expect(taken).toMatchObject({ hash: decodeTransaction(usualRaw).hash });
      expect(await own.store.takeQueued(NETWORK, 1_000, MINUTE)).toBeNull();

      await makeDue();
      await own.broadcast.run();
      expect(own.chain.pending(decodeTransaction(usualRaw).hash)).toBeDefined();
      expect(own.chain.pending(paid.hash)).toBeUndefined();
      expect(await row(paid)).toMatchObject({ status: 'queued', sends: 0, attempts: 0 });

      // The same once the time of its hand-over has passed, with and without a hand-over before.
      await quoteRanOut();
      await source.query(`UPDATE "evm_outgoing_transaction" SET "handover_sent_at" = now() WHERE "prepare_id" = $1`, [
        paid.prepareId,
      ]);
      await makeDue();
      expect(await own.store.takeQueued(NETWORK, 1_000, MINUTE)).toBeNull();
      expect(await own.store.startSend(NETWORK, await outgoing(paid))).toBeNull();
      await own.broadcast.run();
      expect(own.chain.pending(paid.hash)).toBeUndefined();
      expect(await row(paid)).toMatchObject({ status: 'queued', sends: 0, attempts: 0 });
    });

    it('does not send a payment the provider took again when no node knows it', async () => {
      const own = await wallet();
      const paid = await queued(own);
      // The provider answered with its hash and broadcast nothing.
      await own.handovers.handedOver(await take(own), { kind: 'accepted' }, MINUTE);
      const sent = await outgoing(paid);
      await own.store.sendAgain(sent);
      expect(await row(paid)).toMatchObject({ status: 'broadcast', next_attempt_at: null });
      // The follower looks for it and finds it nowhere, and the broadcaster is woken for what is lost.
      for (let round = 0; round < 3; round += 1) {
        await source.query(
          `UPDATE "evm_outgoing_transaction" SET "next_look_at" = now() - interval '1 second'
           WHERE "next_look_at" IS NOT NULL`,
        );
        await own.broadcast.run();
        own.chain.mine(1);
        await own.round();
      }
      await makeDue();
      expect(await own.store.pendingSends(NETWORK)).toMatchObject({ queued: 0, nextMs: null });
      expect(await own.store.takeQueued(NETWORK, 1_000, MINUTE)).toBeNull();
      expect(await own.store.startSend(NETWORK, sent)).toBeNull();
      await own.broadcast.run();
      expect(own.chain.pending(paid.hash)).toBeUndefined();
      expect(await row(paid)).toMatchObject({ status: 'broadcast', sends: 0, attempts: 0 });
    });

    it('does not send it after a reorganization took back the block that had confirmed it', async () => {
      const own = await wallet();
      const paid = await queued(own);
      const taken = await take(own);
      // The provider broadcasts it and answers.
      await own.real.broadcast(paid.raw, async () => true);
      await own.handovers.handedOver(taken, { kind: 'accepted' }, MINUTE);
      own.chain.mine(1);
      await own.round();
      const { confirmations } = EVM_NETWORKS[NETWORK];
      await own.mine(confirmations);
      expect(await row(paid)).toMatchObject({ status: 'confirmed', handover_until: expect.any(Date), sends: 0 });

      // The blocks go, and the transaction with them: no node has it anymore.
      own.chain.reorg(confirmations + 2, { drop: true });
      own.chain.mine(1);
      await own.head.run();
      expect(await row(paid)).toMatchObject({ status: 'broadcast', height: null, ended_at: null });
      await own.broadcast.run();
      await own.round();
      // Also when the roll-back, or anything else, made it due for a node.
      await db.transaction((tx) => rollBackPayments(tx, NETWORK, 0));
      await makeDue();
      expect(await own.store.takeQueued(NETWORK, 1_000, MINUTE)).toBeNull();
      expect(await own.store.startSend(NETWORK, await outgoing(paid))).toBeNull();
      await own.broadcast.run();
      expect(own.chain.pending(paid.hash)).toBeUndefined();
      expect(await row(paid)).toMatchObject({ sends: 0, attempts: 0, handover_until: expect.any(Date) });
    });

    it('keeps the payment from every node also once the purge removed its link', async () => {
      const own = await wallet();
      const paid = await queued(own);
      await source.query(`DELETE FROM "open_crypto_pay_payment" WHERE "id" = $1`, [paid.id]);
      expect(await row(paid)).toMatchObject({ open_crypto_pay_id: null, handover_until: expect.any(Date) });
      await makeDue();
      expect(await own.handovers.take([NETWORK], MINUTE)).toBeUndefined();
      expect(await own.store.takeQueued(NETWORK, 1_000, MINUTE)).toBeNull();
      await own.broadcast.run();
      expect(own.chain.pending(paid.hash)).toBeUndefined();
    });
  });

  describe('the end of the quote', () => {
    it('ends a payment the provider never had, as the role of the sync service, and leaves one it may have', async () => {
      const own = await wallet();
      const other = await wallet();
      const running = await wallet();
      const never = await queued(own);
      const maybe = await queued(other);
      const live = await queued(running);
      await source.query(`UPDATE "evm_outgoing_transaction" SET "handover_sent_at" = now() WHERE "prepare_id" = $1`, [
        maybe.prepareId,
      ]);
      await source.query(
        `UPDATE "evm_outgoing_transaction" SET "handover_until" = now() - interval '1 second'
         WHERE "prepare_id" = ANY($1::uuid[])`,
        [[never.prepareId, maybe.prepareId]],
      );
      const store = new EvmPaymentSyncStore(limited);
      expect(await store.expireHandovers('Polygon')).toBe(0);
      expect(await store.expireHandovers(NETWORK)).toBe(1);
      expect(await store.expireHandovers(NETWORK)).toBe(0);
      expect(await row(never)).toMatchObject({
        status: 'rejected',
        last_error: EVM_HANDOVER_EXPIRED_ERROR,
        handover_attempt_at: null,
      });
      expect(await row(maybe)).toMatchObject({ status: 'queued', last_error: null });
      expect(await row(live)).toMatchObject({ status: 'queued', last_error: null });
      // What it reserved is free, and the link can be paid again.
      const next = await ordinary(own);
      expect(next.signing.transaction.nonce).toBe(never.prepared.signing.transaction.nonce);
      const transfer = { assetId: ASSET, recipient: TO, amount: '1000', fee: 'normal' as const };
      expect(await codeOf(other.payments.prepareTransfer(other.account, NETWORK, transfer))).toBe('PaymentUnresolved');
    });

    it('is the work of the broadcast job, which counts it and still sends nothing of it', async () => {
      const own = await wallet();
      const paid = await queued(own);
      await quoteRanOut();
      await own.broadcast.run();
      expect(await row(paid)).toMatchObject({ status: 'rejected', last_error: EVM_HANDOVER_EXPIRED_ERROR, sends: 0 });
      expect(own.chain.pending(paid.hash)).toBeUndefined();
      expect(await own.payments.payment(own.account, NETWORK, paid.prepareId)).toMatchObject({ state: 'rejected' });
    });

    it('wakes the broadcaster at the end of the quote, which ends the payment then and sends nothing', async () => {
      const own = await wallet();
      const paid = await queued(own);
      const store = new EvmPaymentSyncStore(limited);
      const inTime = (ms: number | null) => ms !== null && ms > 4 * MINUTE && ms <= 5 * MINUTE;
      // Nothing waits for a node, and the quote of the payment ends in five minutes.
      const waiting = await store.pendingSends(NETWORK);
      expect([waiting.queued, waiting.nextMs, inTime(waiting.expiryMs)]).toEqual([0, null, true]);
      own.wakes.broadcast.length = 0;
      await own.broadcast.sender.run();
      expect(own.wakes.broadcast.map(inTime)).toEqual([true]);
      expect(await row(paid)).toMatchObject({ status: 'queued', sends: 0 });

      // Handed over, it may still come back as one the provider never had: the wake-up stays until that moment.
      const taken = await take(own);
      expect(inTime((await store.pendingSends(NETWORK)).expiryMs)).toBe(true);
      await own.handovers.handedOver(taken, { kind: 'notSent', error: 'unreachable' }, MINUTE);
      await quoteRanOut();
      expect((await store.pendingSends(NETWORK)).expiryMs).toBeLessThanOrEqual(0);

      // The run of that wake-up: the payment ends, nothing goes to a node, and nothing is left to wake for.
      own.wakes.broadcast.length = 0;
      await own.broadcast.sender.run();
      expect(await row(paid)).toMatchObject({ status: 'rejected', last_error: EVM_HANDOVER_EXPIRED_ERROR, sends: 0 });
      expect(own.chain.pending(paid.hash)).toBeUndefined();
      expect(own.wakes.broadcast).toEqual([]);
      expect(await store.pendingSends(NETWORK)).toMatchObject({ nextMs: null, expiryMs: null });

      // One the provider may have is not ended when its quote runs out, so nothing wakes for it afterwards.
      const other = await wallet();
      await queued(other);
      await take(other);
      expect(inTime((await store.pendingSends(NETWORK)).expiryMs)).toBe(true);
      await quoteRanOut();
      expect((await store.pendingSends(NETWORK)).expiryMs).toBeNull();
    });
  });

  describe('the recovery', () => {
    it('takes the nonce back with the cancellation, from one hour after a hand-over without a known outcome', async () => {
      const own = await wallet();
      const paid = await queued(own);
      await own.handovers.handedOver(await take(own), { kind: 'unknown', error: 'timeout' }, MINUTE);
      const replace = (kind: 'speedUp' | 'cancel') =>
        own.payments.replace(own.account, NETWORK, paid.prepareId, kind, 'normal');
      expect(await codeOf(replace('cancel'))).toBe('PaymentNotCancellable');
      expect(await codeOf(replace('speedUp'))).toBe('SpeedUpNotPossible');

      await source.query(
        `UPDATE "evm_outgoing_transaction" SET "handover_sent_at" = now() - interval '61 minutes',
           "handover_until" = now() - interval '60 minutes'`,
      );
      expect(await own.payments.payment(own.account, NETWORK, paid.prepareId)).toMatchObject({
        state: 'queued',
        speedUp: { possible: false, reason: 'SpeedUpNotPossible' },
        cancel: { possible: true },
      });
      expect(await codeOf(replace('speedUp'))).toBe('SpeedUpNotPossible');
      const { prepareId } = await replace('cancel');
      await own.estimates.run();
      const cancel = await own.payments.payment(own.account, NETWORK, prepareId);
      expect(cancel.signing.transaction.nonce).toBe(paid.prepared.signing.transaction.nonce);
      const raw = signPayment(own.key, cancel);
      await own.payments.submit(own.account, NETWORK, { prepareId, transaction: raw }, 'session');
      // The cancellation names the payment of the link it takes back, as the payment itself does.
      expect(cancel.openCryptoPayId).toBe(paid.id);
      expect(
        (await own.payments.outgoing(own.account, NETWORK)).map((each) => [each.prepareId, each.openCryptoPayId]),
      ).toEqual(
        expect.arrayContaining([
          [paid.prepareId, paid.id],
          [prepareId, paid.id],
        ]),
      );
      // The cancellation is an ordinary version: the broadcaster sends it, and only it.
      expect(await row({ prepareId })).toMatchObject({ handover_until: null, open_crypto_pay_id: null });
      await makeDue();
      expect(await own.handovers.take([NETWORK], MINUTE)).toBeUndefined();
      await own.broadcast.run();
      expect(own.chain.pending(decodeTransaction(raw).hash)).toBeDefined();
      expect(own.chain.pending(paid.hash)).toBeUndefined();

      own.chain.mine(1);
      await own.round();
      await own.mine(EVM_NETWORKS[NETWORK].confirmations);
      expect(await row({ prepareId })).toMatchObject({ status: 'confirmed' });
      expect(await row(paid)).toMatchObject({ status: 'replaced', sends: 0 });
    });

    /** The follower looks for every payment now, on the head there is. */
    const look = async (own: Wallet) => {
      await source.query(
        `UPDATE "evm_outgoing_transaction" SET "next_look_at" = now() - interval '1 second'
         WHERE "next_look_at" IS NOT NULL`,
      );
      await own.broadcast.follow();
    };

    // The provider answers the hash also where its own broadcast failed without a definite refusal.
    it('takes the nonce back one hour after no node showed what the provider accepted, and queues nothing behind it', async () => {
      const own = await wallet();
      const paid = await queued(own);
      await own.handovers.handedOver(await take(own), { kind: 'accepted' }, MINUTE);
      const cancelled = () => own.payments.replace(own.account, NETWORK, paid.prepareId, 'cancel', 'normal');
      const transfer = { assetId: ASSET, recipient: TO, amount: '1000', fee: 'normal' as const };
      expect(await row(paid)).toMatchObject({ status: 'broadcast', handover_unseen_since: null });
      expect(await codeOf(cancelled())).toBe('PaymentNotCancellable');
      // No later payment takes the next nonce and waits behind the gap.
      expect(await codeOf(own.payments.prepareTransfer(own.account, NETWORK, transfer))).toBe('PaymentUnresolved');

      // The follower finds it at no node: that is noted with its time, and nothing is sent.
      await look(own);
      const first = await row(paid);
      expect(first).toMatchObject({ status: 'broadcast', handover_unseen_since: expect.any(Date), sends: 0 });
      expect(first.next_attempt_at).toBeNull();
      expect(own.chain.pending(paid.hash)).toBeUndefined();
      // Every further look that finds the same keeps the time of the first one.
      await look(own);
      expect((await row(paid)).handover_unseen_since).toEqual(first.handover_unseen_since);
      expect(await codeOf(cancelled())).toBe('PaymentNotCancellable');
      expect(await codeOf(own.payments.prepareTransfer(own.account, NETWORK, transfer))).toBe('PaymentUnresolved');

      // An hour of that, long before the 14 days of a payment a node shows.
      await source.query(
        `UPDATE "evm_outgoing_transaction" SET "handover_unseen_since" = now() - interval '61 minutes'
         WHERE "prepare_id" = $1`,
        [paid.prepareId],
      );
      expect(await own.payments.payment(own.account, NETWORK, paid.prepareId)).toMatchObject({
        state: 'broadcast',
        speedUp: { possible: false, reason: 'SpeedUpNotPossible' },
        cancel: { possible: true },
      });
      const { prepareId } = await cancelled();
      await own.estimates.run();
      const cancel = await own.payments.payment(own.account, NETWORK, prepareId);
      expect(cancel.signing.transaction.nonce).toBe(paid.prepared.signing.transaction.nonce);
      const raw = signPayment(own.key, cancel);
      await own.payments.submit(own.account, NETWORK, { prepareId, transaction: raw }, 'session');
      await makeDue();
      await own.broadcast.run();
      // Only the cancellation goes to a node, never the payment of the provider.
      expect(own.chain.pending(decodeTransaction(raw).hash)).toBeDefined();
      expect(own.chain.pending(paid.hash)).toBeUndefined();

      own.chain.mine(1);
      await own.round();
      await own.mine(EVM_NETWORKS[NETWORK].confirmations);
      expect(await row({ prepareId })).toMatchObject({ status: 'confirmed' });
      expect(await row(paid)).toMatchObject({ status: 'replaced', sends: 0, handover_unseen_since: null });
      // The nonce is used for good, and the account pays again with the next one.
      own.chain.mine(1);
      await own.round();
      const next = await ordinary(own);
      expect(next.signing.transaction.nonce).toBe(paid.prepared.signing.transaction.nonce + 1);
    });

    it('starts that hour anew whenever a node shows the transaction or a block had it', async () => {
      const own = await wallet();
      const paid = await queued(own);
      await own.handovers.handedOver(await take(own), { kind: 'accepted' }, MINUTE);
      await look(own);
      expect(await row(paid)).toMatchObject({ handover_unseen_since: expect.any(Date) });

      // The provider publishes it after all: the next look ends the note, whatever its age.
      await source.query(`UPDATE "evm_outgoing_transaction" SET "handover_unseen_since" = now() - interval '2 hours'`);
      await own.real.broadcast(paid.raw, async () => true);
      await look(own);
      expect(await row(paid)).toMatchObject({ status: 'broadcast', handover_unseen_since: null, sends: 0 });
      expect(await codeOf(own.payments.replace(own.account, NETWORK, paid.prepareId, 'cancel', 'normal'))).toBe(
        'PaymentNotCancellable',
      );

      // The note is written with the role of the sync service, and only a change of it.
      const store = new EvmPaymentSyncStore(limited);
      const sent = await outgoing(paid);
      await store.noteHandoverLook(sent, true);
      const noted = await row(paid);
      expect(noted.handover_unseen_since).toEqual(expect.any(Date));
      await store.noteHandoverLook(sent, true);
      expect(await row(paid)).toEqual(noted);

      // A block answers it, and a reorganization that takes the block back starts the time anew.
      own.chain.mine(1);
      await makeDue();
      await own.round();
      const mined = await row(paid);
      expect(mined.height).not.toBeNull();
      expect(mined.handover_unseen_since).toBeNull();
      await store.noteHandoverLook(sent, true);
      expect((await row(paid)).handover_unseen_since).toBeNull();
      await db.transaction((tx) => rollBackPayments(tx, NETWORK, 0));
      expect(await row(paid)).toMatchObject({ status: 'broadcast', height: null, handover_unseen_since: null });
    });

    it('notes nothing of a payment this service sends itself', async () => {
      const own = await wallet();
      const usual = await ordinary(own);
      await own.payments.submit(
        own.account,
        NETWORK,
        { prepareId: usual.prepareId, transaction: signPayment(own.key, usual) },
        'session',
      );
      await own.broadcast.run();
      expect(await row(usual)).toMatchObject({ status: 'broadcast', handover_until: null });
      await new EvmPaymentSyncStore(limited).noteHandoverLook(await outgoing(usual), true);
      expect(await row(usual)).toMatchObject({ handover_unseen_since: null });
    });
  });

  // Last: it changes the schema and puts it back.
  describe('the migration', () => {
    async function asRole(role: string, sql: string): Promise<string> {
      const runner = source.createQueryRunner();
      await runner.startTransaction();
      try {
        await runner.query(`SET LOCAL ROLE "${role}"`);
        await runner.query(sql);
        return 'ok';
      } catch (error) {
        return (error as Error).message;
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    }

    const columns = async (): Promise<string[]> =>
      (
        await source.query(
          `SELECT "table_name" || '.' || "column_name" AS "name" FROM information_schema.columns
           WHERE "table_schema" = 'public' AND "table_name" IN ('evm_prepared_payment', 'evm_outgoing_transaction')
             AND ("column_name" LIKE 'handover%' OR "column_name" = 'open_crypto_pay_id')`,
        )
      )
        .map(({ name }: { name: string }) => name)
        .sort();

    const named = async (catalog: string, column: string): Promise<string[]> =>
      (
        await source.query(
          `SELECT "${column}" AS "name" FROM ${catalog}
           WHERE "${column}" LIKE '%evm_%handover%' OR "${column}" LIKE '%evm_%open_crypto_pay'`,
        )
      )
        .map(({ name }: { name: string }) => name)
        .sort();

    it('lets the sync service write the hand-over of a row and nothing else of it, and the endpoints none of it', async () => {
      const own = await wallet();
      await queued(own);
      const denied = expect.stringContaining('permission denied');
      const handover = OPEN_CRYPTO_PAY_EVM_SYNC_UPDATE.map((column) => `"${column}" = "${column}"`).join(', ');
      const cases: [string, unknown, unknown][] = [
        [`UPDATE "evm_outgoing_transaction" SET ${handover}`, denied, 'ok'],
        [`UPDATE "evm_outgoing_transaction" SET "handover_until" = NULL`, denied, denied],
        [`UPDATE "evm_outgoing_transaction" SET "open_crypto_pay_id" = NULL`, denied, denied],
        [`UPDATE "evm_prepared_payment" SET "handover_until" = NULL`, denied, denied],
        [`UPDATE "evm_prepared_payment" SET "open_crypto_pay_id" = NULL`, denied, denied],
      ];
      for (const [sql, api, sync] of cases) {
        expect([sql, await asRole(API_ROLE, sql), await asRole(SYNC_ROLE, sql)]).toEqual([sql, api, sync]);
      }
    });

    it('allows a hand-over only on a row a provider broadcasts', async () => {
      const own = await wallet();
      const usual = await ordinary(own);
      await own.payments.submit(
        own.account,
        NETWORK,
        { prepareId: usual.prepareId, transaction: signPayment(own.key, usual) },
        'session',
      );
      const owner = (await source.query(`SELECT current_user AS "name"`))[0].name as string;
      const refused = (constraint: string) => expect.stringContaining(constraint);
      for (const column of ['handover_sent_at', 'handover_attempt_at', 'handover_unseen_since']) {
        expect(await asRole(owner, `UPDATE "evm_outgoing_transaction" SET "${column}" = now()`)).toEqual(
          refused(`CHK_evm_outgoing_transaction_${column}`),
        );
      }
      expect(await asRole(owner, `UPDATE "evm_outgoing_transaction" SET "handover_attempts" = -1`)).toEqual(
        refused('violates check constraint'),
      );
      expect(await named('pg_constraint', 'conname')).toEqual([
        'CHK_evm_outgoing_transaction_handover_attempt_at',
        'CHK_evm_outgoing_transaction_handover_sent_at',
        'CHK_evm_outgoing_transaction_handover_unseen_since',
        'CHK_evm_outgoing_transaction_handover_until',
        'CHK_evm_prepared_payment_handover_until',
        'FK_evm_outgoing_transaction_open_crypto_pay',
        'FK_evm_prepared_payment_open_crypto_pay',
        'evm_outgoing_transaction_handover_attempts_check',
      ]);
      expect(await named('pg_indexes', 'indexname')).toEqual([
        'IDX_evm_outgoing_transaction_handover',
        'IDX_evm_outgoing_transaction_open_crypto_pay',
        'IDX_evm_prepared_payment_open_crypto_pay',
      ]);
    });

    it('refuses its rollback while a provider may hold a transaction, and can be undone and run again without one', async () => {
      const own = await wallet();
      const other = await wallet();
      const paid = await queued(own);
      const unsigned = await signed(other);
      const runner: QueryRunner = source.createQueryRunner();
      const migration = new OpenCryptoPayEvm1799583000000();
      const inTransaction = async (work: () => Promise<void>) => {
        await runner.startTransaction();
        try {
          await work();
          await runner.commitTransaction();
        } catch (error) {
          await runner.rollbackTransaction();
          throw error;
        }
      };
      try {
        expect(await columns()).toEqual(NEW_COLUMNS);
        // Queued for the provider, then handed over, then refused after a hand-over: each could still be broadcast.
        await expect(inTransaction(() => migration.down(runner))).rejects.toThrow('cannot be removed');
        await own.handovers.handedOver(await take(own), { kind: 'accepted' }, MINUTE);
        await expect(inTransaction(() => migration.down(runner))).rejects.toThrow('cannot be removed');
        expect(await columns()).toEqual(NEW_COLUMNS);

        // Only a row nobody ever had can go.
        await source.query(`TRUNCATE "evm_outgoing_transaction"`);
        const never = await queued(await wallet());
        await quoteRanOut();
        expect(await new EvmPaymentSyncStore(limited).expireHandovers(NETWORK)).toBe(1);
        expect(await row(never)).toMatchObject({ status: 'rejected', handover_sent_at: null });
        await inTransaction(() => migration.down(runner));
        expect(await columns()).toEqual([]);
        expect(await named('pg_constraint', 'conname')).toEqual([]);
        expect(await named('pg_indexes', 'indexname')).toEqual([]);
        // What was prepared for a provider and not submitted must not become a payment this service broadcasts.
        const [{ isOver }] = await source.query(
          `SELECT "expires_at" <= now() AS "isOver" FROM "evm_prepared_payment" WHERE "id" = $1`,
          [unsigned.prepareId],
        );
        expect(isOver).toBe(true);
        // The sync role lost the grant with the columns and gets it back.
        await inTransaction(() => migration.up(runner));
        expect(await columns()).toEqual(NEW_COLUMNS);
        expect(await row(never)).toMatchObject({ handover_until: null, handover_attempts: 0 });
        expect(await row(paid)).toBeUndefined();
      } finally {
        await runner.release();
      }
    });
  });
});
