import { Client, Pool } from 'pg';
import { DataSource } from 'typeorm';
import { BalanceReloadStore } from '../src/balances/balance-reload.store';
import { API_ROLE, SYNC_ROLE } from '../src/database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../src/live-events/live-events.channel';
import {
  BALANCE_RELOAD_ASKED_FUNCTION,
  BALANCE_RELOAD_CHANGED_FUNCTION,
  BALANCE_RELOAD_CHANNEL,
  BALANCE_RELOADS_PER_MINUTE,
  BalanceReload1799561600000,
} from '../src/migrations/1799561600000-BalanceReload';
import { BalanceReloadSyncStore } from '../src/sync/balances/balance-reloads';
import { SyncDatabase } from '../src/sync/database';
import { pollUntil } from './support/poll';
import { freshSchema, testDatabaseUrl } from './sync/support/database';
import { MemoryLogger } from './sync/support/fakes';

const TABLE = '"balance_reload"';
const PRF = '00000000-0000-4000-8000-0000000000f1';
const PASSWORD = '00000000-0000-4000-8000-0000000000f2';

/**
 * The reload of the balances on Postgres, each side with the rights of its own role as the deployed processes have them:
 * wallet-api asks (`BalanceReloadStore`), the sync service ends (`BalanceReloadSyncStore`), the database keeps the budget and
 * tells the account.
 */
