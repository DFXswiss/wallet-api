import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { PriceStore } from '../../src/prices/price.store';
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
      // The current price extends the series; within one step the newer price takes the older one's place.
      const ten = Date.parse('2026-12-01T10:00:00Z') / 1000;
      expect((await store.series('chf', '1d'))?.points).toEqual([{ time: ten + 60, price: 73_000 }]);
      expect((await store.series('eur', '1y'))?.points).toEqual([{ time: ten, price: 77_000 }]);
      expect((await store.series('chf', '1d'))?.syncedAt).toBeInstanceOf(Date);
      expect(await store.series('usd', '1d')).toBeNull();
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
      await writer.addPoints('usd', '1d', [
        { time: t - 600, price: 1 },
        { time: t - 300, price: 2 },
      ]);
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
      expect((await store.series('usd', '1w'))?.points).toEqual([{ time: t + 300, price: 5 }]);
      expect((await store.series('usd', 'all'))?.points).toEqual([{ time: t + 300, price: 5 }]);

      await writer.addPoints('usd', '1d', [
        { time: t - 900, price: 0.5 },
        { time: t - 600, price: 99 },
      ]);
      await writer.prune('usd', '1d', t - 400);
      await writer.prune('usd', '1w', t - 400);
      const kept = [
        { time: t - 600, price: 1 },
        { time: t - 300, price: 2 },
        { time: t + 40, price: 4 },
        { time: t + 300, price: 5 },
      ];
      expect(await writer.series('usd', '1d')).toEqual(kept);
      expect(await writer.series('usd', '1w')).toEqual([{ time: t + 300, price: 5 }]);

      // The series is as fresh as its newest write.
      await source.query(
        `UPDATE "price_point" SET "synced_at" = '2020-01-01T00:00:00Z'
         WHERE "currency" = 'usd' AND "resolution" = '1d' AND "time" < to_timestamp($1)`,
        [t],
      );
      expect((await store.series('usd', '1d'))?.syncedAt.getTime()).toBeGreaterThan(Date.parse('2021-01-01'));
    } finally {
      await db.close();
    }
  });

  it('stores neither the price nor a series point when the price is refused', async () => {
    const db = syncDatabase();
    try {
      const writer = new PriceWriter(db);
      const before = await writer.series('eur', '1m');
      await expect(
        writer.saveQuotes([{ currency: 'eur', price: -1 }], new Date('2027-01-01T00:00:00Z')),
      ).rejects.toThrow();
      await expect(writer.addPoints('eur', '1m', [{ time: 1_700_000_000, price: -1 }])).rejects.toThrow();
      expect(await writer.series('eur', '1m')).toEqual(before);
      expect(before).toHaveLength(1);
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
