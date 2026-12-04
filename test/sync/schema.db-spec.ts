import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { JobStateStore } from '../../src/sync/job-state.store';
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

describe('sync schema and database roles', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(() => source.destroy());

  it('creates the two roles without login', async () => {
    const roles = await source.query(
      `SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname IN ($1, $2) ORDER BY rolname`,
      [API_ROLE, SYNC_ROLE],
    );
    expect(roles).toEqual([
      { rolname: 'wallet_api', rolcanlogin: false },
      { rolname: 'wallet_sync', rolcanlogin: false },
    ]);
  });

  it('lets only the sync service write sync_job_state', async () => {
    const insert = `INSERT INTO "sync_job_state" ("job") VALUES ('x')`;
    expect(await asRole(source, SYNC_ROLE, insert)).toBe('ok');
    expect(await asRole(source, API_ROLE, insert)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "sync_job_state"')).toBe('ok');
  });

  it('keeps the sync service out of the tables of the endpoints', async () => {
    for (const table of ['wallet_account', 'passkey_credential', 'bitcoin_prepared_payment']) {
      expect(await asRole(source, SYNC_ROLE, `SELECT * FROM "${table}"`)).toContain('permission denied');
      expect(await asRole(source, API_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
    }
    expect(await asRole(source, API_ROLE, `DELETE FROM "passkey_challenge"`)).toBe('ok');
  });

  it('lets the sync service write the synced Bitcoin rows and wallet-api only read them', async () => {
    for (const table of ['btc_chain_tip', 'btc_fee_estimate', 'btc_block', 'btc_transaction', 'btc_utxo']) {
      expect(await asRole(source, SYNC_ROLE, `DELETE FROM "${table}"`)).toBe('ok');
      expect(await asRole(source, API_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
      expect(await asRole(source, API_ROLE, `DELETE FROM "${table}"`)).toContain('permission denied');
    }
    expect(
      await asRole(
        source,
        API_ROLE,
        `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "synced_at") VALUES ('Bitcoin', 1, 'x', now())`,
      ),
    ).toContain('permission denied');
  });

  it('lets wallet-api request addresses and descriptors, and the sync service work them off', async () => {
    const insertAddress = `INSERT INTO "btc_watched_address" ("blockchain", "address", "last_requested_at")
      VALUES ('BitcoinRegtest', 'bcrt1qexample', now())`;
    expect(await asRole(source, API_ROLE, insertAddress)).toBe('ok');
    expect(
      await asRole(
        source,
        API_ROLE,
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "status") VALUES ('BitcoinRegtest', 'x', 'synced')`,
      ),
    ).toContain('permission denied');
    expect(await asRole(source, API_ROLE, `UPDATE "btc_watched_address" SET "last_requested_at" = now()`)).toBe('ok');
    expect(await asRole(source, API_ROLE, `UPDATE "btc_watched_address" SET "status" = 'synced'`)).toContain(
      'permission denied',
    );
    expect(await asRole(source, SYNC_ROLE, insertAddress)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, `UPDATE "btc_watched_address" SET "status" = 'synced'`)).toBe('ok');
    // The sync service stops watching expired requested addresses; wallet-api never deletes one.
    expect(await asRole(source, SYNC_ROLE, `DELETE FROM "btc_watched_address"`)).toBe('ok');
    expect(await asRole(source, API_ROLE, `DELETE FROM "btc_watched_address"`)).toContain('permission denied');

    // The requests of the accounts: wallet-api adds and renews them, the sync service deletes the expired ones.
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ('00000000-0000-4000-8000-0000000000e1')`);
    const insertRequest = `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
      VALUES ('BitcoinRegtest', '00000000-0000-4000-8000-0000000000e1', 'bcrt1qexample')`;
    expect(await asRole(source, API_ROLE, insertRequest)).toBe('ok');
    expect(await asRole(source, API_ROLE, `UPDATE "btc_address_request" SET "last_requested_at" = now()`)).toBe('ok');
    expect(await asRole(source, API_ROLE, `UPDATE "btc_address_request" SET "address" = 'x'`)).toContain(
      'permission denied',
    );
    expect(await asRole(source, API_ROLE, `DELETE FROM "btc_address_request"`)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, insertRequest)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, `UPDATE "btc_address_request" SET "last_requested_at" = now()`)).toContain(
      'permission denied',
    );
    expect(await asRole(source, SYNC_ROLE, `DELETE FROM "btc_address_request"`)).toBe('ok');

    const insertDescriptor = `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor") VALUES ('Bitcoin', 'd')`;
    expect(await asRole(source, API_ROLE, insertDescriptor)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, insertDescriptor)).toContain('permission denied');
    // wallet-api inserts only the request columns; the gap limit and the scan state are the sync service's.
    for (const column of ['gap_limit', 'next_receive_index', 'next_change_index', 'scanned_at', 'last_error']) {
      const value = column === 'scanned_at' ? 'now()' : column === 'last_error' ? `'x'` : '1000';
      expect(
        await asRole(
          source,
          API_ROLE,
          `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "${column}") VALUES ('Bitcoin', 'e', ${value})`,
        ),
      ).toContain('permission denied');
    }
    expect(await asRole(source, SYNC_ROLE, `UPDATE "btc_wallet_descriptor" SET "next_receive_index" = 5`)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, `UPDATE "btc_wallet_descriptor" SET "descriptor" = 'x'`)).toContain(
      'permission denied',
    );
    expect(await asRole(source, API_ROLE, `UPDATE "btc_wallet_descriptor" SET "scanned_at" = now()`)).toContain(
      'permission denied',
    );
  });

  it('records job state through the sync service', async () => {
    const db = syncDatabase();
    try {
      const store = new JobStateStore(db);
      await store.recordRun('database');
      await store.recordFailure('database', new Error('down'));
      let [row] = await db.query(`SELECT * FROM "sync_job_state" WHERE "job" = 'database'`);
      expect(row).toMatchObject({ last_error: 'Error: down', last_success_at: null });
      await store.recordSuccess('database', 1.5);
      [row] = await db.query(`SELECT * FROM "sync_job_state" WHERE "job" = 'database'`);
      expect(row).toMatchObject({ last_error: null, last_error_at: null, lag_seconds: 1.5 });
      expect(row.last_success_at).toBeInstanceOf(Date);
      await store.recordSuccess('fresh', null);
      await store.recordFailure('failed-first', 'x');
      expect(await db.query(`SELECT "job" FROM "sync_job_state" ORDER BY "job"`)).toEqual([
        { job: 'database' },
        { job: 'failed-first' },
        { job: 'fresh' },
      ]);
    } finally {
      await db.close();
    }
  });

  it('carries the requests of the addresses watched before over to btc_address_request', async () => {
    await source.undoLastMigration();
    expect(await source.query(`SELECT to_regclass('btc_address_request') AS t`)).toEqual([{ t: null }]);
    const account = '00000000-0000-4000-8000-0000000000e2';
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [account]);
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "first_requested_at",
         "last_requested_at")
       VALUES ('BitcoinRegtest', 'requested', $1, '2026-11-01T00:00:00Z', '2026-11-20T00:00:00Z'),
              ('BitcoinRegtest', 'first-only', $1, '2026-11-02T00:00:00Z', NULL),
              ('BitcoinRegtest', 'no-account', NULL, '2026-11-03T00:00:00Z', NULL)`,
      [account],
    );
    await source.runMigrations();
    expect(
      await source.query(
        `SELECT "address", "wallet_account_id", "first_requested_at", "last_requested_at" FROM "btc_address_request"
         ORDER BY "address"`,
      ),
    ).toEqual([
      {
        address: 'first-only',
        wallet_account_id: account,
        first_requested_at: new Date('2026-11-02T00:00:00Z'),
        last_requested_at: new Date('2026-11-02T00:00:00Z'),
      },
      {
        address: 'requested',
        wallet_account_id: account,
        first_requested_at: new Date('2026-11-01T00:00:00Z'),
        last_requested_at: new Date('2026-11-20T00:00:00Z'),
      },
    ]);
    await source.query(`DELETE FROM "btc_watched_address"`);
    await source.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [account]);
  });

  it('migrates down and up again', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'SyncJobState%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(await source.query(`SELECT to_regclass('sync_job_state') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT to_regclass('btc_utxo') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT to_regclass('price_point') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT to_regclass('btc_address_request') AS t`)).toEqual([{ t: null }]);
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "wallet_account"')).toContain('permission denied');
    await source.runMigrations();
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "wallet_account"')).toBe('ok');
  });
});
