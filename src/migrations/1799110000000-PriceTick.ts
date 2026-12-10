import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * Every current price the sync service fetches, kept for good: `price_tick` holds one row per (asset, currency, source
 * time). The series of `price_point` keep one point per step and drop what is older than their period; a receipt or
 * any later question about the price at a time reads it here first. The sync service only adds rows (no UPDATE, no
 * DELETE: a past price does not change); wallet-api reads them.
 */
export class PriceTick1799110000000 implements MigrationInterface {
  name = 'PriceTick1799110000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "price_tick" (
      "asset" text NOT NULL,
      "currency" text NOT NULL,
      "time" timestamptz NOT NULL,
      "price" double precision NOT NULL CHECK ("price" > 0),
      "synced_at" timestamptz NOT NULL,
      PRIMARY KEY ("asset", "currency", "time")
    )`);
    await queryRunner.query(`GRANT SELECT ON "price_tick" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT ON "price_tick" TO "${SYNC_ROLE}"`);
    // price_quote now takes only a newer source time; a source time ahead of the clock stored before would hold the
    // current price until the clock passes it. It goes back to its sync time, so it stays at most its sync time.
    await queryRunner.query(`UPDATE "price_quote" SET "source_time" = "synced_at" WHERE "source_time" > "synced_at"`);
    // A series point the old code wrote at such a time would read as a price from the future; the history jobs fill
    // its step again from the source.
    await queryRunner.query(`DELETE FROM "price_point" WHERE "time" > now()`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "price_tick"`);
  }
}
