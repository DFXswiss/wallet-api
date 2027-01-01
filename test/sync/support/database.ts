import { DataSource } from 'typeorm';
import { WalletMigrationSource } from '../../../src/database/migration-source';
import { WALLET_MIGRATIONS } from '../../../src/database/migrations';
import { SyncDatabase } from '../../../src/sync/database';
import { MemoryLogger } from './fakes';

/**
 * The Postgres database of the `*.db-spec.ts` tests (`npm run test:sync`). The tests wipe it: name a database of its
 * own, for example the one of docs/sync-service.md.
 */
export function testDatabaseUrl(): string {
  const url = process.env.SYNC_TEST_DATABASE_URL;
  if (!url) {
    throw new Error('SYNC_TEST_DATABASE_URL is required: a Postgres database that the sync tests wipe');
  }
  return url;
}

/**
 * Wipes the schema and runs every migration as the owner, with the data source of the start of wallet-api: one runner
 * of a database at a time.
 */
export async function freshSchema(): Promise<DataSource> {
  const source = new WalletMigrationSource({ type: 'postgres', url: testDatabaseUrl(), migrations: WALLET_MIGRATIONS });
  await source.initialize();
  await source.query('DROP SCHEMA IF EXISTS public CASCADE');
  await source.query('CREATE SCHEMA public');
  await source.runMigrations();
  return source;
}

export function syncDatabase(): SyncDatabase {
  return SyncDatabase.connect(testDatabaseUrl(), new MemoryLogger());
}
