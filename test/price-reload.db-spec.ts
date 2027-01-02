import { Client, Pool } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../src/database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../src/live-events/live-events.channel';
import {
  AssetPriceReload1799561700000,
  PRICE_RELOADS_PER_MINUTE,
  PRICE_RELOAD_ASKED_FUNCTION,
  PRICE_RELOAD_CHANGED_FUNCTION,
} from '../src/migrations/1799561700000-AssetPriceReload';
import { PriceReloadStore } from '../src/prices/price-reload.store';
import { SyncDatabase } from '../src/sync/database';
import { PriceReloadSyncStore, PriceReloads, RELOAD_BOUND_MS } from '../src/sync/prices/price-reloads';
import { SOURCE_CACHE_MS, SOURCE_REQUEST_MS, requestKey } from '../src/sync/prices/source-requests';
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
  /** The names of the reloads nobody ended yet. */
  const pendingKeys = async (from = store) => (await from.pending()).map(({ key }) => key);
  /** What a run of the quote job does with the reloads its answer ends. */
  const complete = async () => store.end(await pendingKeys(), 'unchanged', null);
  const rowOf = (account: string) => source.query(`SELECT * FROM ${TABLE} WHERE "wallet_account_id" = $1`, [account]);
  const running = { requestedAt: expect.any(Date), doneAt: null, result: null, reason: null };

  it('tells the account of its request and of the end, and starts a new reload with the next request', async () => {
    expect(await reloads.newest(PRF)).toBeNull();
    expect(await pendingKeys()).toEqual([]);
    expect(await during(() => reloads.request(PRF))).toEqual(eventOf(PRF));
    expect(await reloads.newest(PRF)).toEqual(running);
    expect(await during(complete)).toEqual(eventOf(PRF));
    const done = await reloads.newest(PRF);
    expect(done).toMatchObject({ result: 'unchanged', reason: null });
    expect(done.doneAt.getTime()).toBeGreaterThanOrEqual(done.requestedAt.getTime());
    expect(await pendingKeys()).toEqual([]);
    // The next request clears the end and its result.
    const next = await reloads.request(PRF);
    expect(next).toEqual(running);
    expect(next.requestedAt.getTime()).toBeGreaterThanOrEqual(done.doneAt.getTime());
    const keys = await pendingKeys();
    expect(await during(() => store.end(keys, 'failed', 'limit'))).toEqual(eventOf(PRF));
    expect(await reloads.newest(PRF)).toMatchObject({ doneAt: expect.any(Date), result: 'failed', reason: 'limit' });
  });

  it('keeps the end, its result and its reason together', async () => {
    await reloads.request(PRF);
    const set = (values: string) => asRole(SYNC_ROLE, `UPDATE ${TABLE} SET ${values}`);
    for (const [values, answer] of [
      [`"done_at" = now()`, 'CHK_asset_price_reload_end'],
      [`"result" = 'changed'`, 'CHK_asset_price_reload_end'],
      [`"done_at" = now(), "result" = 'changed', "reason" = 'limit'`, 'CHK_asset_price_reload_end'],
      [`"done_at" = now(), "result" = 'failed'`, 'CHK_asset_price_reload_end'],
      [`"done_at" = now(), "result" = 'done'`, 'asset_price_reload_result_check'],
      [`"done_at" = now(), "result" = 'failed', "reason" = 'no_price'`, 'asset_price_reload_reason_check'],
      [`"done_at" = now(), "result" = 'changed'`, 'ok'],
      [`"done_at" = now(), "result" = 'unchanged'`, 'ok'],
      [`"done_at" = now(), "result" = 'failed', "reason" = 'limit'`, 'ok'],
      [`"done_at" = now(), "result" = 'failed', "reason" = 'source_failed'`, 'ok'],
    ]) {
      expect([values, await set(values)]).toEqual([values, expect.stringContaining(answer)]);
    }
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
    expect(await during(async () => expect(await reloads.request(account)).toBeNull())).toEqual([]);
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
    const began = await pendingKeys();
    await reloads.request(PASSWORD);
    expect(await during(() => store.end(began, 'changed', null))).toEqual(eventOf(PRF));
    expect((await reloads.newest(PASSWORD)).doneAt).toBeNull();
    // The account asks again while a run is in flight: that run ends nothing of it.
    const found = await pendingKeys();
    const joined = await reloads.request(PASSWORD);
    expect(await during(async () => expect(await store.end(found, 'changed', null)).toEqual([]))).toEqual([]);
    expect(await reloads.newest(PASSWORD)).toEqual(joined);
    const next = await pendingKeys();
    expect(BigInt(next[0])).toBeGreaterThan(BigInt(found[0]));
    expect(await during(complete)).toEqual(eventOf(PASSWORD));
  });

  it('names every request by its time and wakes nobody but the account', async () => {
    // The time zone of a connection changes nothing.
    const elsewhere = new SyncDatabase(
      new Pool({ connectionString: testDatabaseUrl(), options: '-c TimeZone=Asia/Tokyo' }),
    );
    try {
      for (let count = 0; count < 2; count += 1) {
        const heard = await during(() => reloads.request(PRF));
        const pending = await store.pending();
        expect(pending).toEqual([{ key: expect.stringMatching(/^\d{16}$/), requestedAt: expect.any(Number) }]);
        // The time of the request in ms is that of its name in microseconds, and not after the clock that is read next.
        expect(Math.floor(pending[0].requestedAt)).toBe(Number(BigInt(pending[0].key) / 1000n));
        expect(pending[0].requestedAt).toBeLessThanOrEqual((await store.sight(null)).now);
        expect(await pendingKeys(new PriceReloadSyncStore(elsewhere))).toEqual([pending[0].key]);
        expect(heard).toEqual(eventOf(PRF));
      }
    } finally {
      await elsewhere.close();
    }
  });

  describe('a reload and the answers of the source', () => {
    const URL_KEY = requestKey(new URL('https://prices.example/api/v3/simple/price?ids=bitcoin'));
    let log: MemoryLogger;
    let tracker: PriceReloads;

    /** The record of the URL: its newest answer was read `answeredAgo` ms ago; a request began `askedAgo` ms ago. */
    const record = (answeredAgo: number | null, askedAgo: number | null = null) =>
      source.query(
        `INSERT INTO "price_source_request" ("request", "asked_at", "answered_at")
         VALUES ($1, clock_timestamp() - $2 * interval '1 millisecond', clock_timestamp() - $3 * interval '1 millisecond')
         ON CONFLICT ("request") DO UPDATE SET "asked_at" = EXCLUDED."asked_at", "answered_at" = EXCLUDED."answered_at"`,
        [URL_KEY, askedAgo, answeredAgo],
      );
    /** Stores a price of Bitcoin, as the writer does for an answer with a newer one. */
    const price = (chf: number) =>
      source.query(
        `INSERT INTO "price_quote" ("asset", "currency", "price", "source_time", "synced_at")
         VALUES ('btc', 'chf', $1, clock_timestamp(), clock_timestamp())
         ON CONFLICT ("asset", "currency") DO UPDATE SET "price" = EXCLUDED."price", "source_time" = EXCLUDED."source_time"`,
        [chf],
      );
    /** Makes the request of the account older, which only the owner of the table can, past its trigger. */
    const age = async (account: string, ms: number) => {
      await source.query(`ALTER TABLE ${TABLE} DISABLE TRIGGER "${PRICE_RELOAD_ASKED_FUNCTION}"`);
      try {
        await source.query(
          `UPDATE ${TABLE} SET "requested_at" = "requested_at" - $2 * interval '1 millisecond'
           WHERE "wallet_account_id" = $1`,
          [account, ms],
        );
      } finally {
        await source.query(`ALTER TABLE ${TABLE} ENABLE TRIGGER "${PRICE_RELOAD_ASKED_FUNCTION}"`);
      }
    };

    beforeEach(async () => {
      await source.query('DELETE FROM "price_source_request"; DELETE FROM "price_quote"');
      log = new MemoryLogger();
      tracker = new PriceReloads(store, log, 'price-quotes');
    });

    afterAll(() => source.query('DELETE FROM "price_source_request"; DELETE FROM "price_quote"'));

    it('ends a request with the next answer that is read from the source after it: changed, then unchanged', async () => {
      // The newest answer of the URL is older than the cache of the proxy lives: the next request reaches the source.
      await record(SOURCE_CACHE_MS + 1000);
      await price(70_000);
      await reloads.request(PRF);
      const run = await tracker.open(URL_KEY);
      expect(run.reloads).toEqual(await pendingKeys());
      // Nothing ends before the prices of the answer are stored.
      expect(await reloads.newest(PRF)).toEqual(running);
      await price(70_001);
      expect(await during(() => tracker.complete(run))).toEqual(eventOf(PRF));
      expect(await reloads.newest(PRF)).toMatchObject({ doneAt: expect.any(Date), result: 'changed', reason: null });
      // The next one finds the same prices stored after its answer.
      await record(SOURCE_CACHE_MS + 1000);
      await reloads.request(PRF);
      await tracker.complete(await tracker.open(URL_KEY));
      expect(await reloads.newest(PRF)).toMatchObject({ result: 'unchanged', reason: null });
      expect(log.entries).toEqual([]);
    });

    it('ends a request on a source without a cache with the next answer, and one of a URL never asked before', async () => {
      await record(0);
      await reloads.request(PRF);
      // The simulator: no URL is named, and no record counts.
      expect((await tracker.open(null)).reloads).toHaveLength(1);
      await source.query('DELETE FROM "price_source_request"');
      await reloads.request(PASSWORD);
      expect((await new PriceReloads(store, log, 'price-quotes').open(URL_KEY)).reloads).toHaveLength(2);
    });

    it('does not end a request with an answer that may come from a cache filled before it', async () => {
      // An answer was read just short of a cache lifetime before the run that first finds the request.
      await record(SOURCE_CACHE_MS - 2000);
      await reloads.request(PRF);
      expect(await tracker.open(URL_KEY)).toMatchObject({ reloads: [] });
      expect(await reloads.newest(PRF)).toEqual(running);
      // The job reads a further answer, which the proxy may have taken from that cache: it moves nothing for the request.
      await record(0);
      expect((await tracker.open(URL_KEY)).reloads).toEqual([]);
      // Once the cache that was filled before the request is gone, the next request is a comparison for it, whatever
      // was read meanwhile; a request made only now still waits.
      await new Promise((resolve) => setTimeout(resolve, 2200));
      await record(0);
      await reloads.request(PASSWORD);
      const keys = await pendingKeys();
      expect((await tracker.open(URL_KEY)).reloads).toEqual([keys[0]]);
      expect(log.entries).toEqual([]);
    });

    it('does not end a request while a request to the URL that began before it may still be answered', async () => {
      await record(SOURCE_CACHE_MS + 1000, SOURCE_REQUEST_MS - 5000);
      await reloads.request(PRF);
      expect((await tracker.open(URL_KEY)).reloads).toEqual([]);
      // A request that began longer ago than one can take is over.
      await record(SOURCE_CACHE_MS + 1000, SOURCE_REQUEST_MS + 1000);
      expect((await new PriceReloads(store, log, 'price-quotes').open(URL_KEY)).reloads).toHaveLength(1);
    });

    it('ends a request as failed when no such answer came within the bound, with the reason', async () => {
      // The source answered after the request, but the answer may have come from the cache: the pause of the source.
      await record(1000);
      await reloads.request(PRF);
      expect((await tracker.open(URL_KEY)).reloads).toEqual([]);
      await age(PRF, RELOAD_BOUND_MS - 5000);
      expect((await tracker.open(URL_KEY)).reloads).toEqual([]);
      expect(await reloads.newest(PRF)).toEqual(running);
      await age(PRF, 6000);
      await record(0);
      expect(await during(async () => expect((await tracker.open(URL_KEY)).reloads).toEqual([]))).toEqual(eventOf(PRF));
      expect(await reloads.newest(PRF)).toMatchObject({ doneAt: expect.any(Date), result: 'failed', reason: 'limit' });
      // The source gave no answer since the request.
      await reloads.request(PASSWORD);
      await age(PASSWORD, RELOAD_BOUND_MS + 1000);
      await record(RELOAD_BOUND_MS + 2000);
      expect(await during(() => tracker.open(URL_KEY))).toEqual(eventOf(PASSWORD));
      expect(await reloads.newest(PASSWORD)).toMatchObject({ result: 'failed', reason: 'source_failed' });
      expect(log.entries.map(({ message, fields }) => [message, fields])).toEqual([
        ['price reloads ended without a comparison', { job: 'price-quotes', reloads: 1, reason: 'limit' }],
        ['price reloads ended without a comparison', { job: 'price-quotes', reloads: 1, reason: 'source_failed' }],
      ]);
    });
  });

  it('lets each side write its own columns only, and goes with the account', async () => {
    const insert = (columns: string, values: string) => `INSERT INTO ${TABLE} (${columns}) VALUES (${values})`;
    const asked = insert('"wallet_account_id", "requested_at"', `'${PASSWORD}', now()`);
    await reloads.request(PRF);
    for (const [role, sql, answer] of [
      [API_ROLE, asked, 'ok'],
      [API_ROLE, `UPDATE ${TABLE} SET "requested_at" = now()`, 'ok'],
      [API_ROLE, `UPDATE ${TABLE} SET "done_at" = now()`, 'permission denied'],
      [API_ROLE, `UPDATE ${TABLE} SET "result" = 'changed'`, 'permission denied'],
      [API_ROLE, `UPDATE ${TABLE} SET "reason" = 'limit'`, 'permission denied'],
      [API_ROLE, `UPDATE ${TABLE} SET "accepted_at" = '{}'`, 'permission denied'],
      [API_ROLE, insert('"wallet_account_id", "requested_at", "done_at"', `'${PASSWORD}', now(), now()`), 'permission'],
      [API_ROLE, `DELETE FROM ${TABLE}`, 'permission denied'],
      [SYNC_ROLE, `SELECT * FROM ${TABLE}`, 'ok'],
      [SYNC_ROLE, `UPDATE ${TABLE} SET "done_at" = now(), "result" = 'failed', "reason" = 'limit'`, 'ok'],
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
    const migration = new AssetPriceReload1799561700000();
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
