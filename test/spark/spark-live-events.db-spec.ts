import { Client, Pool } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { SPARK_LIVE_TRIGGERS, SPARK_REFRESH_TABLE } from '../../src/migrations/1799512000000-SparkLiveEvents';
import {
  SPARK_REFRESH_LIMIT,
  SPARK_REFRESH_TIMEOUT_SECONDS,
  SPARK_REFRESH_WINDOW_SECONDS,
} from '../../src/spark/spark-refresh';
import { SparkDb, SparkStore } from '../../src/spark/spark.store';
import { SyncDatabase } from '../../src/sync/database';
import { SparkSyncStore } from '../../src/sync/spark/spark-store';
import { pollUntil } from '../support/poll';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';

const A = '00000000-0000-4000-8000-00000000a0a1';
const B = '00000000-0000-4000-8000-00000000b0b1';
const IDENTITY = `02${'ab'.repeat(32)}`;
/** The channel of the test's own markers (`settle`). */
const MARKERS = 'spark_live_events_test_marker';

/** A database connection that acts as one of the two roles, as the deployed processes do. */
const asRole = (role: string) =>
  SyncDatabase.connect(
    testDatabaseUrl(),
    new MemoryLogger(),
    (config) => new Pool({ ...config, options: `-c role=${role}` }),
  );

/**
 * The live events of the Spark wallet and the refresh on Postgres (migration `1799512000000-SparkLiveEvents`), with the
 * stores of wallet-api and the sync service as the roles that write in production.
 */