describe('the table of the balance reloads', () => {
  let source: DataSource;
  let api: SyncDatabase;
  let sync: SyncDatabase;
  let reloads: BalanceReloadStore;
  let store: BalanceReloadSyncStore;
  let listen: Client;
  let received: string[];
  let markers = 0;

  const connectAs = (role: string) =>
    SyncDatabase.connect(
      testDatabaseUrl(),
      new MemoryLogger(),
      (config) => new Pool({ ...config, options: `-c role=${role}` }),
    );

  beforeAll(async () => {
    source = await freshSchema();
    api = connectAs(API_ROLE);
    sync = connectAs(SYNC_ROLE);
    reloads = new BalanceReloadStore(api);
    store = new BalanceReloadSyncStore(sync);
    listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    listen.on('notification', ({ payload }) => received.push(payload));
    await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
  }, 60_000);

  afterAll(async () => {
    await listen?.end();
    await api?.close();
    await sync?.close();
    await source?.destroy();
  });

  beforeEach(async () => {
    await source.query('DELETE FROM "wallet_account"');
    await source.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'prf'), ($2, 'password')`, [
      PRF,
      PASSWORD,
    ]);
  });

  /** Notifications arrive in the order of the commits: they are all there once a marker sent after them is. */
  async function settle(): Promise<void> {
    const marker = `marker-${(markers += 1)}`;
    await listen.query('SELECT pg_notify($1, $2)', [LIVE_EVENTS_CHANNEL, marker]);
    await pollUntil(() => received.includes(marker));
  }

  /** What the work sent. */
  async function during(work: () => Promise<unknown>): Promise<string[]> {
    received = [];
    await settle();
    received = [];
    await work();
    await settle();
    return received.slice(0, -1);
  }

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

  const eventOf = (account: string) => [`${account}:balanceReload`];
  /** What the reload job does once every source answered. */
  const complete = async () => store.complete(await store.pending());
  const rowOf = (account: string) => source.query(`SELECT * FROM ${TABLE} WHERE "wallet_account_id" = $1`, [account]);

  it('tells the account of its request and of the end, and starts a new reload with the next request', async () => {
    expect(await reloads.newest(PRF)).toBeNull();
    expect(await store.pending()).toEqual([]);
    expect(await during(() => reloads.request(PRF))).toEqual(eventOf(PRF));
    expect(await reloads.newest(PRF)).toEqual({ requestedAt: expect.any(Date), doneAt: null });
    expect(await during(complete)).toEqual(eventOf(PRF));
    const done = await reloads.newest(PRF);
    expect(done.doneAt.getTime()).toBeGreaterThanOrEqual(done.requestedAt.getTime());
    expect(await store.pending()).toEqual([]);
    const next = await reloads.request(PRF);
    expect(next.doneAt).toBeNull();
    expect(next.requestedAt.getTime()).toBeGreaterThanOrEqual(done.doneAt.getTime());
    expect(await during(complete)).toEqual(eventOf(PRF));
  });

  it.each([
    ['PRF', PRF],
    ['password', PASSWORD],
  ])('accepts four requests a minute of a %s account and tells nobody of one more', async (_kind, account) => {
    expect(BALANCE_RELOADS_PER_MINUTE).toBe(4);
    for (let count = 0; count < BALANCE_RELOADS_PER_MINUTE; count += 1) {
      expect(await during(() => reloads.request(account))).toEqual(eventOf(account));
      expect((await reloads.newest(account)).doneAt).toBeNull();
    }
    const before = await rowOf(account);
    await listen.query(`LISTEN "${BALANCE_RELOAD_CHANNEL}"`);
    try {
      expect(await during(async () => expect(await reloads.request(account)).toBeNull())).toEqual([]);
    } finally {
      await listen.query(`UNLISTEN "${BALANCE_RELOAD_CHANNEL}"`);
    }
    expect(await rowOf(account)).toEqual(before);
  });

  it('shares the budget of an account between two instances and frees it after 60 seconds', async () => {
    const other = connectAs(API_ROLE);
    try {
      const instances = [reloads, new BalanceReloadStore(other)];
      const answers = await Promise.all(
        Array.from({ length: 2 * BALANCE_RELOADS_PER_MINUTE }, (_, index) => instances[index % 2].request(PRF)),
      );
      expect(answers.filter((answer) => answer !== null)).toHaveLength(BALANCE_RELOADS_PER_MINUTE);
      expect(await instances[1].request(PRF)).toBeNull();
      // Another account has a budget of its own.
      expect(await reloads.request(PASSWORD)).not.toBeNull();
    } finally {
      await other.close();
    }
    // The time passes by making a stored request older.
    await source.query(
      `UPDATE ${TABLE} SET "accepted_at"[1] = "accepted_at"[1] - interval '60 seconds' WHERE "wallet_account_id" = $1`,
      [PRF],
    );
    expect(await reloads.request(PRF)).not.toBeNull();
    expect(await reloads.request(PRF)).toBeNull();
    expect((await rowOf(PRF))[0].accepted_at).toHaveLength(BALANCE_RELOADS_PER_MINUTE);
  });

  it('ends only the requests the run found: not one that came later, nor one the account replaced', async () => {
    await reloads.request(PRF);
    const began = await store.pending();
    await reloads.request(PASSWORD);
    expect(await during(() => store.complete(began))).toEqual(eventOf(PRF));
    expect((await reloads.newest(PASSWORD)).doneAt).toBeNull();
    // The account asks again while a run is in flight: that run ends nothing of it.
    const found = await store.pending();
    const joined = await reloads.request(PASSWORD);
    expect(await during(async () => expect(await store.complete(found)).toEqual([]))).toEqual([]);
    expect(await reloads.newest(PASSWORD)).toEqual(joined);
    const next = await store.pending();
    expect(next).toEqual([{ key: expect.any(String), accountId: PASSWORD }]);
    expect(next[0].key > found[0].key).toBe(true);
    expect(await during(complete)).toEqual(eventOf(PASSWORD));
  });

  it('keeps the accounts apart: none sees or ends the reload of another', async () => {
    await reloads.request(PRF);
    expect(await reloads.newest(PASSWORD)).toBeNull();
    const [pending] = await store.pending();
    const before = await reloads.newest(PRF);
    expect(await during(() => reloads.request(PASSWORD))).toEqual(eventOf(PASSWORD));
    // The time of one account under the name of the other ends nothing, and neither does its name for the other.
    const other = { key: pending.key.replace(PRF, PASSWORD), accountId: PASSWORD };
    expect(await store.complete([other, { ...pending, accountId: PASSWORD }])).toEqual([]);
    expect(await reloads.newest(PRF)).toEqual(before);
    expect(await store.pending()).toHaveLength(2);
    expect(await store.complete([pending])).toEqual([pending.key]);
    expect((await reloads.newest(PASSWORD)).doneAt).toBeNull();
  });

  it('wakes the sync service with every request by the name it finds it pending with', async () => {
    await listen.query(`LISTEN "${BALANCE_RELOAD_CHANNEL}"`);
    // The time zone of a connection changes nothing.
    const elsewhere = new SyncDatabase(
      new Pool({ connectionString: testDatabaseUrl(), options: '-c TimeZone=Asia/Tokyo' }),
    );
    try {
      for (let count = 0; count < 2; count += 1) {
        const heard = await during(() => reloads.request(PRF));
        const pending = await store.pending();
        expect(pending).toEqual([{ key: expect.stringMatching(new RegExp(`^${PRF}:\\d{16}$`)), accountId: PRF }]);
        expect(await new BalanceReloadSyncStore(elsewhere).pending()).toEqual(pending);
        expect(heard.sort()).toEqual([...pending.map(({ key }) => key), ...eventOf(PRF)].sort());
      }
    } finally {
      await elsewhere.close();
      await listen.query(`UNLISTEN "${BALANCE_RELOAD_CHANNEL}"`);
    }
  });

  it('lets each side write its own columns only, and goes with the account', async () => {
    const insert = (columns: string, values: string) => `INSERT INTO ${TABLE} (${columns}) VALUES (${values})`;
    const asked = insert('"wallet_account_id", "requested_at"', `'${PASSWORD}', now()`);
    await reloads.request(PRF);
    for (const [role, sql, answer] of [
      [API_ROLE, asked, 'ok'],
      [API_ROLE, `UPDATE ${TABLE} SET "requested_at" = now()`, 'ok'],
      [API_ROLE, `UPDATE ${TABLE} SET "done_at" = now()`, 'permission denied'],
      [API_ROLE, `UPDATE ${TABLE} SET "accepted_at" = '{}'`, 'permission denied'],
      [API_ROLE, insert('"wallet_account_id", "requested_at", "done_at"', `'${PASSWORD}', now(), now()`), 'permission'],
      [API_ROLE, `DELETE FROM ${TABLE}`, 'permission denied'],
      [SYNC_ROLE, `SELECT * FROM ${TABLE}`, 'ok'],
      [SYNC_ROLE, `UPDATE ${TABLE} SET "done_at" = now()`, 'ok'],
      [SYNC_ROLE, `UPDATE ${TABLE} SET "requested_at" = now()`, 'permission denied'],
      [SYNC_ROLE, `UPDATE ${TABLE} SET "accepted_at" = '{}'`, 'permission denied'],
      [SYNC_ROLE, asked, 'permission denied'],
      ...[BALANCE_RELOAD_ASKED_FUNCTION, BALANCE_RELOAD_CHANGED_FUNCTION].flatMap((name) =>
        [API_ROLE, SYNC_ROLE].map((role) => [role, `SELECT "${name}"()`, 'permission denied']),
      ),
    ]) {
      expect([sql, await asRole(role, sql)]).toEqual([sql, expect.stringContaining(answer)]);
    }
    // A write of wallet-api past the statement of the route is a request like any other: the database sets its time.
    await api.query(insert('"wallet_account_id", "requested_at"', `'${PASSWORD}', 'infinity'`));
    const [{ requested_at, accepted_at }] = await rowOf(PASSWORD);
    expect(accepted_at).toEqual([requested_at]);
    await source.query('DELETE FROM "wallet_account" WHERE "id" = $1', [PRF]);
    expect(await reloads.newest(PRF)).toBeNull();
  });

  it('goes with its migration and comes back', async () => {
    const migration = new BalanceReload1799561600000();
    const runner = source.createQueryRunner();
    try {
      await migration.down(runner);
      const gone = `SELECT to_regclass('balance_reload') AS "table", to_regproc($1) AS "fn"`;
      for (const name of [BALANCE_RELOAD_ASKED_FUNCTION, BALANCE_RELOAD_CHANGED_FUNCTION]) {
        expect(await runner.query(gone, [name])).toEqual([{ table: null, fn: null }]);
      }
      await migration.up(runner);
      expect(await during(() => reloads.request(PRF))).toEqual(eventOf(PRF));
      expect(await during(complete)).toEqual(eventOf(PRF));
    } finally {
      await runner.release();
    }
  });
});
