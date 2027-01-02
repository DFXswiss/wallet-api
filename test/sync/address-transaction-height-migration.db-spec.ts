import { DataSource, QueryRunner } from 'typeorm';
import { SYNC_ROLE } from '../../src/database/database-roles';
import {
  ADDRESS_TRANSACTION_BATCH,
  AddressTransactionHeight1799580180000,
} from '../../src/migrations/1799580180000-AddressTransactionHeight';
import { freshSchema } from './support/database';

const TIME = new Date('2026-12-01T10:00:00.000Z');
type Block = [number | null, Date | null];

describe('the migration AddressTransactionHeight1799580180000', () => {
  let source: DataSource;
  let runner: QueryRunner;
  const migration = new AddressTransactionHeight1799580180000();

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(async () => {
    await source?.destroy();
  });

  beforeEach(async () => {
    for (const table of ['btc_address_transaction', 'btc_transaction', 'btc_watched_address']) {
      await source.query(`DELETE FROM "${table}"`);
    }
    runner = source.createQueryRunner();
  });

  afterEach(async () => {
    if (runner.isTransactionActive) {
      await runner.rollbackTransaction();
    }
    await runner.release();
  });

  const transaction = (txid: string, [height, time]: Block, blockchain = 'Bitcoin') =>
    source.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_time", "vsize", "status",
         "synced_at") VALUES ($1, $2, '00', $3, $4, 1, 'confirmed', now())`,
      [blockchain, txid, height, time],
    );
  const shown = async (address: string, txid: string, [height, time]: Block, blockchain = 'Bitcoin') => {
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [blockchain, address],
    );
    await source.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
         "block_time") VALUES ($1, $2, $3, 1, 0, $4, $5)`,
      [blockchain, address, txid, height, time],
    );
  };
  const rows = async (): Promise<Record<string, Block>> =>
    Object.fromEntries(
      (
        await source.query(
          `SELECT "blockchain" || ' ' || "address" || ' ' || "txid" AS "row", "block_height" AS "height",
             "block_time" AS "time" FROM "btc_address_transaction"`,
        )
      ).map(({ row, height, time }: { row: string; height: number | null; time: Date | null }) => [
        row,
        [height, time],
      ]),
    );
  const triggers = async (): Promise<number> =>
    (
      await source.query(
        `SELECT (SELECT count(*) FROM pg_trigger WHERE "tgname" = 'bitcoin_transaction_height')::int
           + (SELECT count(*) FROM pg_proc WHERE "proname" = 'bitcoin_transaction_height')::int AS "count"`,
      )
    )[0].count;

  it('takes the block of a transaction to each of its addresses, whoever writes it, and to no other row', async () => {
    await transaction('t1', [null, null]);
    await transaction('t1', [null, null], 'BitcoinTestnet4');
    await transaction('t2', [5, TIME]);
    await shown('a', 't1', [null, null]);
    await shown('b', 't1', [null, null]);
    await shown('a', 't2', [5, TIME]);
    await shown('a', 't1', [null, null], 'BitcoinTestnet4');
    const other = { 'Bitcoin a t2': [5, TIME], 'BitcoinTestnet4 a t1': [null, null] };
    const write = async (height: number | null, time: Date | null) => {
      await runner.startTransaction();
      await runner.query(`SET LOCAL ROLE "${SYNC_ROLE}"`);
      await runner.query(
        `UPDATE "btc_transaction" SET "block_height" = $1, "block_time" = $2
         WHERE "blockchain" = 'Bitcoin' AND "txid" = 't1'`,
        [height, time],
      );
      await runner.commitTransaction();
    };
    for (const block of [
      [7, TIME],
      [7, null],
      [8, TIME],
      [null, null],
    ] as Block[]) {
      await write(...block);
      expect(await rows()).toEqual({ ...other, 'Bitcoin a t1': block, 'Bitcoin b t1': block });
    }
  });

  it('writes no row while the block stays the same', async () => {
    await transaction('t1', [7, TIME]);
    await shown('a', 't1', [7, TIME]);
    const version = () => source.query(`SELECT "xmin", "ctid" FROM "btc_address_transaction"`);
    const before = await version();
    await source.query(`UPDATE "btc_transaction" SET "synced_at" = now(), "block_height" = 7`);
    expect(await version()).toEqual(before);
  });

  it('corrects the rows from before in several batches, outside the transaction of the run', async () => {
    await runner.startTransaction();
    await migration.down(runner);
    await runner.commitTransaction();
    expect(await triggers()).toBe(0);
    const count = ADDRESS_TRANSACTION_BATCH + 7;
    await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('Bitcoin', 'many')`);
    await source.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_time", "vsize", "status",
         "synced_at") SELECT 'Bitcoin', 'm' || n, '00', n, $2, 1, 'confirmed', now() FROM generate_series(1, $1::int) n`,
      [count, TIME],
    );
    // Every 1,000th one is behind; the others are as they should be.
    await source.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
         "block_time")
       SELECT 'Bitcoin', 'many', 'm' || n, 1, 0, CASE WHEN n % 1000 = 0 THEN NULL ELSE n END, $2
       FROM generate_series(1, $1::int) n`,
      [count, TIME],
    );
    await transaction('t1', [7, TIME]);
    await shown('a', 't1', [null, null]);
    await shown('b', 't1', [6, TIME]);
    await transaction('t2', [null, null]);
    await shown('z', 't2', [7, TIME]);
    // A row without its transaction stays as it is.
    await shown('z', 't3', [9, TIME]);
    await runner.startTransaction();
    await migration.up(runner);
    expect(runner.isTransactionActive).toBe(true);
    await runner.commitTransaction();
    expect(await triggers()).toBe(2);
    expect(
      await source.query(
        `SELECT count(*)::int AS "behind" FROM "btc_address_transaction" a JOIN "btc_transaction" t USING ("blockchain", "txid")
         WHERE (a."block_height", a."block_time") IS DISTINCT FROM (t."block_height", t."block_time")`,
      ),
    ).toEqual([{ behind: 0 }]);
    expect((await rows())['Bitcoin z t3']).toEqual([9, TIME]);
  });

  it('is repeated after an interruption, and once more over a finished one', async () => {
    await migration.down(runner);
    for (const txid of ['t1', 't2']) {
      await transaction(txid, [7, TIME]);
      await shown('a', txid, [null, null]);
    }
    const query = runner.query.bind(runner);
    let corrected = 0;
    const spy = jest.spyOn(runner, 'query').mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('"held"') && ++corrected === 2) {
        throw new Error('the container stops');
      }
      return query(sql, params);
    });
    await runner.startTransaction();
    await expect(migration.up(runner)).rejects.toThrow('the container stops');
    spy.mockRestore();
    await runner.rollbackTransaction();
    const at = (blocks: Record<string, Block>) => Object.values(blocks).filter(([height]) => height === 7).length;
    expect([await triggers(), at(await rows())]).toEqual([2, 1]);
    for (let run = 0; run < 2; run++) {
      await migration.up(runner);
      expect([await triggers(), at(await rows())]).toEqual([2, 2]);
    }
  });
});
