import { Client, Pool } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../../src/live-events/live-events.channel';
import {
  ASSET_RELOADS_PER_DAY,
  ASSET_RELOADS_PER_MINUTE,
  ASSET_RELOAD_ASKED_FUNCTION,
  ASSET_RELOAD_CHANGED_FUNCTION,
  ASSET_RELOAD_CHANNEL,
  AssetReload1799561300000,
} from '../../src/migrations/1799561300000-AssetReload';
import { AssetReloadStore } from '../../src/prices/asset-reload.store';
import { SyncDatabase } from '../../src/sync/database';
import {
  HISTORY_REQUESTS_PER_DAY,
  RELOAD_QUOTE_REQUESTS_PER_DAY,
  RELOAD_REQUESTS_PER_DAY,
  historyBudget,
  reloadBudget,
} from '../../src/sync/prices/history-budget';
import { PriceReloadStore } from '../../src/sync/prices/price-reload';
import { PriceWriter } from '../../src/sync/prices/price-writer';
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
  });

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
        key: expect.stringMatching(/^\d{16}$/),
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
      const answers = await Promise.all(
        series.map(({ asset, currency }, index) => stores[index % 2].request(PRF, asset, currency, '1d')),
      );
      expect(answers.filter((answer) => answer !== null)).toHaveLength(ASSET_RELOADS_PER_MINUTE);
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
      [API_ROLE, `UPDATE "asset_reload" SET "period" = '1w'`, 'ok'],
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

  it('go with their migration and come back', async () => {
    const migration = new AssetReload1799561300000();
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
