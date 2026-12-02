import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/** Columns wallet-api writes when `POST descriptor` registers a descriptor; the others belong to the sync service. */
export const DESCRIPTOR_API_COLUMNS = ['blockchain', 'wallet_account_id', 'descriptor'];

/**
 * Step 3 of docs/sync-migration-plan.md: `POST descriptor` is the first endpoint that inserts into
 * `btc_wallet_descriptor`. The role `wallet_api` keeps only the insert of the request columns; the gap limit, the
 * derivation indexes, `scanned_at`, and `last_error` stay the sync service's, so a write of the wrong side fails.
 */
export class DescriptorRequestColumns1798100000000 implements MigrationInterface {
  name = 'DescriptorRequestColumns1798100000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(`REVOKE INSERT ON "btc_wallet_descriptor" FROM "${API_ROLE}"`);
    const columns = DESCRIPTOR_API_COLUMNS.map((column) => `"${column}"`).join(', ');
    await queryRunner.query(`GRANT INSERT (${columns}) ON "btc_wallet_descriptor" TO "${API_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`GRANT INSERT ON "btc_wallet_descriptor" TO "${API_ROLE}"`);
  }
}
