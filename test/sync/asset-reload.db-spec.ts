import { Client, Pool } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../../src/live-events/live-events.channel';
import {
  ASSET_RELOADS_PER_DAY,
  ASSET_RELOADS_PER_MINUTE,
  ASSET_RELOAD_ADVISORY_LOCK,
  ASSET_RELOAD_ASKED_FUNCTION,
  ASSET_RELOAD_CHANGED_FUNCTION,
  ASSET_RELOAD_CHANNEL,
  ASSET_RELOAD_TIME_INDEX,
  ASSET_RELOAD_TIME_TRIES,
  AssetReload1799561500000,
} from '../../src/migrations/1799561500000-AssetReload';
import { ASSET_RELOAD_LOCK_TIMEOUT_MS, AssetReloadStore } from '../../src/prices/asset-reload.store';
import { SyncDatabase } from '../../src/sync/database';
import {
  HISTORY_REQUESTS_PER_DAY,
  RELOAD_QUOTE_REQUESTS_PER_DAY,
  RELOAD_REQUESTS_PER_DAY,
  UNLIMITED_RELOADS,
  historyBudget,
  reloadBudget,
} from '../../src/sync/prices/history-budget';
import { PriceStore } from '../../src/prices/price.store';
import { PricesService } from '../../src/prices/prices.service';
import { readPriceSyncConfig } from '../../src/sync/prices/price-config';
import {
  PendingReload,
  PriceReloadDependencies,
  PriceReloadJob,
  PriceReloadStore,
} from '../../src/sync/prices/price-reload';
import { PriceWriter } from '../../src/sync/prices/price-writer';
import { SourceRequestStore } from '../../src/sync/prices/source-requests';
import { pollUntil } from '../support/poll';
import { freshSchema, testDatabaseUrl } from './support/database';
import { MemoryLogger } from './support/fakes';

const PRF = '00000000-0000-4000-8000-0000000000e1';
const PASSWORD = '00000000-0000-4000-8000-0000000000e2';
const eventOf = (account: string) => `${account}:assetReload`;
const UNCHANGED = { result: 'unchanged', reason: null } as const;

