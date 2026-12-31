import { Pool } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { SparkStore } from '../../src/spark/spark.store';
import { SyncDatabase } from '../../src/sync/database';
import { SignBridge, SignRequestStore } from '../../src/sync/spark/sign-bridge';
import { SparkChainService } from '../../src/sync/spark/spark-chain-service';
import { SparkSyncStore } from '../../src/sync/spark/spark-store';
import type { SparkSdkLoader } from '../../src/sync/spark/sdk-port';
import { SparkWallets, toStoredPayment } from '../../src/sync/spark/spark-wallets';
import { pollUntil } from '../support/poll';
import { freshSchema, testDatabaseUrl } from './support/database';
import { MemoryLogger } from './support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000b2';
const IDENTITY = `02${'ab'.repeat(32)}`;

/** A connection of its own that runs every statement as `role`. */
async function connectAs(role: string): Promise<SyncDatabase> {
  const db = new SyncDatabase(new Pool({ connectionString: testDatabaseUrl(), max: 1 }));
  await db.query(`SET ROLE "${role}"`);
  return db;
}

/**
 * The statements of the Spark part of the sync service, run as `wallet_sync` against the migrated schema: the grants of
 * migration 1798200000000-SparkWallet are enough for them (1799380000000-SparkSendRenew gives the sync service none), they are refused what the endpoints own, and the rows they
 * write are the ones the endpoints (`wallet_api`, SparkStore) read and answer.
 */
