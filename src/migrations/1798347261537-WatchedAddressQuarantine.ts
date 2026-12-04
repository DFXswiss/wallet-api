import { MigrationInterface, QueryRunner } from 'typeorm';
import { SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** The quarantine columns of `btc_watched_address`; only the sync service writes them. */
export const QUARANTINE_COLUMNS = ['failed_attempts', 'next_retry_at'];

/**
 * An address whose sync or Electrum subscription failed waits before it is tried again (docs/sync-service.md,
 * "Quarantine" and "Confirmed and on probation"): `failed_attempts` counts its failures until the server takes its
 * subscription after a successful read on probation (only that confirmation resets it, not a successful sync alone),
 * `next_retry_at` is the end of its quarantine. The sync service writes both (its role has UPDATE on the whole table already, granted again here by
 * column so the grant does not depend on that); wallet-api only reads them.
 */
export class WatchedAddressQuarantine1798347261537 implements MigrationInterface {
  name = 'WatchedAddressQuarantine1798347261537';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "btc_watched_address"
      ADD COLUMN "failed_attempts" integer NOT NULL DEFAULT 0,
      ADD COLUMN "next_retry_at" timestamptz NULL`);
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    const columns = QUARANTINE_COLUMNS.map((column) => `"${column}"`).join(', ');
    await queryRunner.query(`GRANT UPDATE (${columns}) ON "btc_watched_address" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "btc_watched_address" DROP COLUMN "next_retry_at", DROP COLUMN "failed_attempts"`,
    );
  }
}
