import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { PriceStore } from '../../src/prices/price.store';
import { PriceAccess, readPriceSyncConfig } from '../../src/sync/prices/price-config';
import { priceJobs } from '../../src/sync/prices/prices.module';
import { PriceWriter } from '../../src/sync/prices/price-writer';
import { freshSchema, syncDatabase } from './support/database';

/** Runs `sql` as `role` in a transaction that is rolled back; answers the error message or 'ok'. */
async function asRole(source: DataSource, role: string, sql: string): Promise<string> {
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

describe('price tables (step 4)', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(() => source.destroy());

  it('lets only the sync service write the prices, and wallet-api read them', async () => {
    const quote = `INSERT INTO "price_quote" VALUES ('btc', 'chf', 1, now(), now())`;
    const point = `INSERT INTO "price_point" VALUES ('btc', 'chf', '1d', now(), 1, now())`;
    expect(await asRole(source, SYNC_ROLE, quote)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, point)).toBe('ok');
    expect(await asRole(source, API_ROLE, quote)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, point)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, `DELETE FROM "price_point"`)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "price_quote"')).toBe('ok');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "price_point"')).toBe('ok');
  });

  it('refuses a price that is not positive', async () => {
    expect(
      await asRole(source, SYNC_ROLE, `INSERT INTO "price_quote" VALUES ('btc', 'chf', 0, now(), now())`),
    ).toContain('check constraint');
  });

  it('writes through the sync service and reads through wallet-api', async () => {
    const db = syncDatabase();
    try {
      const writer = new PriceWriter(db);
      const store = new PriceStore(source);
      await writer.saveQuotes(
        [
          { currency: 'chf', price: 72_000.25 },
          { currency: 'eur', price: 77_000 },
        ],
        new Date('2026-12-01T10:00:00Z'),
      );
      await writer.saveQuotes([{ currency: 'chf', price: 73_000 }], new Date('2026-12-01T10:01:00Z'));
      const quotes = await store.quotes();
      expect(quotes.map(({ currency, price, sourceTime }) => ({ currency, price, sourceTime }))).toEqual([
        { currency: 'chf', price: 73_000, sourceTime: new Date('2026-12-01T10:01:00Z') },
        { currency: 'eur', price: 77_000, sourceTime: new Date('2026-12-01T10:00:00Z') },
      ]);
      expect(quotes[0].syncedAt).toBeInstanceOf(Date);
      // The current price does not start a series: the history job starts it from the source.
      expect(await store.series('chf', '1d')).toBeNull();
      expect(await store.series('eur', 'all')).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('extends every series with the current price and never changes a past point', async () => {
    const db = syncDatabase();
    try {
      const writer = new PriceWriter(db);
      const store = new PriceStore(source);
      // Starts a step of 5 minutes and of an hour.
      const t = 1_800_000_000;
      await writer.addPoints(
        'usd',
        '1d',
        [
          { time: t - 600, price: 1 },
          { time: t - 300, price: 2 },
        ],
        300,
      );
      await writer.addPoints('usd', '1w', [{ time: t - 3600, price: 7 }], 3600);
      await writer.saveQuotes([{ currency: 'usd', price: 3 }], new Date((t + 10) * 1000));
      await writer.saveQuotes([{ currency: 'usd', price: 4 }], new Date((t + 40) * 1000));
      await writer.saveQuotes([{ currency: 'usd', price: 5 }], new Date((t + 300) * 1000));
      // An older price than the newest point does not enter the series.
      await writer.saveQuotes([{ currency: 'usd', price: 9 }], new Date((t + 200) * 1000));
      expect((await store.series('usd', '1d'))?.points).toEqual([
        { time: t - 600, price: 1 },
        { time: t - 300, price: 2 },
        { time: t + 40, price: 4 },
        { time: t + 300, price: 5 },
      ]);
      expect((await store.series('usd', '1w'))?.points).toEqual([
        { time: t - 3600, price: 7 },
        { time: t + 300, price: 5 },
      ]);
      expect(await store.series('usd', 'all')).toBeNull();

      // A step that holds a point takes no source point, at the same second or another one.
      await writer.addPoints(
        'usd',
        '1d',
        [
          { time: t - 900, price: 0.5 },
          { time: t - 600, price: 99 },
          { time: t - 590, price: 42 },
        ],
        300,
      );
      await writer.prune('usd', '1d', t - 400, 900);
      await writer.prune('usd', '1w', t - 400, 10_800);
      const kept = [
        { time: t - 600, price: 1 },
        { time: t - 300, price: 2 },
        { time: t + 40, price: 4 },
        { time: t + 300, price: 5 },
      ];
      expect(await writer.series('usd', '1d')).toEqual(kept);
      expect(await writer.series('usd', '1w')).toEqual([
        { time: t - 3600, price: 7 },
        { time: t + 300, price: 5 },
      ]);
      // The only point before the start stays only when it is close enough; else the start is a hole.
      await writer.prune('usd', '1w', t + 299, 3600);
      expect(await writer.series('usd', '1w')).toEqual([{ time: t + 300, price: 5 }]);

      // The series is as fresh as the write of its newest point, not of any point: a fill of an older step does not
      // make a series fresh whose newest point is old.
      await source.query(
        `UPDATE "price_point" SET "synced_at" = '2020-01-01T00:00:00Z'
         WHERE "currency" = 'usd' AND "resolution" = '1d' AND "time" < to_timestamp($1)`,
        [t],
      );
      expect((await store.series('usd', '1d'))?.syncedAt.getTime()).toBeGreaterThan(Date.parse('2021-01-01'));
      // t + 300 is the newest point of the 1d series (above).
      await source.query(
        `UPDATE "price_point" SET "synced_at" = CASE WHEN "time" = to_timestamp($1) THEN '2020-01-01T00:00:00Z'::timestamptz
           ELSE now() END
         WHERE "currency" = 'usd' AND "resolution" = '1d'`,
        [t + 300],
      );
      expect((await store.series('usd', '1d'))?.syncedAt).toEqual(new Date('2020-01-01T00:00:00Z'));
    } finally {
      await db.close();
    }
  });

  it('keeps the price and the series as they were when a series write fails', async () => {
    const db = syncDatabase();
    // Starts a step of 5 minutes; the failing price lands in the step of the newest point, after its removal.
    const t = 1_800_000_000;
    try {
      await source.query(`CREATE FUNCTION "refuse_13"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW."price" = 13 THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
      await source.query(`CREATE TRIGGER "refuse_13" BEFORE INSERT ON "price_point"
        FOR EACH ROW EXECUTE FUNCTION "refuse_13"()`);
      const writer = new PriceWriter(db);
      const store = new PriceStore(source);
      await writer.addPoints('eur', '1d', [{ time: t + 10, price: 100 }], 300);
      await writer.saveQuotes([{ currency: 'eur', price: 100 }], new Date((t + 10) * 1000));
      await expect(writer.saveQuotes([{ currency: 'eur', price: 13 }], new Date((t + 20) * 1000))).rejects.toThrow(
        'refused',
      );
      expect(await writer.series('eur', '1d')).toEqual([{ time: t + 10, price: 100 }]);
      expect((await store.quotes()).find((quote) => quote.currency === 'eur')).toMatchObject({
        price: 100,
        sourceTime: new Date((t + 10) * 1000),
      });
      await expect(writer.addPoints('eur', '1m', [{ time: t, price: -1 }], 3600)).rejects.toThrow('check constraint');
      expect(await writer.series('eur', '1m')).toEqual([]);
    } finally {
      await source.query(`DROP TRIGGER IF EXISTS "refuse_13" ON "price_point"`);
      await source.query(`DROP FUNCTION IF EXISTS "refuse_13"()`);
      await db.close();
    }
  });

  it('counts a filled point as written at most one step after its own time', async () => {
    const db = syncDatabase();
    try {
      const writer = new PriceWriter(db);
      const store = new PriceStore(source);
      await source.query(`DELETE FROM "price_point" WHERE "currency" = 'chf' AND "resolution" = '1m'`);
      const now = Math.floor(Date.now() / 1000);
      // A stale end filled from the source: the newest point is two hours old, so the series is not fresh.
      await writer.addPoints('chf', '1m', [{ time: now - 7200, price: 1 }], 3600);
      expect((await store.series('chf', '1m'))?.syncedAt).toEqual(new Date((now - 7200 + 3600) * 1000));
      // A point within the last step counts from the time of the write.
      await writer.addPoints('chf', '1m', [{ time: now - 60, price: 2 }], 3600);
      expect((await store.series('chf', '1m'))?.syncedAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect((await store.series('chf', '1m'))?.syncedAt.getTime()).toBeGreaterThan((now - 60) * 1000);
    } finally {
      await db.close();
    }
  });

  it('never empties a series, and fills one that a stop left behind from the source', async () => {
    const db = syncDatabase();
    try {
      const writer = new PriceWriter(db);
      const store = new PriceStore(source);
      // Its own state: one usd 1d point long before the period, no chf and eur 1d series.
      await source.query(`DELETE FROM "price_point" WHERE "resolution" = '1d'`);
      await writer.addPoints(
        'usd',
        '1d',
        [
          { time: 1_800_000_000, price: 4 },
          { time: 1_800_000_300, price: 5 },
        ],
        300,
      );
      // A step of 5 minutes starts here.
      const now = 1_900_000_200;
      const from = now - 86_400;
      await writer.prune('usd', '1d', from, 900);
      expect((await writer.series('usd', '1d')).map((point) => point.time)).toEqual([1_800_000_300]);

      const config = readPriceSyncConfig({
        WALLET_PRICE_URL: 'https://prices.example/simple',
        WALLET_PRICE_HISTORY_URL: 'https://prices.example/chart?c={currency}&d={days}',
        WALLET_PRICE_HOSTS: 'prices.example',
      })!;
      const source1d = Array.from({ length: 289 }, (_, index) => [(from + index * 300) * 1000, 100 + index]);
      const client = {
        getJson: jest.fn(async (_url: URL, _access: PriceAccess, _maxBytes: number) => ({ prices: source1d })),
      };
      const jobs = priceJobs(config, client, writer, () => now * 1000);
      const history = jobs.find((job) => job.name === 'price-history-1d')!;

      // The stale end keeps the current price out until the gap is filled.
      await writer.saveQuotes([{ currency: 'usd', price: 7 }], new Date(now * 1000));
      expect((await writer.series('usd', '1d')).map((point) => point.time)).toEqual([1_800_000_300]);

      await history.run();
      expect(client.getJson).toHaveBeenCalledTimes(3);
      const filled = await store.series('usd', '1d');
      expect(filled?.points).toHaveLength(288);
      expect(filled?.points[0]).toEqual({ time: from, price: 100 });
      expect(filled?.points[287]).toEqual({ time: now - 300, price: 387 });

      await writer.saveQuotes([{ currency: 'usd', price: 7 }], new Date(now * 1000));
      const extended = await writer.series('usd', '1d');
      expect(extended[extended.length - 1]).toEqual({ time: now, price: 7 });
      await history.run();
      expect(client.getJson).toHaveBeenCalledTimes(3);
    } finally {
      await db.close();
    }
  });

  it('migrates down and up again', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'PriceSync%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(await source.query(`SELECT to_regclass('price_quote') AS q, to_regclass('price_point') AS p`)).toEqual([
      { q: null, p: null },
    ]);
    await source.runMigrations();
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "price_quote"')).toBe('ok');
  });
});
