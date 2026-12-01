import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** The tables wallet-api had before the sync service; only the endpoints use them. */
const API_TABLES = [
  'wallet_account',
  'passkey_credential',
  'passkey_challenge',
  'passkey_address',
  'passkey_diagnostic',
  'bitcoin_prepared_payment',
];

/**
 * Step 1 of docs/sync-migration-plan.md: the two database roles and `sync_job_state`, the health table of the sync
 * service (written by the sync service, read by wallet-api). The roles must exist or be creatable; otherwise the
 * migration fails and is not recorded, so it never counts as done without its grants.
 */
export class SyncJobState1797000000000 implements MigrationInterface {
  name = 'SyncJobState1797000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "sync_job_state" (
      "job" text PRIMARY KEY,
      "last_run_at" timestamptz NULL,
      "last_success_at" timestamptz NULL,
      "last_error" text NULL,
      "last_error_at" timestamptz NULL,
      "lag_seconds" double precision NULL
    )`);
    for (const role of [API_ROLE, SYNC_ROLE]) {
      await queryRunner.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
    }
    for (const table of API_TABLES) {
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${API_ROLE}"`);
    }
    await queryRunner.query(`GRANT SELECT ON "sync_job_state" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "sync_job_state" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of API_TABLES) {
      await queryRunner.query(`REVOKE ALL ON "${table}" FROM "${API_ROLE}"`);
    }
    await queryRunner.query(`DROP TABLE IF EXISTS "sync_job_state"`);
  }
}
