import { Client, Pool } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../src/database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../src/live-events/live-events.channel';
import {
  ASSET_PRICE_RELOAD_CHANNEL,
  AssetPriceReload1799561300000,
  PRICE_RELOADS_PER_MINUTE,
  PRICE_RELOAD_ASKED_FUNCTION,
  PRICE_RELOAD_CHANGED_FUNCTION,
} from '../src/migrations/1799561300000-AssetPriceReload';
import { PriceReloadStore } from '../src/prices/price-reload.store';
import { SyncDatabase } from '../src/sync/database';
import { PriceReloadSyncStore } from '../src/sync/prices/price-reloads';
import { pollUntil } from './support/poll';
import { freshSchema, testDatabaseUrl } from './sync/support/database';
import { MemoryLogger } from './sync/support/fakes';

const TABLE = '"asset_price_reload"';
const PRF = '00000000-0000-4000-8000-0000000000f1';
const PASSWORD = '00000000-0000-4000-8000-0000000000f2';

/**
 * The reload of the prices on Postgres, each side with the rights of its own role as the deployed processes have them:
 * wallet-api asks (`PriceReloadStore`), the sync service ends (`PriceReloadSyncStore`), the database keeps the budget and
 * tells the account.
 */
describe('the table of the price reloads', () => {
  let source: DataSource;
  let api: SyncDatabase;
  let sync: SyncDatabase;
  let reloads: PriceReloadStore;
  let store: PriceReloadSyncStore;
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
    reloads = new PriceReloadStore(api);
    store = new PriceReloadSyncStore(sync);
    listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    listen.on('notification', ({ payload }) => received.push(payload));
    await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
  });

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

  const eventOf = (account: string) => [`${account}:priceReload`];
  /** What a run of the quote job does with the reloads. */
  const complete = async () => store.complete(await store.pending());
  const rowOf = (account: string) => source.query(`SELECT * FROM ${TABLE} WHERE "wallet_account_id" = $1`, [account]);
  const spend = async (account: string) => {
    for (let count = 0; count < PRICE_RELOADS_PER_MINUTE; count += 1) {
      expect(await reloads.request(account)).not.toBeNull();
    }
  };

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
    expect(PRICE_RELOADS_PER_MINUTE).toBe(4);
    for (let count = 0; count < PRICE_RELOADS_PER_MINUTE; count += 1) {
      expect(await during(() => reloads.request(account))).toEqual(eventOf(account));
      expect((await reloads.newest(account)).doneAt).toBeNull();
    }
    const before = await rowOf(account);
    await listen.query(`LISTEN "${ASSET_PRICE_RELOAD_CHANNEL}"`);
    try {
      expect(await during(async () => expect(await reloads.request(account)).toBeNull())).toEqual([]);
    } finally {
      await listen.query(`UNLISTEN "${ASSET_PRICE_RELOAD_CHANNEL}"`);
    }
    expect(await rowOf(account)).toEqual(before);
  });

  it('shares the budget of an account between two instances and frees it after 60 seconds', async () => {
    const other = connectAs(API_ROLE);
    try {
      const instances = [reloads, new PriceReloadStore(other)];
      const answers = await Promise.all(
        Array.from({ length: 2 * PRICE_RELOADS_PER_MINUTE }, (_, index) => instances[index % 2].request(PRF)),
      );
      expect(answers.filter((answer) => answer !== null)).toHaveLength(PRICE_RELOADS_PER_MINUTE);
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
    expect((await rowOf(PRF))[0].accepted_at).toHaveLength(PRICE_RELOADS_PER_MINUTE);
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
    expect(BigInt(next[0])).toBeGreaterThan(BigInt(found[0]));
    expect(await during(complete)).toEqual(eventOf(PASSWORD));
  });

  it('wakes the sync service with every request by the name it finds it pending with', async () => {
    await listen.query(`LISTEN "${ASSET_PRICE_RELOAD_CHANNEL}"`);
    // The time zone of a connection changes nothing.
    const elsewhere = new SyncDatabase(
      new Pool({ connectionString: testDatabaseUrl(), options: '-c TimeZone=Asia/Tokyo' }),
    );
    try {
      for (let count = 0; count < 2; count += 1) {
        const heard = await during(() => reloads.request(PRF));
        const pending = await store.pending();
        expect(pending).toEqual([expect.stringMatching(/^\d{16}$/)]);
        expect(await new PriceReloadSyncStore(elsewhere).pending()).toEqual(pending);
        expect(heard.sort()).toEqual([...pending, ...eventOf(PRF)].sort());
      }
    } finally {
      await elsewhere.close();
      await listen.query(`UNLISTEN "${ASSET_PRICE_RELOAD_CHANNEL}"`);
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
      ...[PRICE_RELOAD_ASKED_FUNCTION, PRICE_RELOAD_CHANGED_FUNCTION].flatMap((name) =>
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
    const migration = new AssetPriceReload1799561300000();
    const runner = source.createQueryRunner();
    try {
      await migration.down(runner);
      const gone = `SELECT to_regclass('asset_price_reload') AS "table", to_regproc($1) AS "fn"`;
      for (const name of [PRICE_RELOAD_ASKED_FUNCTION, PRICE_RELOAD_CHANGED_FUNCTION]) {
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
