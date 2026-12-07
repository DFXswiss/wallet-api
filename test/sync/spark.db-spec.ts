import { Pool } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { SparkStore } from '../../src/spark/spark.store';
import { SyncDatabase } from '../../src/sync/database';
import { SignBridge, SignRequestStore } from '../../src/sync/spark/sign-bridge';
import { SparkChainService } from '../../src/sync/spark/spark-chain-service';
import { SparkSyncStore } from '../../src/sync/spark/spark-store';
import { freshSchema, testDatabaseUrl } from './support/database';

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
 * migration 1798200000000-SparkWallet are enough for them, they are refused what the endpoints own, and the rows they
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
    expect(await store.pendingPaymentIds(ACCOUNT)).toEqual(new Set(['ln-1']));
  });

  it('carries a signer call through the database: request, the endpoint answer as wallet_api, expiry and purge', async () => {
    const bridge = new SignBridge(signRequests, { signTimeoutMs: 5000, loginSignTimeoutMs: 1000, pollMs: 20 });
    const call = bridge.call(ACCOUNT, { job: 'claim', jobRef: null }, 'spark', 'prepareClaim', [
      new Uint8Array([1, 2]),
    ]);
    const endpoints = new SparkStore(api);
    let pending: Awaited<ReturnType<SparkStore['pendingSignRequests']>> = [];
    for (let i = 0; i < 100 && pending.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      pending = await endpoints.pendingSignRequests(ACCOUNT, 10);
    }
    expect(pending[0]).toMatchObject({ job: 'claim', request: { args: [{ $bytes: '0102' }] } });
    // The device's answer, written by the endpoint's own statement as wallet_api.
    expect(await endpoints.closeSignRequest(ACCOUNT, pending[0].id, { answer: { bytes: [7] } })).toBe(true);
    bridge.wake();
    await expect(call).resolves.toEqual({ bytes: [7] });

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
});
