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

      await writer.replaceSeries('chf', '1d', [
        { time: 1_700_000_000, price: 1 },
        { time: 1_700_000_300, price: 2 },
      ]);
      await writer.replaceSeries('chf', '1w', [{ time: 1_700_000_000, price: 9 }]);
      await writer.replaceSeries('chf', '1d', [
        { time: 1_700_000_600, price: 3 },
        { time: 1_700_000_300, price: 2.5 },
      ]);
      const series = await store.series('chf', '1d');
      expect(series?.points).toEqual([
        { time: 1_700_000_300, price: 2.5 },
        { time: 1_700_000_600, price: 3 },
      ]);
      expect(series?.syncedAt).toBeInstanceOf(Date);
      expect((await store.series('chf', '1w'))?.points).toEqual([{ time: 1_700_000_000, price: 9 }]);
      expect(await store.series('eur', '1d')).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('keeps the old series when the replacement fails', async () => {
    const db = syncDatabase();
    try {
      const writer = new PriceWriter(db);
      await writer.replaceSeries('usd', '1m', [{ time: 1_700_000_000, price: 5 }]);
      await expect(writer.replaceSeries('usd', '1m', [{ time: 1_700_000_000, price: -1 }])).rejects.toThrow();
      expect((await new PriceStore(source).series('usd', '1m'))?.points).toEqual([{ time: 1_700_000_000, price: 5 }]);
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
