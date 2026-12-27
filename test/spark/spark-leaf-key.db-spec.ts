import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { SPARK_LEAF_ID_MAX_LENGTH, SPARK_LEAF_KEY_TABLE } from '../../src/migrations/1799450000000-SparkLeafKey';
import { freshSchema } from '../sync/support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;
const KEY = `'{"bytes":[3,1]}'`;

/** Runs `sql` as `role` in a transaction that is rolled back; answers 'ok', 'denied' or the error message. */
async function tryAs(source: DataSource, role: string, sql: string): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.startTransaction();
  try {
    await runner.query(`SET LOCAL ROLE "${role}"`);
    await runner.query(sql);
    return 'ok';
  } catch (error) {
    const message = (error as Error).message;
    return message.includes('permission denied') ? 'denied' : message;
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

function insertRow(columns: Record<string, string> = {}): string {
  const row = {
    wallet_account_id: `'${ACCOUNT}'`,
    identity_public_key: `'${IDENTITY}'`,
    leaf_id: `'leaf-1'`,
    public_key: KEY,
    ...columns,
  };
  return `INSERT INTO spark_leaf_key (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
}

describe('the leaf key table and its grants (migration 1799450000000-SparkLeafKey)', () => {
  let owner: DataSource;

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [ACCOUNT]);
  });

  afterAll(async () => {
    await owner?.destroy();
  });

  afterEach(async () => {
    await owner.query(`DELETE FROM spark_leaf_key`);
  });

  it('has the columns of the design', async () => {
    const columns = await owner.query(
      `SELECT column_name AS name, data_type AS type, is_nullable AS nullable FROM information_schema.columns
       WHERE table_name = $1 ORDER BY ordinal_position`,
      [SPARK_LEAF_KEY_TABLE],
    );
    expect(columns).toEqual([
      { name: 'wallet_account_id', type: 'uuid', nullable: 'NO' },
      { name: 'identity_public_key', type: 'text', nullable: 'NO' },
      { name: 'leaf_id', type: 'text', nullable: 'NO' },
      { name: 'public_key', type: 'jsonb', nullable: 'NO' },
      { name: 'stored_at', type: 'timestamp with time zone', nullable: 'NO' },
    ]);
  });

  it('lets only the sync service read and write it, and the endpoints nothing', async () => {
    const checks: [string, string, string][] = [
      [SYNC_ROLE, insertRow(), 'ok'],
      [SYNC_ROLE, `SELECT * FROM spark_leaf_key`, 'ok'],
      [SYNC_ROLE, `UPDATE spark_leaf_key SET public_key = ${KEY}, stored_at = now()`, 'ok'],
      [SYNC_ROLE, `UPDATE spark_leaf_key SET leaf_id = 'leaf-2'`, 'denied'],
      [SYNC_ROLE, `UPDATE spark_leaf_key SET identity_public_key = '${IDENTITY}'`, 'denied'],
      [SYNC_ROLE, `DELETE FROM spark_leaf_key`, 'ok'],
      [API_ROLE, `SELECT * FROM spark_leaf_key`, 'denied'],
      [API_ROLE, insertRow(), 'denied'],
      [API_ROLE, `UPDATE spark_leaf_key SET public_key = ${KEY}`, 'denied'],
      [API_ROLE, `DELETE FROM spark_leaf_key`, 'denied'],
    ];
    for (const [role, sql, expected] of checks) {
      expect({ role, sql, outcome: await tryAs(owner, role, sql) }).toEqual({ role, sql, outcome: expected });
    }
    const privileges = await owner.query(
      `SELECT grantee, privilege_type AS privilege FROM information_schema.table_privileges
       WHERE table_name = $1 AND grantee IN ($2, $3) ORDER BY grantee, privilege_type`,
      [SPARK_LEAF_KEY_TABLE, API_ROLE, SYNC_ROLE],
    );
    expect(privileges).toEqual([
      { grantee: SYNC_ROLE, privilege: 'DELETE' },
      { grantee: SYNC_ROLE, privilege: 'INSERT' },
      { grantee: SYNC_ROLE, privilege: 'SELECT' },
    ]);
  });

  it('checks the identity key and the length of the leaf id, and keeps one row per account, identity and leaf', async () => {
    expect(await tryAs(owner, SYNC_ROLE, insertRow({ identity_public_key: `'04${'ab'.repeat(32)}'` }))).toContain(
      'spark_leaf_key_identity_public_key_check',
    );
    expect(await tryAs(owner, SYNC_ROLE, insertRow({ leaf_id: `''` }))).toContain('spark_leaf_key_leaf_id_check');
    expect(
      await tryAs(owner, SYNC_ROLE, insertRow({ leaf_id: `'${'x'.repeat(SPARK_LEAF_ID_MAX_LENGTH + 1)}'` })),
    ).toContain('spark_leaf_key_leaf_id_check');
    expect(await tryAs(owner, SYNC_ROLE, insertRow({ leaf_id: `'${'x'.repeat(SPARK_LEAF_ID_MAX_LENGTH)}'` }))).toBe(
      'ok',
    );
    await owner.query(insertRow());
    expect(await tryAs(owner, SYNC_ROLE, insertRow())).toContain('spark_leaf_key_pkey');
    expect(await tryAs(owner, SYNC_ROLE, insertRow({ identity_public_key: `'03${'ab'.repeat(32)}'` }))).toBe('ok');
  });

  it('removes the rows of an account with the account', async () => {
    const removed = '00000000-0000-4000-8000-0000000000a9';
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [removed]);
    await owner.query(insertRow({ wallet_account_id: `'${removed}'` }));
    await owner.query('DELETE FROM wallet_account WHERE id = $1', [removed]);
    expect(await owner.query(`SELECT count(*)::int AS n FROM spark_leaf_key`)).toEqual([{ n: 0 }]);
  });

  it('migrates down and up again', async () => {
    await owner.query(insertRow());
    while ((await owner.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'SparkLeafKey%'`)).length > 0) {
      await owner.undoLastMigration();
    }
    expect(await owner.query(`SELECT to_regclass($1) AS t`, [SPARK_LEAF_KEY_TABLE])).toEqual([{ t: null }]);
    await owner.runMigrations();
    expect(await owner.query(`SELECT count(*)::int AS n FROM spark_leaf_key`)).toEqual([{ n: 0 }]);
    expect(await tryAs(owner, SYNC_ROLE, insertRow())).toBe('ok');
    expect(await tryAs(owner, API_ROLE, `SELECT * FROM spark_leaf_key`)).toBe('denied');
  });
});
