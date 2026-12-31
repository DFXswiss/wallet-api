import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * Which entries of the registry are the same asset (README.md, "Assets"). `wallet_asset` has one entry per asset and
 * network; the portfolio shows one balance per asset, summed over its networks. That two entries are one asset is
 * stated here and never derived from their symbols: DFX lists assets of a similar name that are different (WBTC and
 * BTC, USDC.e and USDC).
 *
 * `wallet_asset_identity`: one row per asset, with its key, symbol, name and place in the portfolio. An asset of test
 * networks has a key of its own, `test:<key of the real asset>`, so test coins never share an asset with real money.
 * The decimals stay with each entry of `wallet_asset`, because a token may have other decimals on another network.
 *
 * `wallet_asset.asset`: the asset an entry is a form of. It is required and has no default, so a migration that adds an
 * entry without stating its asset fails, and so does this one if it meets an entry it does not know. The registry's
 * own trigger functions (migration `1798741200000-AssetRegistry`) also watch the new table.
 *
 * Seed: BTC on Bitcoin and Spark (which Lightning is paid from) is one asset, BTC on the Bitcoin test networks is one
 * test asset, and ETH is an asset.
 */
export class AssetIdentity1799490000000 implements MigrationInterface {
  name = 'AssetIdentity1799490000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(`CREATE TABLE "wallet_asset_identity" (
      "id" text PRIMARY KEY CHECK ("id" ~ '^(test:)?[A-Za-z0-9][A-Za-z0-9.]{0,15}$'),
      "symbol" text NOT NULL CHECK ("symbol" ~ '^[A-Za-z0-9][A-Za-z0-9.]{0,15}$'),
      "name" text NOT NULL CHECK (length("name") BETWEEN 1 AND 64),
      "testnet" boolean NOT NULL,
      "sort_order" integer NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "wallet_asset_identity_test_key" CHECK ("testnet" = ("id" LIKE 'test:%'))
    )`);
    await queryRunner.query(
      `CREATE TRIGGER "wallet_asset_identity_touch" BEFORE UPDATE ON "wallet_asset_identity"
       FOR EACH ROW EXECUTE FUNCTION "wallet_registry_touch"()`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "wallet_asset_identity_changed" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
       ON "wallet_asset_identity" FOR EACH STATEMENT EXECUTE FUNCTION "wallet_registry_changed"()`,
    );
    await queryRunner.query(`GRANT SELECT ON "wallet_asset_identity" TO "${API_ROLE}"`);
    await queryRunner.query(`INSERT INTO "wallet_asset_identity" ("id", "symbol", "name", "testnet", "sort_order") VALUES
      ('BTC', 'BTC', 'Bitcoin', false, 10),
      ('test:BTC', 'BTC', 'Test Bitcoin', true, 20),
      ('ETH', 'ETH', 'Ether', false, 40)`);

    await queryRunner.query(`ALTER TABLE "wallet_asset" ADD COLUMN "asset" text`);
    await queryRunner.query(`UPDATE "wallet_asset" a SET "asset" = v."asset" FROM (VALUES
      ('Bitcoin:BTC', 'BTC'),
      ('Spark:BTC', 'BTC'),
      ('BitcoinMutinynet:BTC', 'test:BTC'),
      ('BitcoinTestnet4:BTC', 'test:BTC'),
      ('BitcoinRegtest:BTC', 'test:BTC'),
      ('Ethereum:ETH', 'ETH')) AS v("id", "asset") WHERE a."id" = v."id"`);
    await queryRunner.query(`ALTER TABLE "wallet_asset" ALTER COLUMN "asset" SET NOT NULL`);
    await queryRunner.query(
      `ALTER TABLE "wallet_asset" ADD CONSTRAINT "wallet_asset_asset_fkey"
       FOREIGN KEY ("asset") REFERENCES "wallet_asset_identity" ("id")`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "wallet_asset" DROP COLUMN "asset"`);
    await queryRunner.query(`DROP TABLE "wallet_asset_identity"`);
  }
}
