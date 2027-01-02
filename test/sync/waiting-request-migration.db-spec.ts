import { DataSource, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { WaitingRequestBound1799580180000 } from '../../src/migrations/1799580180000-WaitingRequestBound';
import {
  EARLIER_INDEX,
  NEWEST_REQUEST_BATCH,
  REQUESTS_OF_ADDRESS_INDEX,
  WAITING_ADDRESSES_INDEX,
  WaitingRequestIndexes1799580240000,
} from '../../src/migrations/1799580240000-WaitingRequestIndexes';
import { freshSchema } from './support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';
const OTHER = '00000000-0000-4000-8000-0000000000f2';
const REGTEST = 'BitcoinRegtest';
const NAMES = [EARLIER_INDEX.name, REQUESTS_OF_ADDRESS_INDEX.name, WAITING_ADDRESSES_INDEX.name];

const ABSENT = { column: 0, triggers: 0, functions: 0, indexes: [EARLIER_INDEX.name] };
/** After the first migration alone. */
const CATALOG = { column: 1, triggers: 3, functions: 2, indexes: [EARLIER_INDEX.name] };
const PRESENT = {
  column: 1,
  triggers: 3,
  functions: 2,
  indexes: [REQUESTS_OF_ADDRESS_INDEX.name, WAITING_ADDRESSES_INDEX.name],
};

describe('the migrations WaitingRequestBound1799580180000 and WaitingRequestIndexes1799580240000', () => {
  let source: DataSource;
  let runner: QueryRunner;

  /** What the two migrations added; of the indexes only those Postgres reads. */
  const present = async () => {
    const [row] = await source.query(
      `SELECT (SELECT count(*)::int FROM information_schema.columns
               WHERE "table_name" = 'btc_watched_address' AND "column_name" = 'newest_request_at') AS "column",
              (SELECT count(*)::int FROM pg_trigger WHERE "tgname" LIKE 'watched\\_address\\_%') AS "triggers",
              (SELECT count(*)::int FROM pg_proc WHERE "proname" LIKE 'watched\\_address\\_%') AS "functions",
              (SELECT array_agg(c."relname"::text ORDER BY c."relname") FROM pg_index i
               JOIN pg_class c ON c."oid" = i."indexrelid"
               WHERE c."relname" = ANY($1::text[]) AND i."indisvalid" AND i."indisready") AS "indexes"`,
      [NAMES],
    );
    return { ...row, indexes: row.indexes ?? [] };
  };

  const definition = async (name: string): Promise<string> =>
    (await source.query(`SELECT pg_get_indexdef($1::regclass) AS "definition"`, [`"${name}"`]))[0].definition;

  /** The addresses whose column is not the newest request they have. */
  const stale = async (): Promise<string[]> =>
    (
      await source.query(
        `SELECT w."address" FROM "btc_watched_address" w
         WHERE w."newest_request_at" IS DISTINCT FROM (
           SELECT max(r."first_requested_at") FROM "btc_address_request" r
           WHERE r."blockchain" = w."blockchain" AND r."address" = w."address")
         ORDER BY 1`,
      )
    ).map((row: { address: string }) => row.address);

  const filled = async (): Promise<number> =>
    (
      await source.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address" WHERE "newest_request_at" IS NOT NULL`)
    )[0].n;

  /** Watch rows `prefix1` to `prefix<count>`, never synced, each with a request of the account made `n` seconds ago. */
  const rows = async (prefix: string, count: number) => {
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address")
       SELECT $1, $2 || n FROM generate_series(1, $3::int) AS n`,
      [REGTEST, prefix, count],
    );
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
       SELECT $1, $2, $3 || n, now() - make_interval(secs => n) FROM generate_series(1, $4::int) AS n`,
      [REGTEST, ACCOUNT, prefix, count],
    );
  };

  const ask = (address: string, first: string, account = OTHER) =>
    source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
       VALUES ($1, $2, $3, ${first})`,
      [REGTEST, account, address],
    );

  const up = async () => {
    await new WaitingRequestBound1799580180000().up(runner);
    await new WaitingRequestIndexes1799580240000().up(runner);
  };
  const down = async () => {
    await new WaitingRequestIndexes1799580240000().down(runner);
    await new WaitingRequestBound1799580180000().down(runner);
  };

  beforeAll(async () => {
    source = await freshSchema();
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
  });

  afterAll(async () => {
    await source?.destroy();
  });

  beforeEach(async () => {
    runner = source.createQueryRunner();
    await source.query(`DELETE FROM "btc_address_request"`);
    await source.query(`DELETE FROM "btc_watched_address"`);
  });

  afterEach(async () => {
    if (runner.isTransactionActive) {
      await runner.rollbackTransaction();
    }
    await runner.release();
  });

  it('adds the column, its triggers and the two indexes, and gives wallet-api the update of the column alone', async () => {
    expect(await present()).toEqual(PRESENT);
    expect(await definition(REQUESTS_OF_ADDRESS_INDEX.name)).toMatch(
      /^CREATE INDEX .* USING btree \(blockchain, address, first_requested_at\)$/,
    );
    const waiting = await definition(WAITING_ADDRESSES_INDEX.name);
    expect(waiting).toContain('USING btree (blockchain, newest_request_at) WHERE');
    expect(waiting).toContain('newest_request_at IS NOT NULL');
    expect(waiting).toContain('synced_at < newest_request_at');
    const may = async (role: string, column: string): Promise<boolean> =>
      (
        await source.query(`SELECT has_column_privilege($1, 'btc_watched_address', $2, 'UPDATE') AS "may"`, [
          role,
          column,
        ])
      )[0].may;
    expect(await may(API_ROLE, 'newest_request_at')).toBe(true);
    // The trigger runs with the rights of the writer: wallet-api still cannot write what a sync writes.
    expect(await may(API_ROLE, 'synced_at')).toBe(false);
    expect(await may(API_ROLE, 'status')).toBe(false);
    // The sync service may update the whole row since the table exists.
    expect(await may(SYNC_ROLE, 'newest_request_at')).toBe(true);
  });

  it('keeps the newest request of an address with every write of a request and of a watch row', async () => {
    await rows('t', 3);
    expect(await stale()).toEqual([]);
    expect(await filled()).toBe(3);
    // A newer request of another account raises it, an older one does not.
    await ask('t1', `now() + interval '1 minute'`);
    await ask('t2', `now() - interval '1 day'`);
    expect(await stale()).toEqual([]);
    // A request that starts again raises it; one whose time only goes back, or whose last request alone changes, not.
    await source.query(
      `UPDATE "btc_address_request" SET "first_requested_at" = now() + interval '2 minutes'
       WHERE "address" = 't3' AND "wallet_account_id" = $1`,
      [ACCOUNT],
    );
    await source.query(`UPDATE "btc_address_request" SET "last_requested_at" = now() + interval '1 hour'`);
    expect(await stale()).toEqual([]);
    await source.query(
      `UPDATE "btc_address_request" SET "first_requested_at" = now() - interval '1 hour'
       WHERE "address" = 't3' AND "wallet_account_id" = $1`,
      [ACCOUNT],
    );
    expect(await stale()).toEqual(['t3']);
    // A request whose watch row is gone changes no row; the row that comes back starts with that request.
    await ask('gone', `now() - interval '1 hour'`);
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ($1, 'gone'), ($1, 'alone')`,
      [REGTEST],
    );
    expect(await stale()).toEqual(['t3']);
    expect(
      await source.query(
        `SELECT "address", "newest_request_at" IS NULL AS "none" FROM "btc_watched_address"
         WHERE "address" IN ('gone', 'alone') ORDER BY 1`,
      ),
    ).toEqual([
      { address: 'alone', none: true },
      { address: 'gone', none: false },
    ]);
    // A row that is there keeps its time when it is written again.
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ($1, 't1')
       ON CONFLICT ("blockchain", "address") DO UPDATE SET "last_requested_at" = now()`,
      [REGTEST],
    );
    expect(await stale()).toEqual(['t3']);
    // Another blockchain has rows of its own.
    await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('Bitcoin', 't1')`);
    expect(await stale()).toEqual(['t3']);
  });

  it('goes down and up again, with the newest request of every address from before, in several batches', async () => {
    await down();
    expect(await present()).toEqual(ABSENT);
    expect(await definition(EARLIER_INDEX.name)).toMatch(/^CREATE INDEX .*\(blockchain, address\)$/);
    const count = NEWEST_REQUEST_BATCH + 7;
    await rows('a', count);
    // Several requests of one address, a request without a watch row, and a watch row without a request.
    await ask('a1', `now() + interval '1 minute'`);
    await ask('a2', `now() - interval '1 day'`);
    await ask('unwatched', 'now()');
    await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ($1, 'alone')`, [REGTEST]);
    await new WaitingRequestBound1799580180000().up(runner);
    expect(await present()).toEqual(CATALOG);
    // The first one reads no row; a request written from here on is stored by the triggers.
    expect(await filled()).toBe(0);
    await ask('a3', `now() + interval '1 hour'`);
    expect(await filled()).toBe(1);
    const reads: string[] = [];
    const query = runner.query.bind(runner);
    const spy = jest.spyOn(runner, 'query').mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('"batch"')) {
        reads.push(sql);
      }
      if (/ INDEX /.test(sql)) {
        expect(sql).toContain('CONCURRENTLY');
      }
      return query(sql, params);
    });
    await new WaitingRequestIndexes1799580240000().up(runner);
    spy.mockRestore();
    // A full batch, the rest (with the request that has no watch row), and the empty one.
    expect(reads).toHaveLength(3);
    expect(await present()).toEqual(PRESENT);
    expect(await stale()).toEqual([]);
    expect(await filled()).toBe(count);
    // And once more over a finished one.
    await new WaitingRequestIndexes1799580240000().up(runner);
    expect(await present()).toEqual(PRESENT);
    expect(await stale()).toEqual([]);
  }, 120_000);

  it('commits the run before its work and leaves a transaction open for the runner, up and down', async () => {
    const migration = new WaitingRequestIndexes1799580240000();
    const probe = '00000000-0000-4000-8000-0000000000f3';
    const committed = async () =>
      (await source.query(`SELECT 1 FROM "wallet_account" WHERE "id" = $1`, [probe])).length > 0;
    await runner.startTransaction();
    await runner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [probe]);
    await migration.down(runner);
    expect([await committed(), runner.isTransactionActive, await present()]).toEqual([true, true, CATALOG]);
    await runner.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [probe]);
    await migration.up(runner);
    expect([await committed(), runner.isTransactionActive, await present()]).toEqual([false, true, PRESENT]);
  });

  it('is repeated after an interruption, fills what is missing and takes no newer time back', async () => {
    await rows('r', 3);
    await new WaitingRequestIndexes1799580240000().down(runner);
    // As an interrupted run left them: one row not filled yet, and one a trigger wrote with a newer request since.
    await source.query(`UPDATE "btc_watched_address" SET "newest_request_at" = NULL WHERE "address" = 'r1'`);
    await source.query(
      `UPDATE "btc_watched_address" SET "newest_request_at" = now() + interval '1 day' WHERE "address" = 'r2'`,
    );
    const query = runner.query.bind(runner);
    const spy = jest.spyOn(runner, 'query').mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes(`CONCURRENTLY IF NOT EXISTS "${WAITING_ADDRESSES_INDEX.name}"`)) {
        throw new Error('the container stops');
      }
      return query(sql, params);
    });
    await runner.startTransaction();
    await expect(new WaitingRequestIndexes1799580240000().up(runner)).rejects.toThrow('the container stops');
    spy.mockRestore();
    await runner.rollbackTransaction();
    expect(await present()).toEqual({
      ...CATALOG,
      indexes: [EARLIER_INDEX.name, REQUESTS_OF_ADDRESS_INDEX.name],
    });
    await new WaitingRequestIndexes1799580240000().up(runner);
    expect(await present()).toEqual(PRESENT);
    expect(await stale()).toEqual(['r2']);
    expect(
      await source.query(
        `SELECT "newest_request_at" > now() + interval '23 hours' AS "kept" FROM "btc_watched_address"
         WHERE "address" = 'r2'`,
      ),
    ).toEqual([{ kept: true }]);
  });

  it('leaves nothing behind when the first one goes down after the second did a part of its work', async () => {
    await rows('p', 2);
    // The second one built its indexes and did not drop the earlier one yet, whose concurrent build (in a `down` before)
    // was interrupted: it is there and not valid.
    await expect(
      source.query(`CREATE UNIQUE INDEX CONCURRENTLY "${EARLIER_INDEX.name}" ON "btc_address_request" ("blockchain")`),
    ).rejects.toThrow('could not create unique index');
    expect(await present()).toEqual(PRESENT);
    await new WaitingRequestBound1799580180000().down(runner);
    expect(await present()).toEqual(ABSENT);
    expect(await definition(EARLIER_INDEX.name)).toMatch(/^CREATE INDEX .*\(blockchain, address\)$/);
    await up();
    expect(await present()).toEqual(PRESENT);
    expect(await stale()).toEqual([]);
  });
});
