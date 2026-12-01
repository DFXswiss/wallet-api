import { Pool } from 'pg';
import { DataSource } from 'typeorm';
import { SYNC_ROLE } from '../../src/database/database-roles';
import { SyncDatabase } from '../../src/sync/database';
import { SignBridge, SignRequestStore, runInJob } from '../../src/sync/spark/sign-bridge';
import { SparkSyncStore } from '../../src/sync/spark/spark-store';
import { freshSchema, testDatabaseUrl } from './support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;

/**
 * The statements of the Spark part of the sync service, run as `wallet_sync` against the migrated schema: the grants of
 * migration 1797000200000-SparkWallet are enough for them, and the rows they write are the ones the endpoints read.
 */
describe('Spark sync statements as wallet_sync (step S2)', () => {
  let owner: DataSource;
  let db: SyncDatabase;
  let store: SparkSyncStore;
  let signRequests: SignRequestStore;

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [ACCOUNT]);
    db = new SyncDatabase(new Pool({ connectionString: testDatabaseUrl(), max: 1 }));
    await db.query(`SET ROLE "${SYNC_ROLE}"`);
    store = new SparkSyncStore(db);
    signRequests = new SignRequestStore(db);
  });

  afterAll(async () => {
    await db?.close();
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

  it('writes the wallet state and keeps the last balance when a state has none', async () => {
    await store.setWalletState(ACCOUNT, { status: 'connecting' });
    await store.setWalletState(ACCOUNT, { status: 'ready', balanceSats: 2500 });
    await store.setWalletState(ACCOUNT, { status: 'failed', errorCode: 'signer-timeout' });
    const [row] = await owner.query(`SELECT status, error_code, balance_sats, synced_at FROM spark_wallet_state`);
    expect(row).toMatchObject({ status: 'failed', error_code: 'signer-timeout', balance_sats: '2500' });
    expect(row.synced_at).toBeInstanceOf(Date);
  });

  it('upserts payments: a pending one completes', async () => {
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
    await store.upsertPayments(ACCOUNT, [{ ...payment, status: 'completed', feeSats: 2 }]);
    expect(await owner.query(`SELECT id, status, fee_sats FROM spark_payment`)).toEqual([
      { id: 'p1', status: 'completed', fee_sats: '2' },
    ]);
  });

  it('answers a receive request and fails one that found no session in time', async () => {
    const [ready] = await owner.query(
      `INSERT INTO spark_receive_request (wallet_account_id, method, amount_sats) VALUES ($1, 'bolt11', 1000) RETURNING id`,
      [ACCOUNT],
    );
    const [late] = await owner.query(
      `INSERT INTO spark_receive_request (wallet_account_id, method, created_at)
       VALUES ($1, 'sparkAddress', now() - interval '1 hour') RETURNING id`,
      [ACCOUNT],
    );
    expect((await store.openReceives()).map((request) => request.id)).toEqual([late.id, ready.id]);
    await store.finishReceive(ready.id, { paymentRequest: 'lnbc1' });
    await store.expireRequests(600_000);
    expect(
      await owner.query(
        `SELECT id, status, payment_request, error_code FROM spark_receive_request ORDER BY created_at`,
      ),
    ).toEqual([
      { id: late.id, status: 'failed', payment_request: null, error_code: 'no-session' },
      { id: ready.id, status: 'ready', payment_request: 'lnbc1', error_code: null },
    ]);
  });

  it('prepares, publishes, fails and expires sends, and reads the device signature', async () => {
    const insert = async (status: string, extra = '') =>
      (
        await owner.query(
          `INSERT INTO spark_send_request (wallet_account_id, destination, status, signature${extra ? ', expires_at' : ''})
           VALUES ($1, 'x', $2, '{"type":"transfer"}'${extra}) RETURNING id`,
          [ACCOUNT, status],
        )
      )[0].id as string;
    const requested = await insert('requested');
    const signed = await insert('signed');
    const stale = await insert('prepared', `, now() - interval '1 second'`);
    const failing = await insert('requested');

    const open = await store.openSends();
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
      expiresAt: new Date(Date.now() + 60_000),
    });
    await store.publishedSend(signed, 'p1');
    await store.failSend(failing, 'invalid-destination');
    await store.expireRequests(600_000);

    const rows = await owner.query(`SELECT id, status, amount_sat, payment_id, error_code FROM spark_send_request`);
    const byId = Object.fromEntries(rows.map((row: { id: string }) => [row.id, row]));
    expect(byId[requested]).toMatchObject({ status: 'prepared', amount_sat: '1000' });
    expect(byId[signed]).toMatchObject({ status: 'published', payment_id: 'p1' });
    expect(byId[stale]).toMatchObject({ status: 'expired' });
    expect(byId[failing]).toMatchObject({ status: 'failed', error_code: 'invalid-destination' });
  });

  it('carries a signer call through the database: request, device answer, expiry and purge', async () => {
    const bridge = new SignBridge(signRequests, { signTimeoutMs: 5000, loginSignTimeoutMs: 1000, pollMs: 20 });
    const call = runInJob({ job: 'claim', jobRef: null }, () =>
      bridge.call(ACCOUNT, 'spark', 'prepareClaim', [new Uint8Array([1, 2])]),
    );
    let pending: { id: string; request: unknown; job: string }[] = [];
    for (let i = 0; i < 100 && pending.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      pending = await owner.query(`SELECT id, request, job FROM spark_sign_request WHERE status = 'pending'`);
    }
    expect(pending[0]).toMatchObject({ job: 'claim', request: { args: [{ $bytes: '0102' }] } });
    // The device's answer, as the endpoint writes it (wallet_api).
    await owner.query(
      `UPDATE spark_sign_request SET status = 'answered', answer = '{"bytes":[7]}', answered_at = now() WHERE id = $1`,
      [pending[0].id],
    );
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
});
