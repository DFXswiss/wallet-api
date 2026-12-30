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

  it('lets the sync service only add prices to price_tick, and wallet-api read them', async () => {
    const tick = `INSERT INTO "price_tick" VALUES ('btc', 'chf', '2000-01-01T00:00:00Z', 1, now())`;
    expect(await asRole(source, SYNC_ROLE, tick)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, `UPDATE "price_tick" SET "price" = 2`)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, `DELETE FROM "price_tick"`)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, 'SELECT * FROM "price_tick"')).toBe('ok');
    expect(await asRole(source, API_ROLE, tick)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, `UPDATE "price_tick" SET "price" = 2`)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, `DELETE FROM "price_tick"`)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "price_tick"')).toBe('ok');
    expect(
      await asRole(source, SYNC_ROLE, `INSERT INTO "price_tick" VALUES ('btc', 'chf', now(), 0, now())`),
    ).toContain('check constraint');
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
      // Every current price stays at its source time; the same source time again (10:01, saved with 73,000 above)
      // changes nothing but the sync time of the current price.
      await source.query(`UPDATE "price_quote" SET "synced_at" = '2020-01-01T00:00:00Z' WHERE "currency" = 'chf'`);
      await writer.saveQuotes([{ currency: 'chf', price: 1 }], new Date('2026-12-01T10:01:00Z'));
      expect((await store.quotes()).find((quote) => quote.currency === 'chf')?.syncedAt.getTime()).toBeGreaterThan(
        Date.parse('2021-01-01'),
      );
      expect(
        await source.query(
          `SELECT "currency", "time", "price" FROM "price_tick" WHERE "asset" = 'btc' AND "time" >= '2026-12-01T10:00:00Z'
             AND "time" < '2026-12-01T10:02:00Z' ORDER BY "time", "currency"`,
        ),
      ).toEqual([
        { currency: 'chf', time: new Date('2026-12-01T10:00:00Z'), price: 72_000.25 },
        { currency: 'eur', time: new Date('2026-12-01T10:00:00Z'), price: 77_000 },
        { currency: 'chf', time: new Date('2026-12-01T10:01:00Z'), price: 73_000 },
      ]);
      // The current price keeps it too: both answer the same price for that source time.
      expect((await store.quotes()).find((quote) => quote.currency === 'chf')?.price).toBe(73_000);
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
      const t = 1_679_040_000;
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
      // The same source time again keeps the price the series holds for it, like price_quote and price_tick; the
      // older source time before did not move the current price back either.
      await writer.saveQuotes([{ currency: 'usd', price: 8 }], new Date((t + 300) * 1000));
      expect((await store.quotes()).find((quote) => quote.currency === 'usd')).toMatchObject({
        price: 5,
        sourceTime: new Date((t + 300) * 1000),
      });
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
    const t = 1_679_040_000;
    try {
      // Earlier tests leave newer eur prices, which this one's older source times would not move.
      await source.query(`DELETE FROM "price_point" WHERE "currency" = 'eur'`);
      await source.query(`DELETE FROM "price_quote" WHERE "currency" = 'eur'`);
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

  it('counts a filled point as written at its own time', async () => {
    const db = syncDatabase();
    try {
      const writer = new PriceWriter(db);
      const store = new PriceStore(source);
      await source.query(`DELETE FROM "price_point" WHERE "currency" = 'chf' AND "resolution" = '1m'`);
      const now = Math.floor(Date.now() / 1000);
      // A stale end filled from the source: the newest point is two hours old, so the series is not fresh.
      await writer.addPoints('chf', '1m', [{ time: now - 7200, price: 1 }], 3600);
      expect((await store.series('chf', '1m'))?.syncedAt).toEqual(new Date((now - 7200) * 1000));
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
          { time: 1_679_040_000, price: 4 },
          { time: 1_679_040_300, price: 5 },
        ],
        300,
      );
      // A step of 5 minutes starts here.
      const now = 1_779_040_200;
      const from = now - 86_400;
      await writer.prune('usd', '1d', from, 900);
      expect((await writer.series('usd', '1d')).map((point) => point.time)).toEqual([1_679_040_300]);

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
      expect((await writer.series('usd', '1d')).map((point) => point.time)).toEqual([1_679_040_300]);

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

  it('keeps the mark of a simulated price with the price, across a change of the source and back', async () => {
    const db = syncDatabase();
    try {
      const real = new PriceWriter(db);
      const simulator = new PriceWriter(db, true);
      const at = (seconds: number) => new Date(1_779_050_000_000 + seconds * 1000);
      const stored = async () =>
        (
          await source.query(
            `SELECT "price", "simulated" FROM "price_quote" WHERE "asset" = 'btc' AND "currency" = 'chf'`,
          )
        )[0];
      await source.query(`DELETE FROM "price_quote" WHERE "currency" = 'chf'`);

      await simulator.saveQuotes([{ currency: 'chf', price: 1 }], at(60));
      expect(await stored()).toEqual({ price: 1, simulated: true });
      // A real price with an older or the same source time replaces neither the price nor its mark.
      await real.saveQuotes([{ currency: 'chf', price: 2 }], at(0));
      await real.saveQuotes([{ currency: 'chf', price: 2 }], at(60));
      expect(await stored()).toEqual({ price: 1, simulated: true });
      await real.saveQuotes([{ currency: 'chf', price: 2 }], at(61));
      expect(await stored()).toEqual({ price: 2, simulated: false });
      // And the other way round.
      await simulator.saveQuotes([{ currency: 'chf', price: 3 }], at(61));
      expect(await stored()).toEqual({ price: 2, simulated: false });
      await simulator.saveQuotes([{ currency: 'chf', price: 3 }], at(120));
      expect(await stored()).toEqual({ price: 3, simulated: true });
    } finally {
      await db.close();
    }
  });

  it('marks the prices stored before as real, and drops the simulated ones with the column', async () => {
    const undo = async () => {
      while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'PriceQuoteSimulated%'`)).length > 0) {
        await source.undoLastMigration();
      }
    };
    await source.query(`DELETE FROM "price_quote"`);
    await source.query(
      `INSERT INTO "price_quote" VALUES ('btc', 'chf', 1, now(), now(), true), ('btc', 'eur', 2, now(), now(), false)`,
    );
    await undo();
    expect(await source.query(`SELECT * FROM "price_quote"`)).toEqual([
      { asset: 'btc', currency: 'eur', price: 2, source_time: expect.any(Date), synced_at: expect.any(Date) },
    ]);
    await source.runMigrations();
    expect(await source.query(`SELECT "currency", "simulated" FROM "price_quote"`)).toEqual([
      { currency: 'eur', simulated: false },
    ]);
  });

  it('takes a stored source time ahead of the clock back to its sync time when price_tick comes', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'PriceTick%'`)).length > 0) {
      await source.undoLastMigration();
    }
    await source.query(`DELETE FROM "price_quote" WHERE "currency" IN ('eur', 'usd', 'gbp')`);
    await source.query(`DELETE FROM "price_point" WHERE "currency" = 'eur' AND "resolution" = 'all'`);
    await source.query(`INSERT INTO "price_quote" VALUES ('btc', 'eur', 1, now() + interval '1 day', now())`);
    await source.query(`INSERT INTO "price_quote" VALUES ('btc', 'usd', 2, '2000-01-01T00:00:00Z', now())`);
    // Past, but after its own sync time.
    await source.query(
      `INSERT INTO "price_quote" VALUES ('btc', 'gbp', 5, '2001-01-01T00:00:00Z', '2000-01-01T00:00:00Z')`,
    );
    await source.query(`INSERT INTO "price_point" VALUES ('btc', 'eur', 'all', '2000-01-01T00:00:00Z', 3, now())`);
    await source.query(`INSERT INTO "price_point" VALUES ('btc', 'eur', 'all', now() + interval '1 day', 4, now())`);
    await source.runMigrations();
    const quotes = await source.query(
      `SELECT "currency", "price", "source_time" = "synced_at" AS "capped", "source_time" FROM "price_quote"
       WHERE "asset" = 'btc' AND "currency" IN ('eur', 'gbp', 'usd') ORDER BY "currency"`,
    );
    expect(quotes[0]).toMatchObject({ currency: 'eur', price: 1, capped: true });
    expect(quotes[1]).toMatchObject({ currency: 'gbp', price: 5, source_time: new Date('2000-01-01T00:00:00Z') });
    // A source time before its sync time stays as it is.
    expect(quotes[2]).toMatchObject({ currency: 'usd', price: 2, source_time: new Date('2000-01-01T00:00:00Z') });
    // A series point ahead of the clock is gone, one in the past stays.
    expect(
      await source.query(
        `SELECT "price" FROM "price_point" WHERE "currency" = 'eur' AND "resolution" = 'all' ORDER BY "time"`,
      ),
    ).toEqual([{ price: 3 }]);
  });

  it('migrates down and up again', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'PriceSync%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(
      await source.query(
        `SELECT to_regclass('price_quote') AS q, to_regclass('price_point') AS p, to_regclass('price_tick') AS t`,
      ),
    ).toEqual([{ q: null, p: null, t: null }]);
    await source.runMigrations();
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "price_quote"')).toBe('ok');
  });
});
