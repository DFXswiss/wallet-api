import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

const PRICE_TABLES = ['price_quote', 'price_point'];

/**
 * Step 4 of docs/sync-migration-plan.md: the prices that the sync service keeps. `price_quote` holds the current price
 * per (asset, currency), `price_point` the series per (asset, currency, resolution); the resolution is the chart period
 * (`1d`, `1w`, `1m`, `1y`, `all`). Only the sync service writes them; wallet-api reads them.
 */
export class PriceSync1798000000000 implements MigrationInterface {
  name = 'PriceSync1798000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "price_quote" (
      "asset" text NOT NULL,
      "currency" text NOT NULL,
      "price" double precision NOT NULL CHECK ("price" > 0),
      "source_time" timestamptz NOT NULL,
      "synced_at" timestamptz NOT NULL,
      PRIMARY KEY ("asset", "currency")
    )`);
    await queryRunner.query(`CREATE TABLE "price_point" (
      "asset" text NOT NULL,
      "currency" text NOT NULL,
      "resolution" text NOT NULL,
      "time" timestamptz NOT NULL,
      "price" double precision NOT NULL CHECK ("price" > 0),
      "synced_at" timestamptz NOT NULL,
      PRIMARY KEY ("asset", "currency", "resolution", "time")
    )`);
    for (const table of PRICE_TABLES) {
      await queryRunner.query(`GRANT SELECT ON "${table}" TO "${API_ROLE}"`);
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${SYNC_ROLE}"`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [...PRICE_TABLES].reverse()) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  }
}
