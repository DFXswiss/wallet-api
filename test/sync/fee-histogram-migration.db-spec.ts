import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { FeeHistogram1799200000000 } from '../../src/migrations/1799200000000-FeeHistogram';
import { freshSchema } from './support/database';

const columns = (source: DataSource) =>
  source.query(
    `SELECT "table_name" AS "table" FROM information_schema.columns WHERE "column_name" = 'mempool_histogram'`,
  );

const insert = (source: DataSource, histogram: string | null) =>
  source.query(
    `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "mempool_histogram", "synced_at")
     VALUES ('BitcoinRegtest', '{}', $1, now())
     ON CONFLICT ("blockchain") DO UPDATE SET "mempool_histogram" = $1`,
    [histogram],
  );

describe('migration FeeHistogram1799200000000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(async () => {
    await source?.destroy();
  });

  it('adds the histogram column, readable by wallet-api and writable by the sync service, only for lists', async () => {
    expect(await columns(source)).toEqual([{ table: 'btc_fee_estimate' }]);
    const [grants] = await source.query(
      `SELECT has_column_privilege($1, 'btc_fee_estimate', 'mempool_histogram', 'SELECT') AS "read",
              has_column_privilege($2, 'btc_fee_estimate', 'mempool_histogram', 'UPDATE') AS "write"`,
      [API_ROLE, SYNC_ROLE],
    );
    expect(grants).toEqual({ read: true, write: true });
    await insert(source, '[[2.5, 1000]]');
    await insert(source, null);
    await expect(insert(source, '{"1": 2}')).rejects.toThrow('CHK_btc_fee_estimate_mempool_histogram');
  });

  it('goes down and up again', async () => {
    const runner = source.createQueryRunner();
    try {
      await new FeeHistogram1799200000000().down(runner);
      expect(await columns(source)).toEqual([]);
      await new FeeHistogram1799200000000().up(runner);
      expect(await columns(source)).toEqual([{ table: 'btc_fee_estimate' }]);
    } finally {
      await runner.release();
    }
  });
});