describe('Spark sync statements as wallet_sync (step S2)', () => {
  let owner: DataSource;
  let db: SyncDatabase;
  let api: SyncDatabase;
  let store: SparkSyncStore;
  let signRequests: SignRequestStore;

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1), ($2)', [ACCOUNT, OTHER]);
    db = await connectAs(SYNC_ROLE);
    api = await connectAs(API_ROLE);
    store = new SparkSyncStore(db);
    signRequests = new SignRequestStore(db);
  });

  afterAll(async () => {
    await db?.close();
    await api?.close();
    await owner?.destroy();
  });

  it('reads only live sessions', async () => {
    await owner.query(
      `INSERT INTO spark_session (wallet_account_id, identity_public_key, last_seen_at) VALUES ($1, $2, now())`,
      [ACCOUNT, IDENTITY],
    );
    expect(await store.liveSessions(60)).toEqual([{ accountId: ACCOUNT, identityPublicKey: IDENTITY }]);
    await owner.query(`UPDATE spark_session SET last_seen_at = now() - interval '2 minutes'`);
    expect(await store.liveSessions(60)).toEqual([]);
    await owner.query(`UPDATE spark_session SET last_seen_at = now(), ended_at = now()`);
    expect(await store.liveSessions(60)).toEqual([]);
  });

  it('may not write what the endpoints own', async () => {
    // Each statement in its own rolled-back transaction as wallet_sync: a failed statement would cost the pool of `db`
    // its connection, and with it the role.
    const refused = async (sql: string) => {
      const runner = owner.createQueryRunner();
      await runner.startTransaction();
      try {
        await runner.query(`SET LOCAL ROLE "${SYNC_ROLE}"`);
        await expect(runner.query(sql)).rejects.toThrow('permission denied');
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    };
    await refused(`UPDATE spark_session SET ended_at = now()`);
    await refused(`UPDATE spark_sign_request SET answer = '{}'`);
    await refused(`UPDATE spark_sign_request SET refusal_code = 'x'`);
    await refused(`UPDATE spark_send_request SET signature = '{}'`);
    await refused(`INSERT INTO spark_send_request (wallet_account_id, destination) VALUES ('${ACCOUNT}', 'x')`);
    await refused(`INSERT INTO spark_sign_request (wallet_account_id, job, signer, method, request, expires_at, status)
      VALUES ('${ACCOUNT}', 'session', 'spark', 'm', '{}', now(), 'answered')`);
  });

  it('writes the wallet state and keeps the last balance when a state has none', async () => {
    await store.setWalletState(ACCOUNT, { status: 'connecting' });
    await store.setWalletState(ACCOUNT, { status: 'ready', balanceSats: 2500 });
    await store.setWalletState(ACCOUNT, { status: 'failed', errorCode: 'signer-timeout' });
    const [row] = await owner.query(`SELECT status, error_code, balance_sats, synced_at FROM spark_wallet_state`);
    expect(row).toMatchObject({ status: 'failed', error_code: 'signer-timeout', balance_sats: '2500' });
    expect(row.synced_at).toBeInstanceOf(Date);
  });

  it('upserts payments (a pending one completes) and knows which are stored as final', async () => {
    const payment = {
      id: 'p1',
      direction: 'send' as const,
      method: 'spark',
      status: 'pending' as const,
      amountSats: 1000,
      feeSats: 0,
      paidAt: new Date(),
      details: { type: 'spark' },
    };
    await store.upsertPayments(ACCOUNT, [payment]);
    expect(await store.finalPaymentIds(ACCOUNT, ['p1', 'p2'])).toEqual(new Set());
    await store.upsertPayments(ACCOUNT, [{ ...payment, status: 'completed', feeSats: 2 }]);
    expect(await owner.query(`SELECT id, status, fee_sats FROM spark_payment`)).toEqual([
      { id: 'p1', status: 'completed', fee_sats: '2' },
    ]);
    expect(await store.finalPaymentIds(ACCOUNT, ['p1', 'p2'])).toEqual(new Set(['p1']));
    expect(await store.finalPaymentIds(OTHER, ['p1'])).toEqual(new Set());
  });

  it('answers whether an upsert stored a new payment or changed the status, the fee or the details of a stored one', async () => {
    const payment = {
      id: 'changes',
      direction: 'send' as const,
      method: 'lightning',
      status: 'pending' as const,
      amountSats: 1000,
      feeSats: 0,
      paidAt: new Date(),
      details: { type: 'lightning', invoice: 'lnbc1' },
    };
    const final = { ...payment, status: 'completed' as const };
    const withFee = { ...final, feeSats: 2 };
    const described = { ...withFee, details: { ...payment.details, description: 'tea' } };
    // Each changed payment with whether it is new or changed its status.
    for (const [version, moved] of [
      [payment, true],
      [final, true],
      [withFee, false],
      [described, false],
    ] as const) {
      expect(await store.upsertPayments(ACCOUNT, [version])).toEqual(new Map([['changes', moved]]));
      expect(await store.upsertPayments(ACCOUNT, [version])).toEqual(new Map());
    }
    // The order of the details means nothing.
    const reordered = { description: 'tea', invoice: 'lnbc1', type: 'lightning' };
    expect(await store.upsertPayments(ACCOUNT, [{ ...described, details: reordered }])).toEqual(new Map());
    // Only the new payment among stored ones; the same id of another account is a payment of its own.
    expect(await store.upsertPayments(ACCOUNT, [described, { ...payment, id: 'another' }, described])).toEqual(
      new Map([['another', true]]),
    );
    expect(await store.upsertPayments(OTHER, [described])).toEqual(new Map([['changes', true]]));
    expect(await store.upsertPayments(ACCOUNT, [])).toEqual(new Map());
    await owner.query(`DELETE FROM spark_payment WHERE id IN ('changes', 'another')`);
  });

  it('answers the receive requests of open wallets only, and fails one that found no session in time', async () => {
    const [ready] = await owner.query(
      `INSERT INTO spark_receive_request (wallet_account_id, method, amount_sats) VALUES ($1, 'bolt11', 1000) RETURNING id`,
      [ACCOUNT],
    );
    const [late] = await owner.query(
      `INSERT INTO spark_receive_request (wallet_account_id, method, created_at)
       VALUES ($1, 'sparkAddress', now() - interval '1 hour') RETURNING id`,
      [ACCOUNT],
    );
    await owner.query(`INSERT INTO spark_receive_request (wallet_account_id, method) VALUES ($1, 'sparkAddress')`, [
      OTHER,
    ]);
    expect((await store.openReceives([ACCOUNT])).map((request) => request.id)).toEqual([late.id, ready.id]);
    expect(await store.openReceives([])).toEqual([]);
    await store.finishReceive(ready.id, { paymentRequest: 'lnbc1' });
    await store.expireRequests(600_000);
    expect(
      await owner.query(
        `SELECT id, status, payment_request, error_code FROM spark_receive_request
         WHERE wallet_account_id = $1 ORDER BY created_at`,
        [ACCOUNT],
      ),
    ).toEqual([
      { id: late.id, status: 'failed', payment_request: null, error_code: 'no-session' },
      { id: ready.id, status: 'ready', payment_request: 'lnbc1', error_code: null },
    ]);
  });

  it('stores an incoming Lightning payment so that the endpoints find it for its receive request', async () => {
    const endpoints = new SparkStore(api);
    const account = '00000000-0000-4000-8000-0000000000c5';
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
    const created = await endpoints.createReceive(
      account,
      { method: 'bolt11', amountSats: 1000, description: 'tea', fiat: null },
      10,
    );
    const id = created?.id as string;
    // The invoice the SDK made for the request, as the sync service stores it.
    await store.finishReceive(id, { paymentRequest: 'lnbc10u1invoiceofthesdk' });
    expect(await endpoints.receive(account, id)).toMatchObject({ status: 'ready', paidAt: null, paymentId: null });
    // The payment as the SDK lists it once the invoice is paid: its details name the invoice, and that is kept.
    const paid = {
      id: 'payment-in',
      paymentType: 'receive' as const,
      status: 'pending' as const,
      amount: 1000n,
      fees: 0n,
      timestamp: 1_797_000_000,
      method: 'lightning',
      details: {
        type: 'lightning',
        description: 'tea',
        invoice: 'lnbc10u1invoiceofthesdk',
        destinationPubkey: 'dd',
        htlcDetails: { paymentHash: 'hh', preimage: 'SECRET' },
      },
    };
    await store.upsertPayments(account, [toStoredPayment(paid)]);
    expect(await endpoints.receive(account, id)).toMatchObject({ paidAt: null, paymentId: null });
    await store.upsertPayments(account, [toStoredPayment({ ...paid, status: 'completed' })]);
    expect(await endpoints.receive(account, id)).toMatchObject({
      status: 'ready',
      paymentRequest: 'lnbc10u1invoiceofthesdk',
      paidAt: new Date(1_797_000_000_000),
      paymentId: 'payment-in',
    });
  });

  it('prepares sends, publishes each signed one once, and settles or expires the rest', async () => {
    const insert = async (
      status: string,
      expires: string | null,
      account = ACCOUNT,
      destination = 'x',
      paymentId: string | null = null,
    ) =>
      (
        await owner.query(
          `INSERT INTO spark_send_request
             (wallet_account_id, destination, status, signature, payment_id, prepared_at, expires_at)
           VALUES ($1, $2, $3, '{"type":"transfer"}', $4, now() - interval '1 minute', ${expires ?? 'NULL'})
           RETURNING id`,
          [account, destination, status, paymentId],
        )
      )[0].id as string;
    const soon = `now() + interval '1 minute'`;
    const past = `now() - interval '1 second'`;
    const requested = await insert('requested', null);
    const signed = await insert('signed', soon);
    const lateSigned = await insert('signed', past);
    const stale = await insert('prepared', past);
    const failing = await insert('requested', null);
    await insert('requested', null, OTHER);

    const open = await store.openSends([ACCOUNT]);
    expect(open.map((send) => [send.id, send.status])).toEqual([
      [requested, 'requested'],
      [signed, 'signed'],
      [failing, 'requested'],
    ]);
    expect(open[1].signature).toEqual({ type: 'transfer' });

    await store.prepareSend(requested, {
      package: { type: 'transfer' },
      signContext: { purpose: 'send', leaves: [] },
      amountSat: 1000,
      feeSat: 3,
      target: null,
      paymentId: 'transfer-1',
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await store.claimPublish(signed)).toBe(true);
    expect(await store.claimPublish(signed)).toBe(false);
    expect(await store.claimPublish(lateSigned)).toBe(false);
    await store.publishedSend(signed, 'p-sent');
    await store.failSend(failing, 'invalid-destination');
    await store.expireRequests(600_000);
    // Only the package prepared now and an unexpired signed one may still be signed or published: the others were
    // published, failed, expired or refused.
    const refused = await insert('refused', soon);
    const stillSigned = await insert('signed', soon);
    expect(await store.pendingPackages([requested, signed, lateSigned, stale, failing, refused, stillSigned])).toEqual(
      new Set([requested, stillSigned]),
    );
    await owner.query(`DELETE FROM spark_send_request WHERE id = ANY($1::uuid[])`, [[refused, stillSigned]]);

    const rows = async () =>
      Object.fromEntries(
        (await owner.query(`SELECT id, status, amount_sat, payment_id, error_code FROM spark_send_request`)).map(
          (row: { id: string }) => [row.id, row],
        ),
      );
    let byId = await rows();
    expect(byId[requested]).toMatchObject({ status: 'prepared', amount_sat: '1000', payment_id: 'transfer-1' });
    expect(byId[signed]).toMatchObject({ status: 'published', payment_id: 'p-sent' });
    expect(byId[lateSigned]).toMatchObject({ status: 'expired' });
    expect(byId[stale]).toMatchObject({ status: 'expired' });
    expect(byId[failing]).toMatchObject({ status: 'failed', error_code: 'invalid-destination' });

    // Publishes without an answer and one interrupted by a stop; a claimed send is never failed directly.
    const lost = await insert('publishing', soon, ACCOUNT, 'x', 'transfer-lost');
    const interrupted = await insert('publishing', soon, ACCOUNT, 'lnbc1invoice', 'transfer-ln');
    const notSent = await insert('publishing', soon, ACCOUNT, 'x', 'transfer-not-sent');
    await store.failSend(notSent, 'insufficient-funds');
    await store.unknownSend(lost, 'unknown');
    await store.unknownSend(notSent, 'insufficient-funds');
    await store.interruptedPublishes(ACCOUNT);
    byId = await rows();
    expect(byId[lost]).toMatchObject({ status: 'unknown', error_code: 'unknown' });
    expect(byId[interrupted]).toMatchObject({ status: 'unknown', error_code: 'publish-interrupted' });
    expect(byId[notSent]).toMatchObject({ status: 'unknown', error_code: 'insufficient-funds' });

    // Settled from the payments: by transfer id, or for Lightning by the invoice; neither a receive nor a payment of
    // another account settles a send. A pending or completed payment means sent, a failed one means not sent.
    // A payment of the same invoice from before the send was prepared belongs to an earlier send and never counts.
    const stored = (
      id: string,
      direction: 'send' | 'receive',
      status: 'pending' | 'completed' | 'failed',
      invoice?: string,
      paidAt = new Date(),
    ) => ({
      id,
      direction,
      method: 'spark',
      status,
      amountSats: 1,
      feeSats: 0,
      paidAt,
      details: invoice ? { type: 'lightning', invoice } : { type: 'spark' },
    });
    const anHourAgo = new Date(Date.now() - 3_600_000);
    await store.upsertPayments(OTHER, [stored('transfer-lost', 'send', 'completed')]);
    await store.upsertPayments(ACCOUNT, [
      stored('ln-in', 'receive', 'completed', 'lnbc1invoice'),
      stored('ln-old-failed', 'send', 'failed', 'lnbc1invoice', anHourAgo),
      stored('ln-old-sent', 'send', 'completed', 'lnbc1invoice', anHourAgo),
    ]);
    await store.settleSends(ACCOUNT);
    byId = await rows();
    expect(byId[lost]).toMatchObject({ status: 'unknown' });
    expect(byId[interrupted]).toMatchObject({ status: 'unknown' });
    await store.upsertPayments(ACCOUNT, [
      stored('transfer-lost', 'send', 'completed'),
      stored('ln-1', 'send', 'pending', 'lnbc1invoice'),
      stored('transfer-not-sent', 'send', 'failed'),
    ]);
    await store.settleSends(ACCOUNT);
    byId = await rows();
    expect(byId[lost]).toMatchObject({ status: 'published', payment_id: 'transfer-lost', error_code: null });
    expect(byId[interrupted]).toMatchObject({ status: 'published', payment_id: 'ln-1' });
    expect(byId[notSent]).toMatchObject({ status: 'failed', error_code: 'payment-failed' });
    expect(await store.pendingPayments(ACCOUNT)).toEqual(
      new Map([['ln-1', { paidAt: expect.any(Number), announced: false }]]),
    );

    // Open until the payment is final; a send whose publish runs or has an unknown outcome is open as well.
    expect(await store.unsettled(ACCOUNT)).toBe(true);
    await store.upsertPayments(ACCOUNT, [stored('ln-1', 'send', 'completed', 'lnbc1invoice')]);
    expect(await store.unsettled(ACCOUNT)).toBe(false);
    const uncertain = await insert('publishing', soon, ACCOUNT, 'x', 'transfer-open');
    expect(await store.unsettled(ACCOUNT)).toBe(true);
    await store.unknownSend(uncertain, 'unknown');
    expect(await store.unsettled(ACCOUNT)).toBe(true);
    await owner.query(`DELETE FROM spark_send_request WHERE id = $1`, [uncertain]);
    expect(await store.unsettled(ACCOUNT)).toBe(false);
  });

  it('takes a send the device renewed up again, and publishes it once, only after a new signature', async () => {
    const endpoints = new SparkStore(api);
    const account = '00000000-0000-4000-8000-0000000000c3';
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
    const created = await endpoints.createSend(
      account,
      { destination: 'lnbc1renewed', amountSats: null, clientRequestId: null, fiat: null },
      10,
    );
    const id = created?.row.id as string;
    const prepared = (paymentId: string, expiresAt: Date) => ({
      package: { type: 'transfer', prepareTransfer: { transferId: paymentId } },
      signContext: { purpose: 'send', leaves: [] },
      amountSat: 1000,
      feeSat: 3,
      target: null,
      paymentId,
      expiresAt,
    });
    const row = async () =>
      (
        await owner.query(
          `SELECT status, package -> 'prepareTransfer' ->> 'transferId' AS transfer, payment_id, signature, signed_at,
                  expires_at FROM spark_send_request WHERE id = $1`,
          [id],
        )
      )[0];

    // The first package runs out unsigned; the sync service may or may not have set the send expired by then.
    await store.prepareSend(id, prepared('transfer-old', new Date(Date.now() - 1000)));
    expect(await store.openSends([account])).toEqual([]);
    expect(await store.claimPublish(id)).toBe(false);
    await store.expireRequests(600_000);
    expect(await row()).toMatchObject({ status: 'expired', transfer: 'transfer-old' });

    // The device renews it (the endpoint's own statement, as wallet_api): requested again, the old package gone.
    expect(await endpoints.renewSend(account, id, 10)).toBe(true);
    expect(await row()).toEqual({
      status: 'requested',
      transfer: null,
      payment_id: null,
      signature: null,
      signed_at: null,
      expires_at: null,
    });
    expect(await store.pendingPackages([id])).toEqual(new Set());
    expect(await store.openSends([account])).toEqual([
      {
        id,
        accountId: account,
        destination: 'lnbc1renewed',
        amountSats: null,
        status: 'requested',
        package: null,
        signature: null,
        // Counted from the renewal (`requested_at`), for the step log only.
        readyAgoMs: expect.any(Number),
      },
    ]);
    // Nothing of the old package can be published: there is no signature and nothing to claim.
    expect(await store.claimPublish(id)).toBe(false);

    // Prepared again with a new package; the device signs that one, and it is claimed for its one publish.
    await store.prepareSend(id, prepared('transfer-new', new Date(Date.now() + 60_000)));
    expect(await store.pendingPackages([id])).toEqual(new Set([id]));
    expect(await store.claimPublish(id)).toBe(false);
    expect(await endpoints.signSend(account, id, { type: 'transfer', signed: 'new' })).toBe(true);
    // The request lies a day before the signature, so an age read from the wrong column would show.
    await owner.query(`UPDATE spark_send_request SET requested_at = signed_at - interval '1 day' WHERE id = $1`, [id]);
    const [signed] = await store.openSends([account]);
    expect(signed).toMatchObject({
      id,
      status: 'signed',
      package: { prepareTransfer: { transferId: 'transfer-new' } },
      signature: { signed: 'new' },
    });
    // How long ago the signature was stored (`signed_at`), by the database's clock, for the step log only.
    // No time bound: it is at most the age of `signed_at` read after it, which a slow run only makes larger.
    const [{ age }] = await owner.query(
      `SELECT round(extract(epoch FROM now() - signed_at) * 1000)::bigint AS age FROM spark_send_request WHERE id = $1`,
      [id],
    );
    expect(signed.readyAgoMs).toBeGreaterThanOrEqual(0);
    expect(signed.readyAgoMs).toBeLessThanOrEqual(Number(age));
    // Signed: the device can no longer renew it, so the package it signed is the one that is published.
    expect(await endpoints.renewSend(account, id, 10)).toBe(false);
    expect(await store.claimPublish(id)).toBe(true);
    expect(await store.claimPublish(id)).toBe(false);
    expect(await endpoints.renewSend(account, id, 10)).toBe(false);
    await store.publishedSend(id, 'transfer-new');
    expect(await endpoints.renewSend(account, id, 10)).toBe(false);
    expect(await row()).toMatchObject({ status: 'published', transfer: 'transfer-new', payment_id: 'transfer-new' });
    // No statement of the sync service brings a send back to requested either (in a transaction of its own that is
    // rolled back: a failed statement would cost the pool of `db` its connection, and with it the role).
    const runner = owner.createQueryRunner();
    await runner.startTransaction();
    try {
      await runner.query(`SET LOCAL ROLE "${SYNC_ROLE}"`);
      await expect(
        runner.query(`UPDATE spark_send_request SET status = 'requested' WHERE id = $1`, [id]),
      ).rejects.toThrow('only a prepared or expired send without a signature is renewed');
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('swaps the leaves of a send only after the device stored the confirmation, once, and may not confirm itself', async () => {
    const account = '00000000-0000-4000-8000-0000000005d4';
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
    const endpoints = new SparkStore(api);
    const created = await endpoints.createSend(
      account,
      { destination: 'spark1swap', amountSats: 1000, clientRequestId: null, fiat: null },
      10,
    );
    const id = (created as { row: { id: string } }).row.id;
    const row = async () =>
      (
        await owner.query(
          `SELECT status, package, sign_context, swap_sats, amount_sat, fee_sat, confirmed_at, swap_started_at, error_code
           FROM spark_send_request WHERE id = $1`,
          [id],
        )
      )[0];
    const soon = () => new Date(Date.now() + 60_000);

    // Prepared for its swap: amount, fee and the value to swap, no package. Not among the work, and nothing to take.
    await store.prepareSwap(id, {
      amountSat: 1000,
      feeSat: 3,
      swapSats: 1100,
      swapPackage: { type: 'swap', leaves: ['mid', 'big'] },
      expiresAt: soon(),
    });
    expect(await row()).toMatchObject({ status: 'prepared', package: null, swap_sats: '1100', amount_sat: '1000' });
    expect(await store.openSends([account])).toEqual([]);
    expect(await store.claimSwap(id)).toBeUndefined();
    // The endpoints answer what the user confirms, and take no signature for a send without a package.
    expect(await endpoints.send(account, id)).toMatchObject({ swapSats: 1100, confirmedAt: null, package: null });
    expect(await endpoints.signSend(account, id, { type: 'transfer' })).toBe(false);

    // The device stores the confirmation, once; only then the send is work for the sync service.
    expect(await endpoints.confirmSend(OTHER, id)).toBe(false);
    expect(await endpoints.confirmSend(account, id)).toBe(true);
    expect(await endpoints.confirmSend(account, id)).toBe(false);
    expect((await store.openSends([account])).map((send) => [send.id, send.status])).toEqual([[id, 'confirmed']]);

    // The sync service takes the confirmation once, whatever happens afterwards.
    expect(await store.claimSwap(id)).toEqual({
      amountSat: 1000,
      feeSat: 3,
      swapSats: 1100,
      swapPackage: { type: 'swap', leaves: ['mid', 'big'] },
    });
    expect(await store.claimSwap(id)).toBeUndefined();
    expect(await store.openSends([account])).toEqual([]);

    // The package after the swap, with its context: the send is signed like any other from here.
    const context = { purpose: 'send', leaves: [{ leafId: 'a' }] };
    await store.storeSwappedPackage(id, {
      package: { type: 'transfer' },
      signContext: context,
      target: null,
      paymentId: 'transfer-swap',
      expiresAt: soon(),
    });
    expect(await endpoints.send(account, id)).toMatchObject({
      status: 'prepared',
      package: { type: 'transfer' },
      signContext: context,
      swapSats: 1100,
      paymentId: 'transfer-swap',
    });
    // No second package for the same swap, and no second confirmation.
    await store.storeSwappedPackage(id, {
      package: { type: 'other' },
      signContext: {},
      target: null,
      paymentId: 'x',
      expiresAt: soon(),
    });
    expect((await row()).package).toEqual({ type: 'transfer' });
    expect(await endpoints.confirmSend(account, id)).toBe(false);
    expect(await endpoints.signSend(account, id, { type: 'transfer' })).toBe(true);

    // The sync service cannot confirm for the user, and the endpoints cannot write what the sync service decides.
    const refused = async (role: string, sql: string) => {
      const runner = owner.createQueryRunner();
      await runner.startTransaction();
      try {
        await runner.query(`SET LOCAL ROLE "${role}"`);
        await expect(runner.query(sql)).rejects.toThrow('permission denied');
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    };
    await refused(SYNC_ROLE, `UPDATE spark_send_request SET confirmed_at = now()`);
    await refused(API_ROLE, `UPDATE spark_send_request SET swap_started_at = now()`);
    await refused(API_ROLE, `UPDATE spark_send_request SET swap_sats = 1`);
    await refused(API_ROLE, `UPDATE spark_send_request SET sign_context = '{}'`);
  });

  it('offers a confirmed swap anew: the send is prepared again and the device confirms what it shows then', async () => {
    const account = '00000000-0000-4000-8000-0000000005d6';
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
    const endpoints = new SparkStore(api);
    const created = await endpoints.createSend(
      account,
      { destination: 'spark1reoffer', amountSats: 1000, clientRequestId: null, fiat: null },
      10,
    );
    const id = (created as { row: { id: string } }).row.id;
    const row = async () =>
      (
        await owner.query(
          `SELECT status, package, swap_sats, swap_package, amount_sat, fee_sat, confirmed_at, swap_started_at,
             prepared_at, expires_at
           FROM spark_send_request WHERE id = $1`,
          [id],
        )
      )[0];
    const soon = () => new Date(Date.now() + 60_000);
    const offer = (swapSats: number, leaves: string[]) =>
      store.prepareSwap(id, { amountSat: 1000, feeSat: 3, swapSats, swapPackage: { leaves }, expiresAt: soon() });

    await offer(1100, ['mid', 'big']);
    expect(await row()).toMatchObject({ swap_package: { leaves: ['mid', 'big'] }, swap_sats: '1100' });
    // Nothing to offer anew before the confirmation was taken for the swap.
    expect(await store.reofferSwap(id)).toBe(false);
    expect(await endpoints.confirmSend(account, id)).toBe(true);
    expect(await store.claimSwap(id)).toMatchObject({ swapPackage: { leaves: ['mid', 'big'] } });

    // The sync service renews the send itself: package, swap, kept swap and confirmation are gone.
    expect(await store.reofferSwap(id)).toBe(true);
    expect(await row()).toMatchObject({
      status: 'requested',
      package: null,
      swap_sats: null,
      swap_package: null,
      amount_sat: null,
      fee_sat: null,
      confirmed_at: null,
      swap_started_at: null,
      prepared_at: null,
      expires_at: null,
    });
    expect(await store.reofferSwap(id)).toBe(false);
    expect((await store.openSends([account])).map((send) => [send.id, send.status])).toEqual([[id, 'requested']]);

    // Prepared again with the swap of now: the user confirms it, and its confirmation is taken once.
    await offer(1200, ['large']);
    expect(await endpoints.send(account, id)).toMatchObject({ swapSats: 1200, confirmedAt: null });
    expect(await endpoints.confirmSend(account, id)).toBe(true);
    expect(await store.claimSwap(id)).toEqual({
      amountSat: 1000,
      feeSat: 3,
      swapSats: 1200,
      swapPackage: { leaves: ['large'] },
    });

    // A kept swap goes only with a value to swap, and only the sync service writes it.
    await expect(
      owner.query(
        `INSERT INTO spark_send_request (wallet_account_id, destination, swap_package) VALUES ($1, 'x', '{}')`,
        [account],
      ),
    ).rejects.toThrow('CHK_spark_send_request_swap_package');
    const runner = owner.createQueryRunner();
    await runner.startTransaction();
    try {
      await runner.query(`SET LOCAL ROLE "${API_ROLE}"`);
      await expect(runner.query(`UPDATE spark_send_request SET swap_package = '{}'`)).rejects.toThrow(
        'permission denied',
      );
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('fails a send whose swap was taken and never ended, and leaves every other send as it is', async () => {
    const account = '00000000-0000-4000-8000-0000000005d5';
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
    const insert = async (confirmed: boolean, started: boolean, withPackage: boolean, forAccount = account) =>
      (
        await owner.query(
          `INSERT INTO spark_send_request
             (wallet_account_id, destination, status, swap_sats, confirmed_at, swap_started_at, package, expires_at)
           VALUES ($1, 'x', 'prepared', 5, ${confirmed ? 'now()' : 'NULL'}, ${started ? 'now()' : 'NULL'},
                   ${withPackage ? `'{}'` : 'NULL'}, now() + interval '1 minute')
           RETURNING id`,
          [forAccount],
        )
      )[0].id as string;
    const waiting = await insert(false, false, false);
    const confirmed = await insert(true, false, false);
    const interrupted = await insert(true, true, false);
    const swapped = await insert(true, true, true);
    const foreign = await insert(true, true, false, OTHER);
    await store.interruptedSwaps(account);
    const rows = await owner.query(`SELECT id, status, error_code FROM spark_send_request WHERE id = ANY($1::uuid[])`, [
      [waiting, confirmed, interrupted, swapped, foreign],
    ]);
    const byId = new Map(rows.map((entry: { id: string }) => [entry.id, entry]));
    expect(byId.get(interrupted)).toMatchObject({ status: 'failed', error_code: 'swap-interrupted' });
    for (const untouched of [waiting, confirmed, swapped, foreign]) {
      expect(byId.get(untouched)).toMatchObject({ status: 'prepared', error_code: null });
    }
    // A failed send is no work, and its confirmation cannot be taken.
    expect((await store.openSends([account])).map((send) => send.id)).toEqual([confirmed]);
    expect(await store.claimSwap(interrupted)).toBeUndefined();
    // Neither is one that ran out before the swap was taken.
    await owner.query(`UPDATE spark_send_request SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      confirmed,
    ]);
    expect(await store.openSends([account])).toEqual([]);
    expect(await store.claimSwap(confirmed)).toBeUndefined();
  });

  it('counts the request timeout of a renewed send from its renewal', async () => {
    const endpoints = new SparkStore(api);
    const account = '00000000-0000-4000-8000-0000000000c4';
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
    const [old] = await owner.query(
      `INSERT INTO spark_send_request (wallet_account_id, destination, status, package, created_at, requested_at,
         prepared_at, expires_at)
       VALUES ($1, 'x', 'prepared', '{}', now() - interval '1 hour', now() - interval '1 hour',
         now() - interval '50 minutes', now() - interval '40 minutes') RETURNING id`,
      [account],
    );
    const [never] = await owner.query(
      `INSERT INTO spark_send_request (wallet_account_id, destination, created_at, requested_at)
       VALUES ($1, 'x', now() - interval '1 hour', now() - interval '1 hour') RETURNING id`,
      [account],
    );
    const statuses = async () =>
      Object.fromEntries(
        (
          await owner.query(`SELECT id, status, error_code FROM spark_send_request WHERE wallet_account_id = $1`, [
            account,
          ])
        ).map((entry: { id: string; status: string; error_code: string | null }) => [
          entry.id,
          [entry.status, entry.error_code],
        ]),
      );
    expect(await endpoints.renewSend(account, old.id, 10)).toBe(true);
    await store.expireRequests(600_000);
    // The send requested an hour ago and never taken up fails; the one renewed just now has its ten minutes again.
    expect(await statuses()).toEqual({ [old.id]: ['requested', null], [never.id]: ['failed', 'no-session'] });
    await owner.query(`UPDATE spark_send_request SET requested_at = now() - interval '11 minutes' WHERE id = $1`, [
      old.id,
    ]);
    await store.expireRequests(600_000);
    expect((await statuses())[old.id]).toEqual(['failed', 'no-session']);
  });

  it('carries a signer call through the database: request, the endpoint answer as wallet_api, expiry and purge', async () => {
    const bridge = new SignBridge(signRequests, { signTimeoutMs: 5000, loginSignTimeoutMs: 1000, pollMs: 20 });
    const call = bridge.call(ACCOUNT, { job: 'claim', jobRef: null }, 'spark', 'prepareClaim', [
      new Uint8Array([1, 2]),
    ]);
    const endpoints = new SparkStore(api);
    let pending: Awaited<ReturnType<SparkStore['pendingSignRequests']>> = [];
    try {
      // No deadline of its own, and it ends with the test (test/support/poll.ts).
      await pollUntil(async () => {
        pending = await endpoints.pendingSignRequests(ACCOUNT, 10);
        return pending.length > 0;
      }, 10);
      expect(pending[0]).toMatchObject({ job: 'claim', request: { args: [{ $bytes: '0102' }] } });
      // The device's answer, written by the endpoint's own statement as wallet_api.
      expect(await endpoints.closeSignRequest(ACCOUNT, pending[0].id, { answer: { bytes: [7] } })).toBe(true);
      bridge.wake();
      await expect(call).resolves.toEqual({ bytes: [7] });
    } finally {
      // Also when a wait ended with the test: the bridge stops polling the database, and the call settles.
      bridge.stop();
      await call.catch(() => undefined);
    }

    await owner.query(
      `INSERT INTO spark_sign_request (wallet_account_id, job, signer, method, request, expires_at, created_at)
       VALUES ($1, 'session', 'spark', 'signAuthenticationChallenge', '{}', now() - interval '1 second', now() - interval '2 days')`,
      [ACCOUNT],
    );
    expect(await signRequests.expireOverdue()).toBe(1);
    await signRequests.purge();
    // Only the closed request older than a day is purged; today's answered one stays.
    expect(await owner.query(`SELECT status FROM spark_sign_request ORDER BY created_at`)).toEqual([
      { status: 'answered' },
    ]);
  });

  it('serves the SDK tip and fee rates from the Bitcoin rows the sync service keeps', async () => {
    const chain = new SparkChainService(db);
    await expect(chain.tipHeight()).rejects.toThrow('chain tip is not available');
    await db.query(
      `INSERT INTO btc_chain_tip (blockchain, height, hash, synced_at) VALUES ('Bitcoin', 900000, 'h', now())`,
    );
    await db.query(
      `INSERT INTO btc_fee_estimate (blockchain, estimates, synced_at) VALUES ('Bitcoin', '{"1": 12.5, "144": 3}', now())`,
    );
    await expect(chain.tipHeight()).resolves.toBe(900000);
    await expect(chain.recommendedFees()).resolves.toEqual({
      fastestFee: 13,
      halfHourFee: 3,
      hourFee: 3,
      economyFee: 3,
      minimumFee: 3,
    });
  });

  it('reads open requests in turns, at most ten per account, so older requests of other accounts cannot keep one out', async () => {
    const crowd = Array.from({ length: 11 }, (_, index) => `00000000-0000-4000-8000-0000000001${10 + index}`);
    const victim = '00000000-0000-4000-8000-000000000200';
    for (const account of [...crowd, victim]) {
      await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
    }
    // Every account of the crowd has twelve open requests of each kind, all older than the victim's one.
    for (const [index, account] of crowd.entries()) {
      await owner.query(
        `INSERT INTO spark_receive_request (wallet_account_id, method, created_at)
         SELECT $1, 'sparkAddress', now() - make_interval(secs => 300 - $2 * 12 - n) FROM generate_series(1, 12) AS n`,
        [account, index],
      );
      await owner.query(
        `INSERT INTO spark_send_request (wallet_account_id, destination, created_at)
         SELECT $1, 'spark1crowd', now() - make_interval(secs => 300 - $2 * 12 - n) FROM generate_series(1, 12) AS n`,
        [account, index],
      );
    }
    await owner.query(`INSERT INTO spark_receive_request (wallet_account_id, method) VALUES ($1, 'sparkAddress')`, [
      victim,
    ]);
    await owner.query(`INSERT INTO spark_send_request (wallet_account_id, destination) VALUES ($1, 'spark1victim')`, [
      victim,
    ]);

    const accounts = [...crowd, victim];
    for (const window of [await store.openReceives(accounts), await store.openSends(accounts)]) {
      expect(window).toHaveLength(100);
      const perAccount = new Map<string, number>();
      window.forEach((request) => perAccount.set(request.accountId, (perAccount.get(request.accountId) ?? 0) + 1));
      expect(perAccount.get(victim)).toBe(1);
      expect(Math.max(...perAccount.values())).toBeLessThanOrEqual(10);
      // In turns: the oldest request of every account first, the victim's among them.
      expect(new Set(window.slice(0, 12).map((request) => request.accountId))).toEqual(new Set(accounts));
    }
  });

  // CONTRIBUTING.md, "Password accounts are equal to PRF accounts": the check needs no key of the account.
  it.each([
    ['prf', '00000000-0000-4000-8000-0000000006e1', `02${'e1'.repeat(32)}`],
    ['password', '00000000-0000-4000-8000-0000000006e2', `02${'e2'.repeat(32)}`],
  ])(
    'checks a stored %s account for incoming transfers, and syncs it only when one waits',
    async (seedProtection, account, identity) => {
      await owner.query('INSERT INTO wallet_account (id, seed_protection) VALUES ($1, $2)', [account, seedProtection]);
      await owner.query(
        `INSERT INTO spark_session (wallet_account_id, identity_public_key, last_seen_at) VALUES ($1, $2, now())`,
        [account, identity],
      );
      const sdk = {
        updateUserSettings: async () => undefined,
        addEventListener: async () => 'listener',
        getInfo: async () => ({ identityPubkey: identity, balanceSats: 0n }),
        syncWallet: jest.fn(async () => ({})),
        listPayments: async () => ({ payments: [] }),
        disconnect: async () => undefined,
      };
      const builder: Record<string, unknown> = { build: async () => sdk };
      for (const step of ['withChainService', 'withFiatService', 'withLnurlClient', 'withStorageBackend']) {
        builder[step] = () => builder;
      }
      const sdkModule = {
        defaultServerConfig: () => ({}),
        defaultPostgresStorageConfig: () => ({}),
        postgresStorage: () => ({}),
        SdkBuilder: { newWithSigner: () => builder },
      };
      const waiting = jest.fn(async (_identity: string) => ({ ids: [] as string[], more: false }));
      const wallets = new SparkWallets({
        config: {
          enabled: true,
          apiKey: 'k',
          storage: { kind: 'postgres', url: 'postgres://spark@db/spark' },
          sessionLiveSeconds: 60,
          sessionIntervalMs: 5000,
          syncIntervalMs: 30_000,
          checkIntervalMs: 3000,
          fullSyncIntervalMs: 60_000,
          requestIntervalMs: 2000,
          signTimeoutMs: 60_000,
          loginSignTimeoutMs: 30_000,
          packageLifetimeMs: 300_000,
          requestTimeoutMs: 600_000,
          maxParallelOpens: 4,
          maxOpenWallets: 200,
        },
        loader: { load: async () => sdkModule } as unknown as SparkSdkLoader,
        bridge: new SignBridge(signRequests, { signTimeoutMs: 1000, loginSignTimeoutMs: 1000 }),
        store,
        chain: new SparkChainService(db),
        log: new MemoryLogger(),
        waitingTransfers: () => waiting,
      });
      /** One run of `spark.incoming`, to the end of the sync it may start. */
      const check = async () => {
        await wallets.checkIncoming();
        for (let turn = 0; turn < 10; turn++) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        await wallets.idle();
      };
      try {
        await wallets.reconcile();
        await wallets.idle();
        expect(wallets.openAccounts).toEqual([account]);
        // The sync right after the open.
        expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
        // Nothing waits: neither the check nor the run of `spark.sync` after it syncs the wallet.
        await check();
        await wallets.syncAll();
        await wallets.idle();
        expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
        // One waits: the check alone starts the sync.
        waiting.mockResolvedValueOnce({ ids: ['t1'], more: false });
        await check();
        expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
        expect(waiting.mock.calls.map(([asked]) => asked)).toEqual([identity, identity]);
      } finally {
        await wallets.closeAll();
        await owner.query('DELETE FROM spark_session WHERE wallet_account_id = $1', [account]);
      }
    },
  );
});