describe('the reloads of an asset', () => {
  // Each side acts with the rights of its own role, as the deployed processes do.
  const connectAs = (role: string) =>
    SyncDatabase.connect(
      testDatabaseUrl(),
      new MemoryLogger(),
      (config) => new Pool({ ...config, options: `-c role=${role}` }),
    );
  let source: DataSource;
  let api: SyncDatabase;
  let sync: SyncDatabase;
  let asked: AssetReloadStore;
  let store: PriceReloadStore;
  let listen: Client;
  let received: string[] = [];
  let markers = 0;

  beforeAll(async () => {
    source = await freshSchema();
    api = connectAs(API_ROLE);
    sync = connectAs(SYNC_ROLE);
    asked = new AssetReloadStore(api);
    store = new PriceReloadStore(sync);
    listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    listen.on('notification', ({ payload }) => received.push(payload));
    await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
    await listen.query(`LISTEN "${ASSET_RELOAD_CHANNEL}"`);
  }, 60_000);

  afterAll(async () => {
    await listen?.end();
    await api?.close();
    await sync?.close();
    await source?.destroy();
  });

  beforeEach(async () => {
    await source.query('DELETE FROM "price_request_day"');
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

  /** What the work sent on both channels. */
  async function during(work: () => Promise<unknown>): Promise<string[]> {
    await settle();
    received = [];
    await work();
    await settle();
    return received.slice(0, -1);
  }

  const keys = async () => (await store.pending()).map(({ key }) => key);
  /** What a run of the job does with the requests. */
  const endAll = async () => store.end(await keys(), UNCHANGED);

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

  it.each([
    ['PRF', PRF],
    ['password', PASSWORD],
  ])('run from the request of a %s account to their end, and tell both sides', async (_kind, account) => {
    expect(await asked.newest(account, 'ETH')).toBeNull();
    const heard = await during(() => asked.request(account, 'ETH', 'chf', '1w'));
    const running = await asked.newest(account, 'ETH');
    expect(running).toEqual({
      currency: 'chf',
      period: '1w',
      requestedAt: expect.any(Date),
      doneAt: null,
      result: null,
      reason: null,
    });
    const pending = await store.pending();
    expect(pending).toEqual([
      {
        // The ID of the request, which no other one ever has, and its time.
        key: expect.stringMatching(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:\d{16}$/),
        currency: 'chf',
        period: '1w',
        priceAsset: 'ETH',
        source: 'market',
        quoteAsset: null,
      },
    ]);
    expect(heard.sort()).toEqual([eventOf(account), `price:${pending[0].key}`].sort());
    const end = () => store.end([pending[0].key], { result: 'failed', reason: 'limit' });
    expect(await during(end)).toEqual([eventOf(account)]);
    const done = await asked.newest(account, 'ETH');
    expect(done).toMatchObject({ requestedAt: running.requestedAt, result: 'failed', reason: 'limit' });
    expect(done.doneAt.getTime()).toBeGreaterThanOrEqual(done.requestedAt.getTime());
    expect(await store.pending()).toEqual([]);
    // Ended once: a second end finds nothing and says nothing.
    expect(await during(async () => expect(await end()).toEqual([]))).toEqual([]);
    // The next request starts a new one and clears the end.
    expect(await asked.request(account, 'ETH', 'chf', '1w')).toMatchObject({
      doneAt: null,
      result: null,
      reason: null,
    });
  });

  it('name where the price of the asset comes from, also of one without a price', async () => {
    for (const asset of ['WFPS', 'DEPS', 'dEURO', 'test:BTC']) {
      await asked.request(PRF, asset, 'eur', 'all');
    }
    const found = (await store.pending()).map((row) => [row.priceAsset, row.source, row.quoteAsset]);
    expect(found).toEqual([
      ['FPS', 'contract', 'ZCHF'],
      ['nDEPS', 'contract', null],
      [null, null, null],
      ['btc', 'market', null],
    ]);
  });

  it('are joined by a request for the same series while they run, which costs and tells nothing', async () => {
    const first = await asked.request(PRF, 'ETH', 'chf', '1d');
    const again = async () => {
      for (let count = 0; count < 2 * ASSET_RELOADS_PER_MINUTE; count += 1) {
        expect(await asked.request(PRF, 'ETH', 'chf', '1d')).toEqual(first);
      }
    };
    expect(await during(again)).toEqual([]);
    const [{ accepted_at }] = await source.query('SELECT "accepted_at" FROM "asset_reload"');
    expect(accepted_at).toEqual([first.requestedAt]);
  });

  it('are replaced by a request for another series, whose comparison alone ends them', async () => {
    await asked.request(PRF, 'ETH', 'chf', '1d');
    const began = await keys();
    expect(await during(() => asked.request(PRF, 'ETH', 'usd', '1d'))).toHaveLength(2);
    expect(await during(async () => expect(await store.end(began, UNCHANGED)).toEqual([]))).toEqual([]);
    expect(await asked.newest(PRF, 'ETH')).toMatchObject({ currency: 'usd', doneAt: null });
    expect(await endAll()).toHaveLength(1);
    expect(await asked.newest(PRF, 'ETH')).toMatchObject({ currency: 'usd', result: 'unchanged' });
  });

  it('are limited per account over all assets and instances, and a refused one changes and tells nothing', async () => {
    const other = connectAs(API_ROLE);
    try {
      const stores = [asked, new AssetReloadStore(other)];
      const assets = ['BTC', 'ETH', 'ZCHF', 'FPS'];
      const series = (['chf', 'eur', 'usd'] as const).flatMap((currency) =>
        assets.map((asset) => ({ asset, currency })),
      );
      // Two instances at the same time; each has one request of an account with the database at a time.
      const turns = await Promise.all(
        stores.map(async (instance, turn) => {
          const answers: unknown[] = [];
          for (const [index, { asset, currency }] of series.entries()) {
            if (index % 2 === turn) {
              answers.push(await instance.request(PRF, asset, currency, '1d'));
            }
          }
          return answers;
        }),
      );
      expect(turns.flat().filter((answer) => answer !== null)).toHaveLength(ASSET_RELOADS_PER_MINUTE);
      const before = await source.query('SELECT * FROM "asset_reload" ORDER BY "asset"');
      const refused = async () => {
        for (const instance of stores) {
          expect(await instance.request(PRF, 'ETH', 'chf', '1y')).toBeNull();
          expect(await instance.request(PRF, 'GRT', 'chf', '1y')).toBeNull();
        }
      };
      expect(await during(refused)).toEqual([]);
      expect(await source.query('SELECT * FROM "asset_reload" ORDER BY "asset"')).toEqual(before);
      expect(await asked.request(PASSWORD, 'ETH', 'chf', '1y')).not.toBeNull();
    } finally {
      await other.close();
    }
  });

  describe('of many accounts at once', () => {
    const BUSY = { status: 503, response: { code: 'AssetReloadBusy', retryAfter: 1 } };
    const COUNT = 60;
    let accounts: string[];
    let held: Client;

    beforeEach(async () => {
      const rows: { id: string }[] = await source.query(
        `INSERT INTO "wallet_account" ("id", "seed_protection")
         SELECT md5('many' || n)::uuid, 'prf' FROM generate_series(1, $1::int) n RETURNING "id"`,
        [COUNT],
      );
      accounts = rows.map(({ id }) => id);
      held = new Client({ connectionString: testDatabaseUrl() });
      await held.connect();
      await held.query('BEGIN');
    });

    afterEach(async () => {
      await held.end();
    });

    /** How long the work took, with what it answered. */
    async function timed<T>(work: () => Promise<T>): Promise<{ ms: number; answer: T }> {
      const began = performance.now();
      const answer = await work();
      return { ms: performance.now() - began, answer };
    }

    it('give each request a time of its own, and none waits for another account', async () => {
      // A request of the first account that has not committed: it holds the lock of its account, its row and its time.
      await held.query(
        `INSERT INTO "asset_reload" ("wallet_account_id", "asset", "part", "currency", "period", "requested_at")
         VALUES ($1, 'ETH', 'price', 'chf', '1d', now())`,
        [accounts[0]],
      );
      const others = accounts.slice(1);
      const { ms, answer } = await timed(() =>
        Promise.all(others.map((account) => asked.request(account, 'ETH', 'chf', '1d'))),
      );
      expect(answer.filter((reload) => reload !== null)).toHaveLength(others.length);
      // All of them together, with the pool of this test, in less than one wait for a lock.
      expect(ms).toBeLessThan(ASSET_RELOAD_LOCK_TIMEOUT_MS);
      await held.query('COMMIT');
      const found = await keys();
      expect(found).toHaveLength(COUNT);
      expect(new Set(found).size).toBe(COUNT);
    });

    describe('while the clock of the database stands still', () => {
      /** The instant at which it stands, in microseconds: every request asks at it. */
      const INSTANT = 1_798_675_200_000_000;
      const CLOCK = 'clock_timestamp()';
      /** The function as the migration leaves it. */
      let original: string;

      beforeAll(async () => {
        await source.query('CREATE SCHEMA "stopped"');
        await source.query('GRANT USAGE ON SCHEMA "stopped" TO PUBLIC');
        await source.query(
          `CREATE FUNCTION "stopped"."clock"() RETURNS timestamptz LANGUAGE sql VOLATILE
           AS $$ SELECT timestamptz '1970-01-01 00:00:00+00' + ${INSTANT} * interval '1 microsecond' $$`,
        );
        const [{ text }] = await source.query('SELECT pg_get_functiondef($1::regproc) AS "text"', [
          ASSET_RELOAD_ASKED_FUNCTION,
        ]);
        expect(text.split(CLOCK)).toHaveLength(3);
        original = text;
        await source.query(original.replaceAll(CLOCK, '"stopped"."clock"()'));
      });

      afterAll(async () => {
        if (original) {
          await source.query(original);
        }
        await source.query('DROP SCHEMA IF EXISTS "stopped" CASCADE');
      });

      /** How long after the instant the pending requests have their times, in microseconds. */
      const after = async () =>
        (await keys()).map((key) => Number(key.slice(key.lastIndexOf(':') + 1)) - INSTANT).sort((a, b) => a - b);

      it('never end a request that got the time of one that was replaced, with the result of that one', async () => {
        await asked.request(accounts[0], 'ETH', 'chf', '1d');
        // A run of the job reads the request of the first account, which has the instant.
        const read = await keys();
        expect(await after()).toEqual([0]);
        // The account asks for another series: that request takes the next time, and the instant is free.
        await asked.request(accounts[0], 'ETH', 'usd', '1d');
        expect(await after()).toEqual([1]);
        // The request of another account gets the instant.
        await asked.request(accounts[1], 'ETH', 'eur', '1w');
        expect(await after()).toEqual([0, 1]);
        // The run ends what it read. That request is gone, and the one with its time is another.
        expect(await store.end(read, { result: 'failed', reason: 'limit' })).toEqual([]);
        for (const [account, currency] of [
          [accounts[0], 'usd'],
          [accounts[1], 'eur'],
        ]) {
          expect(await asked.newest(account, 'ETH')).toMatchObject({ currency, doneAt: null, result: null });
        }
        // No request has the ID of another, nor the one its row had before.
        const ids = (await keys()).map((key) => key.slice(0, key.lastIndexOf(':')));
        expect(new Set([...ids, read[0].slice(0, read[0].lastIndexOf(':'))]).size).toBe(3);
        expect(await endAll()).toHaveLength(2);
      });

      it('take the next time that no transaction holds and no row has', async () => {
        // The first request has not committed: its transaction holds its time.
        await held.query(
          `INSERT INTO "asset_reload" ("wallet_account_id", "asset", "part", "currency", "period", "requested_at")
           VALUES ($1, 'ETH', 'price', 'chf', '1d', now())`,
          [accounts[0]],
        );
        expect(await asked.request(accounts[1], 'ETH', 'chf', '1d')).not.toBeNull();
        expect(await after()).toEqual([1]);
        await held.query('COMMIT');
        // Now no lock holds the two times: the rows do.
        expect(await asked.request(accounts[2], 'ETH', 'chf', '1d')).not.toBeNull();
        expect(await after()).toEqual([0, 1, 2]);
      });

      it('take times of their own from many connections at once', async () => {
        const other = connectAs(API_ROLE);
        try {
          const stores = [asked, new AssetReloadStore(other)];
          await Promise.all(accounts.map((account, n) => stores[n % 2].request(account, 'ETH', 'chf', '1d')));
        } finally {
          await other.close();
        }
        expect(await after()).toEqual(accounts.map((_, n) => n));
      });

      it('answer busy when no time is free, and write nothing', async () => {
        await held.query(
          `SELECT pg_advisory_xact_lock(${INSTANT} + n) FROM generate_series(0, ${ASSET_RELOAD_TIME_TRIES - 1}) n`,
        );
        await expect(asked.request(accounts[0], 'ETH', 'chf', '1d')).rejects.toMatchObject(BUSY);
        expect(await asked.newest(accounts[0], 'ETH')).toBeNull();
        await held.query('ROLLBACK');
        expect(await asked.request(accounts[0], 'ETH', 'chf', '1d')).not.toBeNull();
        // The index alone refuses a second row with a time that is stored.
        const twice = () =>
          source.query(
            `INSERT INTO "asset_reload"
               ("wallet_account_id", "asset", "part", "currency", "period", "requested_at", "request_id", "accepted_at")
             SELECT $1::uuid, 'ETH', 'price', 'chf', '1d', "requested_at", gen_random_uuid(), '{}' FROM "asset_reload"`,
            [accounts[1]],
          );
        await source.query(`ALTER TABLE "asset_reload" DISABLE TRIGGER "${ASSET_RELOAD_ASKED_FUNCTION}"`);
        try {
          await expect(twice()).rejects.toThrow(ASSET_RELOAD_TIME_INDEX);
        } finally {
          await source.query(`ALTER TABLE "asset_reload" ENABLE TRIGGER "${ASSET_RELOAD_ASKED_FUNCTION}"`);
        }
      });
    });

    it.each([
      [
        'the lock of its account',
        () =>
          held.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))', [
            ASSET_RELOAD_ADVISORY_LOCK,
            accounts[0],
          ]),
      ],
      [
        'its row, as the end of its reload does',
        () =>
          held.query(
            `UPDATE "asset_reload" SET "done_at" = clock_timestamp(), "result" = 'unchanged'
             WHERE "wallet_account_id" = $1`,
            [accounts[0]],
          ),
      ],
    ])('answer busy within the maximum of the route while %s is held, and write nothing', async (_lock, hold) => {
      await asked.request(accounts[0], 'ETH', 'chf', '1d');
      const before = await source.query('SELECT * FROM "asset_reload"');
      await hold();
      const told = await during(async () => {
        const locked = timed(() => asked.request(accounts[0], 'ETH', 'usd', '1d').catch((error: unknown) => error));
        // A second request of the account while the first is with the database: at once, without a connection.
        const second = await timed(() =>
          asked.request(accounts[0], 'BTC', 'chf', '1d').catch((error: unknown) => error),
        );
        expect(second.answer).toMatchObject(BUSY);
        expect(second.ms).toBeLessThan(50);
        // Another account is not held up.
        const other = await timed(() => asked.request(accounts[1], 'ETH', 'chf', '1d'));
        expect(other.answer).not.toBeNull();
        expect(other.ms).toBeLessThan(ASSET_RELOAD_LOCK_TIMEOUT_MS);
        const { ms, answer } = await locked;
        expect(answer).toMatchObject(BUSY);
        expect(ms).toBeGreaterThanOrEqual(ASSET_RELOAD_LOCK_TIMEOUT_MS - 20);
        expect(ms).toBeLessThan(500);
      });
      // Only the other account's request was told.
      expect(told).toHaveLength(2);
      expect(told).toContain(eventOf(accounts[1]));
      await held.query('ROLLBACK');
      expect(await source.query('SELECT * FROM "asset_reload" WHERE "wallet_account_id" = $1', [accounts[0]])).toEqual(
        before,
      );
      // Free again: the next request of the account is taken.
      expect(await asked.request(accounts[0], 'ETH', 'usd', '1d')).toMatchObject({ currency: 'usd', doneAt: null });
    });
  });

  it('are free again a minute and a day later', async () => {
    const age = (count: number, ago: string) =>
      source.query(
        `UPDATE "asset_reload" SET "accepted_at" = ARRAY(SELECT now() - $2::interval FROM generate_series(1, $1::int))`,
        [count, ago],
      );
    await asked.request(PRF, 'ETH', 'chf', '1d');
    await endAll();
    await age(ASSET_RELOADS_PER_MINUTE, '59 seconds');
    expect(await asked.request(PRF, 'BTC', 'chf', '1d')).toBeNull();
    await age(ASSET_RELOADS_PER_MINUTE, '60 seconds');
    expect(await asked.request(PRF, 'ETH', 'chf', '1d')).not.toBeNull();
    await endAll();
    await age(ASSET_RELOADS_PER_DAY, '23 hours');
    expect(await asked.request(PRF, 'ETH', 'chf', '1d')).toBeNull();
    await age(ASSET_RELOADS_PER_DAY, '24 hours');
    expect(await asked.request(PRF, 'ETH', 'chf', '1d')).not.toBeNull();
    const [{ accepted_at }] = await source.query('SELECT "accepted_at" FROM "asset_reload"');
    expect(accepted_at).toHaveLength(1);
  });

  it('give each side its own columns, and go with the account', async () => {
    await asked.request(PRF, 'ETH', 'chf', '1d');
    const insert = (columns: string, values: string) =>
      `INSERT INTO "asset_reload" ("wallet_account_id", "asset", "part", "currency", "period", "requested_at"${columns})
       VALUES ('${PASSWORD}', 'ETH', 'price', 'chf', '1d', now()${values})`;
    for (const [role, sql, answer] of [
      [API_ROLE, insert('', ''), 'ok'],
      [API_ROLE, insert(', "done_at", "result"', `, now(), 'changed'`), 'permission denied'],
      [API_ROLE, insert(', "accepted_at"', `, '{}'`), 'permission denied'],
      [API_ROLE, insert(', "request_id"', ', gen_random_uuid()'), 'permission denied'],
      [API_ROLE, `UPDATE "asset_reload" SET "period" = '1w'`, 'ok'],
      [API_ROLE, 'UPDATE "asset_reload" SET "request_id" = gen_random_uuid()', 'permission denied'],
      [SYNC_ROLE, 'UPDATE "asset_reload" SET "request_id" = gen_random_uuid()', 'permission denied'],
      [API_ROLE, `UPDATE "asset_reload" SET "done_at" = now(), "result" = 'changed'`, 'permission denied'],
      [API_ROLE, `UPDATE "asset_reload" SET "accepted_at" = '{}'`, 'permission denied'],
      [API_ROLE, 'DELETE FROM "asset_reload"', 'permission denied'],
      [SYNC_ROLE, insert('', ''), 'permission denied'],
      [SYNC_ROLE, 'UPDATE "asset_reload" SET "requested_at" = now()', 'permission denied'],
      [SYNC_ROLE, `UPDATE "asset_reload" SET "accepted_at" = '{}'`, 'permission denied'],
      ...[ASSET_RELOAD_ASKED_FUNCTION, ASSET_RELOAD_CHANGED_FUNCTION].flatMap((name) =>
        [API_ROLE, SYNC_ROLE].map((role) => [role, `SELECT "${name}"()`, 'permission denied']),
      ),
    ]) {
      expect([sql, await asRole(role, sql)]).toEqual([sql, expect.stringContaining(answer)]);
    }
    await source.query('DELETE FROM "wallet_account" WHERE "id" = $1', [PRF]);
    expect(await asked.newest(PRF, 'ETH')).toBeNull();
  });

  it.each([
    ['an unknown part', `'ETH', 'position', 'chf', '1d'`],
    ['a price without a currency', `'ETH', 'price', NULL, '1d'`],
    ['a price without a period', `'ETH', 'price', 'chf', NULL`],
    ['another currency', `'ETH', 'price', 'gbp', '1d'`],
    ['another period', `'ETH', 'price', 'chf', '1h'`],
    ['a key that is none', `'a b', 'price', 'chf', '1d'`],
  ])('refuse %s', async (_case, values) => {
    const sql = `INSERT INTO "asset_reload" ("wallet_account_id", "asset", "part", "currency", "period", "requested_at")
      VALUES ('${PRF}', ${values}, now())`;
    await expect(api.query(sql)).rejects.toThrow('check constraint');
  });

  it.each([
    ['an end without a result', `"done_at" = now()`],
    ['a failure without a reason', `"done_at" = now(), "result" = 'failed'`],
    ['a reason without a failure', `"done_at" = now(), "result" = 'changed', "reason" = 'limit'`],
    ['a reason while it runs', `"reason" = 'limit'`],
  ])('refuse %s', async (_case, set) => {
    await asked.request(PRF, 'ETH', 'chf', '1d');
    await expect(sync.query(`UPDATE "asset_reload" SET ${set}`)).rejects.toThrow('check constraint');
  });

  it('count their requests to the source with the others, and take none of the history job', async () => {
    const writer = new PriceWriter(sync);
    const reload = reloadBudget(writer);
    const day = async () => (await source.query('SELECT "count", "reloads" FROM "price_request_day"'))[0];
    expect(await reload.quotes()).toBe(true);
    expect(await day()).toEqual({ count: 1, reloads: 1 });
    expect(await historyBudget(writer).take()).toBe('granted');
    expect(await day()).toEqual({ count: 2, reloads: 1 });
    const used = (reloads: number, history: number) =>
      source.query(`UPDATE "price_request_day" SET "reloads" = $1::int, "count" = $1::int + $2::int, "recent" = '{}'`, [
        reloads,
        history,
      ]);
    await used(RELOAD_QUOTE_REQUESTS_PER_DAY - 1, HISTORY_REQUESTS_PER_DAY);
    // At the same time, as two instances would ask: one more is left for the current prices.
    const answers = await Promise.all([reload.quotes(), reloadBudget(new PriceWriter(sync)).quotes()]);
    expect(answers.sort()).toEqual([false, true]);
    expect(await reload.history()).toBe(true);
    await used(RELOAD_REQUESTS_PER_DAY - 1, HISTORY_REQUESTS_PER_DAY - 1);
    expect(await reload.history()).toBe(true);
    expect(await reload.history()).toBe(false);
    expect(await historyBudget(writer).take()).toBe('granted');
    expect(await historyBudget(writer).take()).toBe('day');
    const total = HISTORY_REQUESTS_PER_DAY + RELOAD_REQUESTS_PER_DAY;
    expect(await day()).toEqual({ count: total, reloads: RELOAD_REQUESTS_PER_DAY });
  });

  it('see a change of a current price, and none of its source time', async () => {
    const writer = new PriceWriter(sync);
    const save = (price: number, time: string) =>
      writer.saveQuotes([{ asset: 'ETH', quotes: [{ currency: 'chf', price }], sourceTime: new Date(time) }]);
    expect(await writer.quoteState('ETH')).toBe('');
    await save(3000.5, '2026-12-01T10:00:00Z');
    const before = await writer.quoteState('ETH');
    await save(3000.5, '2026-12-01T10:01:00Z');
    expect(await writer.quoteState('ETH')).toBe(before);
    await save(3000.6, '2026-12-01T10:02:00Z');
    expect(await writer.quoteState('ETH')).not.toBe(before);
  });

  it('write nothing inside the pause of the source: the Bitcoin price route answers as without them', async () => {
    const writer = new PriceWriter(sync);
    const route = new PricesService(new PriceStore(source));
    const started = Date.now();
    const second = Math.floor(started / 1000);
    let now = started;
    let isDown = false;
    let cache: 'fresh' | 'hit' | 'stale' = 'fresh';
    let pending: PendingReload[] = [];
    const price = { chf: 71_000, eur: 76_000, usd: 88_000, last_updated_at: second };
    const chart = {
      prices: [
        [(second - 900) * 1000, 70_000],
        [(second - 600) * 1000, 70_500],
      ],
    };
    const getJson = jest.fn(async (url: URL) => {
      if (isDown) {
        throw new Error('503');
      }
      return url.pathname.endsWith('market_chart') ? chart : { bitcoin: price };
    });
    const config = readPriceSyncConfig({
      WALLET_PRICE_URL: 'https://prices.example/api/v3/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd',
      WALLET_PRICE_HISTORY_URL:
        'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency={currency}&days={days}',
      WALLET_PRICE_HOSTS: 'prices.example',
    });
    const contracts = { store: { read: async () => null, accept: async () => 'stored' }, writer };
    const ended: unknown[] = [];
    const job = new PriceReloadJob({
      reloads: {
        pending: async () => pending,
        end: async (keys, { result, reason }) => {
          pending = [];
          ended.push([result, reason]);
          return [...keys];
        },
      },
      // The record of the requests is that of the database, which every job and instance shares.
      source: {
        config,
        // Behind the price proxy, which says of each answer where it comes from.
        client: { getJson, getAnswer: async (url: URL) => ({ body: await getJson(url), cache }) },
        requests: new SourceRequestStore(sync),
        writer,
        budget: UNLIMITED_RELOADS,
        contracts,
      } as unknown as NonNullable<PriceReloadDependencies['source']>,
      log: new MemoryLogger(),
      stopping: () => false,
      now: () => now,
    });
    const reload = async (key: string) => {
      pending = [{ key, currency: 'chf', period: '1d', priceAsset: 'btc', source: 'market', quoteAsset: null }];
      await job.run();
    };
    /** Lets `ms` pass for the job and for what is stored. */
    const pass = async (ms: number) => {
      now += ms;
      for (const table of ['price_quote', 'price_point']) {
        await source.query(
          `UPDATE "${table}" SET "synced_at" = "synced_at" - $1::double precision * interval '1 millisecond'
           WHERE "asset" = 'btc'`,
          [ms],
        );
      }
      // The requests to the source were sent that much earlier as well.
      await source.query(
        `UPDATE "price_source_request" SET "asked_at" = "asked_at" - $1::double precision * interval '1 millisecond',
           "answered_at" = "answered_at" - $1::double precision * interval '1 millisecond'`,
        [ms],
      );
    };
    const clear = async () => {
      await source.query(`DELETE FROM "price_source_request"`);
      await source.query(`DELETE FROM "price_quote" WHERE "asset" = 'btc'`);
      await source.query(`DELETE FROM "price_point" WHERE "asset" = 'btc'`);
    };
    const points = () =>
      source.query(
        `SELECT "resolution", "currency", "time", "synced_at" FROM "price_point" WHERE "asset" = 'btc'
         ORDER BY "resolution", "currency", "time"`,
      );
    await clear();
    try {
      // The source answers: the price is read and fresh.
      await reload('1');
      expect(getJson).toHaveBeenCalledTimes(2);
      expect(await route.prices()).toMatchObject({ bitcoin: { chf: 71_000 }, stale: false });
      // 59 seconds later the provider is down, and the price is still within its limit of 120 seconds.
      await pass(59_000);
      isDown = true;
      expect((await route.prices()).stale).toBe(false);
      // What the route says 170 seconds after the answer, without a reload:
      const at170 = Date.now() + 111_000;
      const without = await route.prices(at170);
      expect(without.stale).toBe(true);
      expect(without.ageSeconds).toBeGreaterThanOrEqual(170);
      const stored = await points();
      expect(stored.length).toBeGreaterThan(0);
      // A reload inside the pause asks the source for nothing and says so. It stores nothing, not a row and not a sync
      // time: the route says exactly what it said.
      await reload('2');
      expect(getJson).toHaveBeenCalledTimes(2);
      expect(ended).toEqual([
        ['changed', null],
        ['failed', 'limit'],
      ]);
      expect(await route.prices(at170)).toEqual(without);
      expect(await points()).toEqual(stored);
      // One after the pause asks, fails, and writes nothing.
      await pass(1_000);
      const after = await route.prices(at170);
      await reload('3');
      expect(getJson.mock.calls.length).toBeGreaterThan(2);
      expect(ended[2]).toEqual(['failed', 'source_failed']);
      expect(await route.prices(at170)).toEqual(after);
      const kept = stored.map((point) => ({ ...point, synced_at: expect.any(Date) }));
      expect(await points()).toEqual(kept);
      // The provider stays down for the proxy, which answers with HTTP 200 all the same: first out of its cache, then
      // with a stale copy. Neither is an answer of the source to the reload: it fails and writes nothing.
      isDown = false;
      for (const [key, status, reason] of [
        ['4', 'hit', 'limit'],
        ['5', 'stale', 'source_failed'],
      ] as const) {
        cache = status;
        await reload(key);
        expect(ended[ended.length - 1]).toEqual(['failed', reason]);
        expect(await route.prices(at170)).toEqual(after);
        expect(await points()).toEqual(kept);
      }
      // Neither held the URL back: the next answer of the source itself is compared and stored.
      cache = 'fresh';
      await reload('6');
      expect((ended[5] as unknown[])[1]).toBeNull();
      expect((await route.prices()).stale).toBe(false);
    } finally {
      await clear();
    }
  });

  it('go with their migration and come back', async () => {
    const migration = new AssetReload1799561500000();
    const runner = source.createQueryRunner();
    try {
      await migration.down(runner);
      const gone = `SELECT to_regclass('asset_reload') AS "table", to_regproc($1) AS "fn"`;
      for (const name of [ASSET_RELOAD_ASKED_FUNCTION, ASSET_RELOAD_CHANGED_FUNCTION]) {
        expect(await runner.query(gone, [name])).toEqual([{ table: null, fn: null }]);
      }
      // The columns a build before this migration knows, and a day it counted.
      await runner.query(`INSERT INTO "price_request_day" ("day", "count", "recent") VALUES ('2026-12-31', 5, '{}')`);
      await migration.up(runner);
      expect(await runner.query('SELECT "count", "reloads" FROM "price_request_day"')).toEqual([
        { count: 5, reloads: 0 },
      ]);
      expect(await during(() => asked.request(PRF, 'ETH', 'chf', '1d'))).toHaveLength(2);
      expect(await during(endAll)).toEqual([eventOf(PRF)]);
    } finally {
      await runner.release();
    }
  });
});
