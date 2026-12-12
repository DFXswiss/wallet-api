import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** Tables the sync service fills completely; wallet-api reads them. In the order of their foreign keys. */
const PORTFOLIO_TABLES = ['portfolio_account', 'portfolio_holding', 'portfolio_point', 'portfolio_total_point'];

/** SQL: a chart period, the resolution of a stored series. */
const RESOLUTION_CHECK = `CHECK ("resolution" IN ('1d', '1w', '1m', '1y', 'all'))`;

/**
 * The pre-computed portfolio (README.md, "Portfolio"; docs/sync-service.md, "Portfolio"): per wallet account its
 * holdings (one per asset and source) with their current balance and value, the balance and value of each holding over
 * time at the resolution of every chart period, and the total of the account over time. The sync service computes and
 * writes them; wallet-api only reads them. An asset is named by the text key of the asset registry
 * (`<network id>:<symbol>`) without a foreign key, and a source by a short name (`chain` today), so a new asset or a
 * new source adds rows, not columns. A value that is not known is null, never 0. `computed_at` is the time of the
 * current points, `checked_at` the last time the sync service looked at the account, and `synced_at` the time up to
 * which the computed values are known current (the computation, or the last confirmation of a chain tip that was
 * behind); a holding keeps its decimals and the asset of its price, so a new current price revalues the current values
 * in SQL.
 */
export class PortfolioHistory1798800000000 implements MigrationInterface {
  name = 'PortfolioHistory1798800000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "portfolio_account" (
      "wallet_account_id" uuid NOT NULL,
      "wallets_key" text NOT NULL,
      "inputs_key" text NOT NULL,
      "computed_at" timestamptz NOT NULL,
      "checked_at" timestamptz NOT NULL,
      "synced_at" timestamptz NOT NULL,
      "total_chf" double precision NULL,
      "total_eur" double precision NULL,
      "total_usd" double precision NULL,
      CONSTRAINT "PK_portfolio_account" PRIMARY KEY ("wallet_account_id"),
      CONSTRAINT "FK_portfolio_account_wallet_account" FOREIGN KEY ("wallet_account_id")
        REFERENCES "wallet_account"("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(`CREATE TABLE "portfolio_holding" (
      "wallet_account_id" uuid NOT NULL,
      "asset_id" text NOT NULL CHECK ("asset_id" ~ '^[A-Z][A-Za-z0-9]{0,63}:[A-Za-z0-9][A-Za-z0-9.]{0,15}$'),
      "source" text NOT NULL CHECK ("source" ~ '^[a-z][a-z0-9-]*$'),
      "state" text NOT NULL CHECK ("state" IN ('synced', 'syncing', 'stale')),
      "balance" numeric(78, 0) NULL CHECK ("balance" >= 0),
      "test_value" boolean NOT NULL,
      "value_chf" double precision NULL,
      "value_eur" double precision NULL,
      "value_usd" double precision NULL,
      "decimals" smallint NOT NULL CHECK ("decimals" BETWEEN 0 AND 36),
      "price_asset" text NULL,
      CONSTRAINT "PK_portfolio_holding" PRIMARY KEY ("wallet_account_id", "asset_id", "source"),
      CONSTRAINT "CHK_portfolio_holding_syncing" CHECK (("state" = 'syncing') = ("balance" IS NULL)),
      CONSTRAINT "FK_portfolio_holding_account" FOREIGN KEY ("wallet_account_id")
        REFERENCES "portfolio_account"("wallet_account_id") ON DELETE CASCADE
    )`);
    await queryRunner.query(`CREATE TABLE "portfolio_point" (
      "wallet_account_id" uuid NOT NULL,
      "asset_id" text NOT NULL,
      "source" text NOT NULL,
      "resolution" text NOT NULL ${RESOLUTION_CHECK},
      "time" timestamptz NOT NULL,
      "balance" numeric(78, 0) NOT NULL CHECK ("balance" >= 0),
      "value_chf" double precision NULL,
      "value_eur" double precision NULL,
      "value_usd" double precision NULL,
      CONSTRAINT "PK_portfolio_point" PRIMARY KEY ("wallet_account_id", "asset_id", "source", "resolution", "time"),
      CONSTRAINT "FK_portfolio_point_holding" FOREIGN KEY ("wallet_account_id", "asset_id", "source")
        REFERENCES "portfolio_holding"("wallet_account_id", "asset_id", "source") ON DELETE CASCADE
    )`);
    await queryRunner.query(`CREATE TABLE "portfolio_total_point" (
      "wallet_account_id" uuid NOT NULL,
      "resolution" text NOT NULL ${RESOLUTION_CHECK},
      "time" timestamptz NOT NULL,
      "value_chf" double precision NULL,
      "value_eur" double precision NULL,
      "value_usd" double precision NULL,
      CONSTRAINT "PK_portfolio_total_point" PRIMARY KEY ("wallet_account_id", "resolution", "time"),
      CONSTRAINT "FK_portfolio_total_point_account" FOREIGN KEY ("wallet_account_id")
        REFERENCES "portfolio_account"("wallet_account_id") ON DELETE CASCADE
    )`);
    for (const table of PORTFOLIO_TABLES) {
      await queryRunner.query(`GRANT SELECT ON "${table}" TO "${API_ROLE}"`);
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${SYNC_ROLE}"`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [...PORTFOLIO_TABLES].reverse()) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  }
}
