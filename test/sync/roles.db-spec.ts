import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { WALLET_MIGRATIONS } from '../../src/database/migrations';
import { testDatabaseUrl } from './support/database';

const MIGRATOR = 'wallet_migrator_test';
const DATABASE = 'wallet_roles_test';

function urlFor(database: string, user?: { name: string; password: string }): string {
  const url = new URL(testDatabaseUrl());
  url.pathname = `/${database}`;
  if (user) {
    url.username = user.name;
    url.password = user.password;
  }
  return url.toString();
}

async function withClient<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Removes both roles from the test server, with their grants in every database (roles belong to the server). */
async function dropRoles(): Promise<void> {
  const databases = await withClient(testDatabaseUrl(), async (client) =>
    (await client.query(`SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate`)).rows.map(
      (row: { datname: string }) => row.datname,
    ),
  );
  for (const role of [API_ROLE, SYNC_ROLE]) {
    const exists = await withClient(
      testDatabaseUrl(),
      async (client) => (await client.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])).rowCount,
    );
    if (!exists) {
      continue;
    }
    for (const database of databases) {
      await withClient(urlFor(database), (client) => client.query(`DROP OWNED BY "${role}"`));
    }
    await withClient(testDatabaseUrl(), (client) => client.query(`DROP ROLE "${role}"`));
  }
}

/**
 * The migrations need the roles `wallet_api` and `wallet_sync`. A migrating user that may not create roles, as in the
 * environments, must find them created by the infrastructure; otherwise the migration fails and is not recorded, so
 * it never counts as done without its grants (review of wallet-api#33).
 */
describe('database roles for a migrating user without CREATEROLE', () => {
  const admin = (sql: string) => withClient(testDatabaseUrl(), (client) => client.query(sql));
  let migrator: DataSource | undefined;

  beforeAll(async () => {
    await admin(`DROP DATABASE IF EXISTS "${DATABASE}"`);
    await admin(`DROP ROLE IF EXISTS "${MIGRATOR}"`);
    await dropRoles();
    await admin(`CREATE ROLE "${MIGRATOR}" LOGIN PASSWORD 'migrator' NOSUPERUSER NOCREATEROLE`);
    await admin(`CREATE DATABASE "${DATABASE}" OWNER "${MIGRATOR}"`);
    migrator = new DataSource({
      type: 'postgres',
      url: urlFor(DATABASE, { name: MIGRATOR, password: 'migrator' }),
      migrations: WALLET_MIGRATIONS,
    });
    await migrator.initialize();
  }, 60_000);

  // `DROP DATABASE` waits for a checkpoint of the whole server, which takes long after the volume tests of a full run.
  afterAll(async () => {
    await migrator?.destroy();
    await admin(`DROP DATABASE IF EXISTS "${DATABASE}"`);
    await admin(`DROP ROLE IF EXISTS "${MIGRATOR}"`);
    // The other tests expect the roles; a superuser creates them, as the migration does.
    for (const role of [API_ROLE, SYNC_ROLE]) {
      await admin(`DO $$ BEGIN CREATE ROLE "${role}" NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    }
  }, 60_000);

  it('fails with a clear error when the roles are missing, and records nothing', async () => {
    const source = migrator as DataSource;
    await expect(source.runMigrations()).rejects.toThrow(
      `database role ${API_ROLE} is missing and ${MIGRATOR} may not create it: create the roles ${API_ROLE} and ` +
        `${SYNC_ROLE} first`,
    );
    // The migrations run in one transaction up to the first that leaves it to build indexes concurrently
    // (`1799512100000-DfxSwapIndexes`), and the roles are asked for long before that one: nothing is left behind, so the
    // next run starts over.
    expect(await source.query(`SELECT to_regclass('sync_job_state') AS t, to_regclass('wallet_account') AS w`)).toEqual(
      [{ t: null, w: null }],
    );
  });

  it('migrates with the grants once the infrastructure created the roles', async () => {
    const source = migrator as DataSource;
    await admin(`CREATE ROLE "${API_ROLE}" NOLOGIN`);
    await admin(`CREATE ROLE "${SYNC_ROLE}" NOLOGIN`);
    await source.runMigrations();
    const [rights] = await source.query(`SELECT
      has_table_privilege('${SYNC_ROLE}', 'sync_job_state', 'INSERT') AS "syncWritesJobState",
      has_table_privilege('${API_ROLE}', 'sync_job_state', 'INSERT') AS "apiWritesJobState",
      has_table_privilege('${API_ROLE}', 'sync_job_state', 'SELECT') AS "apiReadsJobState",
      has_table_privilege('${API_ROLE}', 'wallet_account', 'DELETE') AS "apiWritesAccounts",
      has_table_privilege('${SYNC_ROLE}', 'wallet_account', 'SELECT') AS "syncReadsAccounts"`);
    expect(rights).toEqual({
      syncWritesJobState: true,
      apiWritesJobState: false,
      apiReadsJobState: true,
      apiWritesAccounts: true,
      syncReadsAccounts: false,
    });
  });
});