describe('Spark live events and refresh on Postgres', () => {
  let owner: DataSource;
  let sync: SyncDatabase;
  let api: SyncDatabase;
  let listen: Client;
  let store: SparkSyncStore;
  let endpoints: SparkStore;
  let received: string[] = [];
  let jobs: string[] = [];
  let markersSent = 0;
  let lastMarker = 0;

  beforeAll(async () => {
    owner = await freshSchema();
    sync = asRole(SYNC_ROLE);
    api = asRole(API_ROLE);
    store = new SparkSyncStore(sync);
    endpoints = new SparkStore(api as unknown as SparkDb);
    listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    listen.on('notification', ({ channel, payload }) => {
      if (channel === MARKERS) {
        lastMarker = Number(payload);
      } else if (channel === 'spark_refresh') {
        jobs.push(payload ?? '');
      } else {
        received.push(payload ?? '');
      }
    });
    await listen.query('LISTEN "wallet_account_changed"');
    await listen.query('LISTEN "spark_refresh"');
    await listen.query(`LISTEN "${MARKERS}"`);
  }, 60_000);

  afterAll(async () => {
    await listen?.end();
    await sync?.close();
    await api?.close();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query('DELETE FROM "wallet_account"');
    await owner.query('INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)', [A, B]);
  });

  /** Waits until the notifications of every committed write arrived (as in `live-events.db-spec.ts`). */
  async function settle(): Promise<void> {
    const marker = ++markersSent;
    await listen.query('SELECT pg_notify($1, $2)', [MARKERS, String(marker)]);
    await pollUntil(() => lastMarker >= marker);
  }

  /** The live events `write` caused, in order. */
  async function notified(write: () => Promise<unknown>): Promise<string[]> {
    await settle();
    received = [];
    await write();
    await settle();
    return [...received];
  }

  const SPARK = [`${A}:spark`];
  const payment = {
    id: 'p1',
    direction: 'send' as const,
    method: 'spark',
    status: 'pending' as const,
    amountSats: 1000,
    feeSats: 0,
    paidAt: new Date('2026-12-01T12:00:00.000Z'),
    details: { type: 'spark' },
  };

  describe('live events', () => {
    it('sends one for every change of the wallet, and none for a sync that changed nothing', async () => {
      const ready = (balanceSats: number, incoming: { count: number; sats: number } | null = null) =>
        store.setWalletState(A, { status: 'ready', balanceSats, incoming });
      expect(await notified(() => store.setWalletState(A, { status: 'connecting' }))).toEqual(SPARK);
      expect(await notified(() => ready(2500))).toEqual(SPARK);
      expect(await notified(() => ready(2500))).toEqual([]);
      expect(await notified(() => store.setIncoming(A, { count: 1, sats: 700 }))).toEqual(SPARK);
      expect(await notified(() => store.setIncoming(A, { count: 1, sats: 700 }))).toEqual([]);
      // Claimed: the balance and what waits change in one statement, so the wallet never shows the sats twice.
      expect(await notified(() => ready(3200))).toEqual(SPARK);
      await store.setIncoming(A, { count: 2, sats: 100 });
      expect(await notified(() => store.setClaimed(A, { count: 1, sats: 40 }, 3260))).toEqual(SPARK);
      expect(await endpoints.walletState(A)).toMatchObject({
        balanceSats: 3260,
        incoming: { count: 1, amountSats: 40 },
      });
      expect(await notified(() => store.setClaimed(A, null, 3300))).toEqual(SPARK);
      expect(await notified(() => store.setBalance(A, 2600))).toEqual(SPARK);
      expect(await notified(() => store.setBalance(A, 2600))).toEqual([]);
      expect(await notified(() => store.setWalletState(A, { status: 'ready', errorCode: 'claim-leaf-limit' }))).toEqual(
        SPARK,
      );
      expect(await endpoints.walletState(A)).toMatchObject({
        status: 'ready',
        errorCode: 'claim-leaf-limit',
        balanceSats: 2600,
        incoming: null,
      });
    });

    it('sends one for a new payment and for its outcome, and none when a sync reads the same again', async () => {
      expect(await notified(() => store.upsertPayments(A, [payment]))).toEqual(SPARK);
      expect(await notified(() => store.upsertPayments(A, [payment]))).toEqual([]);
      expect(await notified(() => store.upsertPayments(A, [{ ...payment, status: 'completed' }]))).toEqual(SPARK);
      expect(await notified(() => store.upsertPayments(A, [{ ...payment, status: 'completed' }]))).toEqual([]);
    });

    it('sends one for each step of a send and a receive, and none for what the wallet does not show', async () => {
      const send = await endpoints.createSend(
        A,
        { destination: 'spark1x', amountSats: 1000, clientRequestId: null, fiat: null },
        10,
      );
      const id = send?.row.id as string;
      const prepared = {
        package: { type: 'transfer' },
        signContext: { purpose: 'send', leaves: [] },
        amountSat: 1000,
        feeSat: 3,
        target: null,
        paymentId: 'p1',
        expiresAt: new Date(Date.now() + 60_000),
      };
      expect(await notified(() => store.prepareSend(id, prepared))).toEqual(SPARK);
      expect(await notified(() => endpoints.signSend(A, id, { type: 'transfer' }))).toEqual(SPARK);
      expect(await notified(() => store.claimPublish(id))).toEqual(SPARK);
      expect(await notified(() => store.publishedSend(id, 'p1'))).toEqual(SPARK);
      expect(
        await notified(() => sync.query(`UPDATE "spark_send_request" SET "updated_at" = now() WHERE "id" = $1`, [id])),
      ).toEqual([]);
      const receive = await endpoints.createReceive(
        B,
        { method: 'bolt11', amountSats: 5, description: null, fiat: null },
        10,
      );
      expect(
        await notified(() => store.finishReceive(receive?.id as string, { paymentRequest: 'lnbc1waiting' })),
      ).toEqual([`${B}:spark`]);
      // The payment of the invoice is what makes the receive paid.
      expect(
        await notified(() =>
          store.upsertPayments(B, [
            {
              ...payment,
              direction: 'receive',
              method: 'lightning',
              status: 'completed',
              details: { type: 'lightning', invoice: 'lnbc1waiting' },
            },
          ]),
        ),
      ).toEqual([`${B}:spark`]);
      expect(await endpoints.receive(B, receive?.id as string)).toMatchObject({ paymentId: 'p1' });
    });

    it('sends nothing for a write that rolls back', async () => {
      expect(
        await notified(() =>
          sync
            .transaction(async (tx) => {
              await new SparkSyncStore(tx).setWalletState(A, { status: 'ready', balanceSats: 1 });
              throw new Error('abort');
            })
            .catch(() => undefined),
        ),
      ).toEqual([]);
    });
  });

  describe('a payment an event names', () => {
    const announced = {
      id: 'p1',
      method: 'lightning' as const,
      status: 'pending' as const,
      totalSats: 1003,
      paidAt: payment.paidAt,
    };
    const stored = async () =>
      (
        await owner.query(
          `SELECT "direction", "method", "status", "amount_sats"::int AS "amount", "fee_sats"::int AS "fee",
             "details" ->> 'type' AS "type" FROM "spark_payment" WHERE "wallet_account_id" = $1`,
          [A],
        )
      )[0];

    it('is stored at once with what leaves in all, and the sync tells amount and fee apart', async () => {
      expect(await notified(() => store.announcePayment(A, announced))).toEqual(SPARK);
      const seen = { direction: 'send', method: 'lightning', type: 'lightning' };
      expect(await stored()).toEqual({ ...seen, status: 'pending', amount: 1003, fee: 0 });
      expect(await notified(() => store.announcePayment(A, announced))).toEqual([]);
      expect(await notified(() => store.announcePayment(A, { ...announced, status: 'completed' }))).toEqual(SPARK);
      // The SDK's list is behind: it still says pending. A final status stays.
      const listed = { ...payment, method: 'lightning', feeSats: 3, details: { type: 'lightning' } };
      expect(await store.upsertPayments(A, [listed])).toEqual([]);
      expect(await stored()).toEqual({ ...seen, status: 'completed', amount: 1000, fee: 3 });
      // Nor does a late event take it back.
      expect(await notified(() => store.announcePayment(A, { ...announced, status: 'failed' }))).toEqual([]);
      expect((await stored()).status).toBe('completed');
    });

    it("takes amount and fee from the account's own send of that transfer", async () => {
      await owner.query(
        `INSERT INTO "spark_send_request" ("wallet_account_id", "destination", "status", "payment_id", "amount_sat", "fee_sat")
         VALUES ($1, 'lnbc1', 'publishing', 'p1', 1000, 3), ($2, 'lnbc2', 'publishing', 'p1', 900, 103)`,
        [A, B],
      );
      await store.announcePayment(A, announced);
      expect(await stored()).toMatchObject({ amount: 1000, fee: 3 });
    });

    it('says which payments were new or changed their status', async () => {
      expect(await store.upsertPayments(A, [payment, { ...payment, id: 'p2' }])).toEqual(['p1', 'p2']);
      expect(await store.upsertPayments(A, [payment, { ...payment, id: 'p2', status: 'failed' }])).toEqual(['p2']);
    });
  });

  describe('what waits and what the wallet holds', () => {
    it('forgets what waits when the wallet is not open, and keeps it for a state that says nothing of it', async () => {
      await store.setWalletState(A, { status: 'ready', balanceSats: 1, incoming: { count: 2, sats: 0 } });
      await store.setWalletState(A, { status: 'connecting' });
      expect((await endpoints.walletState(A))?.incoming).toEqual({ count: 2, amountSats: 0 });
      await store.setWalletState(A, { status: 'closed' });
      expect((await endpoints.walletState(A))?.incoming).toBeNull();
      // The balance of an event belongs to an open wallet that was synced.
      await store.setBalance(A, 9);
      expect(await endpoints.walletState(A)).toMatchObject({ balanceSats: 1 });
      await store.setWalletState(B, { status: 'ready' });
      await store.setBalance(B, 9);
      expect(await endpoints.walletState(B)).toMatchObject({ balanceSats: null });
    });

    it('takes no half of it', async () => {
      for (const [count, sats] of [
        ['1', 'NULL'],
        ['NULL', '1'],
        ['0', '0'],
        ['1', '-1'],
      ]) {
        await expect(
          owner.query(
            `INSERT INTO "spark_wallet_state" ("wallet_account_id", "status", "incoming_count", "incoming_sats")
             VALUES ($1, 'ready', ${count}, ${sats})`,
            [A],
          ),
        ).rejects.toThrow('CHK_spark_wallet_state_incoming');
      }
    });
  });

  // CONTRIBUTING.md, "Password accounts are equal to PRF accounts": the refresh and its events need no key of the account.
  describe.each(['prf', 'password'])('the refresh of a %s account', (seedProtection) => {
    beforeEach(async () => {
      await owner.query('UPDATE "wallet_account" SET "seed_protection" = $1', [seedProtection]);
      await owner.query('INSERT INTO "spark_session" ("wallet_account_id", "identity_public_key") VALUES ($1, $2)', [
        A,
        IDENTITY,
      ]);
    });

    it('starts once, is joined while it runs, and reaches the sync service and every device', async () => {
      await settle();
      jobs = [];
      let answers: Awaited<ReturnType<SparkStore['startRefresh']>>[] = [];
      expect(
        await notified(async () => {
          answers = await Promise.all(Array.from({ length: 5 }, () => endpoints.startRefresh(A)));
        }),
      ).toEqual(SPARK);
      const started = answers as { row: { id: string; status: string }; joined: boolean }[];
      expect(new Set(started.map(({ row }) => row.id)).size).toBe(1);
      expect(started.map(({ joined }) => joined).sort()).toEqual([false, true, true, true, true]);
      expect(jobs).toEqual([A]);
      const { id } = started[0].row;
      expect(await store.runningRefreshes([A, B])).toEqual([{ id, accountId: A }]);
      expect(await store.runningRefreshes([B])).toEqual([]);

      expect(await notified(() => store.endRefresh(id, null))).toEqual(SPARK);
      expect(await endpoints.latestRefresh(A)).toMatchObject({ id, status: 'done', errorCode: null });
      // An ended one stays as it is.
      expect(await notified(() => store.endRefresh(id, 'unknown'))).toEqual([]);
      expect(await endpoints.latestRefresh(A)).toMatchObject({ status: 'done' });
      expect(await endpoints.latestRefresh(B)).toBeUndefined();
    });

    it('starts at most SPARK_REFRESH_LIMIT within the window, joins not counted, for each account of its own', async () => {
      for (let index = 0; index < SPARK_REFRESH_LIMIT; index++) {
        const started = await endpoints.startRefresh(A);
        expect(started).toMatchObject({ joined: false });
        expect(await endpoints.startRefresh(A)).toMatchObject({ joined: true });
        await store.endRefresh((started as { row: { id: string } }).row.id, null);
      }
      const refused = (await endpoints.startRefresh(A)) as { retryAfter: number };
      expect(refused.retryAfter).toBeGreaterThanOrEqual(1);
      expect(refused.retryAfter).toBeLessThanOrEqual(SPARK_REFRESH_WINDOW_SECONDS);
      expect(await endpoints.startRefresh(B)).toMatchObject({ joined: false });
      // The oldest start leaves the window: one more may start.
      await owner.query(
        `UPDATE "spark_refresh" SET "requested_at" = "requested_at" - make_interval(secs => $1) WHERE "id" = (
           SELECT "id" FROM "spark_refresh" WHERE "wallet_account_id" = $2 ORDER BY "requested_at" LIMIT 1)`,
        [SPARK_REFRESH_WINDOW_SECONDS, A],
      );
      expect(await endpoints.startRefresh(A)).toMatchObject({ joined: false });
    });

    it('fails when its time is over or the session is gone, and a new one then starts', async () => {
      const first = (await endpoints.startRefresh(A)) as { row: { id: string } };
      const age = (seconds: number) =>
        owner.query(`UPDATE "spark_refresh" SET "requested_at" = now() - make_interval(secs => $1)`, [seconds]);
      await store.expireRefreshes(60);
      expect(await endpoints.latestRefresh(A)).toMatchObject({ status: 'running' });
      await age(SPARK_REFRESH_TIMEOUT_SECONDS);
      // Without the sync service the next start ends it.
      const second = (await endpoints.startRefresh(A)) as { row: { id: string }; joined: boolean };
      expect(second.joined).toBe(false);
      expect(second.row.id).not.toBe(first.row.id);
      expect(
        await owner.query(`SELECT "status", "error_code" FROM "spark_refresh" WHERE "id" = $1`, [first.row.id]),
      ).toEqual([{ status: 'failed', error_code: 'timeout' }]);
      await age(SPARK_REFRESH_TIMEOUT_SECONDS);
      await store.expireRefreshes(60);
      expect(await endpoints.latestRefresh(A)).toMatchObject({ status: 'failed', errorCode: 'timeout' });

      await endpoints.startRefresh(A);
      await endpoints.endSession(A);
      expect(await notified(() => store.expireRefreshes(60))).toEqual(SPARK);
      expect(await endpoints.latestRefresh(A)).toMatchObject({ status: 'failed', errorCode: 'no-session' });
    });

    it('fails with the reason a wallet did not open', async () => {
      await endpoints.startRefresh(A);
      await store.failRefresh(A, 'identity-in-use');
      expect(await endpoints.latestRefresh(A)).toMatchObject({ status: 'failed', errorCode: 'identity-in-use' });
    });
  });

  it('purges ended refreshes after a day, but never the newest of an account', async () => {
    await owner.query(
      `INSERT INTO "spark_refresh" ("wallet_account_id", "status", "requested_at", "finished_at")
       VALUES ($1, 'done', now() - interval '3 days', now()), ($1, 'done', now() - interval '2 days', now()),
         ($2, 'done', now() - interval '3 days', now()), ($2, 'done', now() - interval '2 hours', now()),
         ($2, 'done', now() - interval '1 hour', now())`,
      [A, B],
    );
    await store.purgeRefreshes();
    expect(
      await owner.query(
        `SELECT "wallet_account_id" AS "account", count(*)::int AS "n" FROM "spark_refresh" GROUP BY 1 ORDER BY 1`,
      ),
    ).toEqual([
      { account: A, n: 1 },
      { account: B, n: 2 },
    ]);
  });

  describe('the table, its grants and the migration', () => {
    /** Runs `sql` as `role` in a transaction that is rolled back; answers 'ok', 'denied' or the error message. */
    async function tryAs(role: string, sql: string): Promise<string> {
      const runner = owner.createQueryRunner();
      await runner.startTransaction();
      try {
        await runner.query(`SET LOCAL ROLE "${role}"`);
        await runner.query(sql);
        return 'ok';
      } catch (error) {
        const message = (error as Error).message;
        return message.includes('permission denied') ? 'denied' : message;
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    }

    it('lets each role write only its part', async () => {
      const insert = `INSERT INTO spark_refresh (wallet_account_id) VALUES ('${A}')`;
      const checks: [string, string, string][] = [
        [API_ROLE, insert, 'ok'],
        [API_ROLE, `UPDATE spark_refresh SET status = 'failed', error_code = 'timeout', finished_at = now()`, 'ok'],
        [API_ROLE, `UPDATE spark_refresh SET requested_at = now()`, 'denied'],
        [API_ROLE, `DELETE FROM spark_refresh`, 'denied'],
        [SYNC_ROLE, insert, 'denied'],
        [SYNC_ROLE, `UPDATE spark_refresh SET requested_at = now()`, 'denied'],
        [SYNC_ROLE, `DELETE FROM spark_refresh`, 'ok'],
      ];
      for (const [role, sql, expected] of checks) {
        expect({ role, sql, outcome: await tryAs(role, sql) }).toEqual({ role, sql, outcome: expected });
      }
    });

    it('keeps one running refresh per account, and an outcome that is whole', async () => {
      await owner.query(`INSERT INTO "spark_refresh" ("wallet_account_id") VALUES ($1)`, [A]);
      expect(await tryAs(API_ROLE, `INSERT INTO spark_refresh (wallet_account_id) VALUES ('${A}')`)).toContain(
        'UQ_spark_refresh_running',
      );
      for (const outcome of [`status = 'done'`, `status = 'failed', finished_at = now()`, `finished_at = now()`]) {
        expect(await tryAs(SYNC_ROLE, `UPDATE spark_refresh SET ${outcome}`)).toContain('violates check constraint');
      }
    });

    it('migrates down and up again', async () => {
      const triggers = async () =>
        (await owner.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname LIKE 'live\\_spark\\_%'`))[0].n;
      expect(await triggers()).toBe(SPARK_LIVE_TRIGGERS.length);
      while ((await owner.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'SparkLiveEvents%'`)).length > 0) {
        await owner.undoLastMigration();
      }
      expect(await triggers()).toBe(0);
      expect(await owner.query(`SELECT to_regclass($1) AS t`, [SPARK_REFRESH_TABLE])).toEqual([{ t: null }]);
      expect(
        await owner.query(
          `SELECT 1 FROM information_schema.columns WHERE table_name = 'spark_wallet_state' AND column_name LIKE 'incoming%'`,
        ),
      ).toEqual([]);
      await owner.runMigrations();
      expect(await triggers()).toBe(SPARK_LIVE_TRIGGERS.length);
      expect(await notified(() => store.setWalletState(A, { status: 'ready', balanceSats: 7 }))).toEqual(SPARK);
    });
  });
});
