import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `wallet_asset_identity.price_asset`: the row of `price_source` an asset of the registry takes its price from
 * (docs/asset-prices.md, "Asset key"); null for an asset without a price source. It names `price_source.asset`, not the
 * stored key `price_source.price_asset`. Every asset of the registry that has a source under its own key gets it.
 *
 * The column is nullable without a default: a migration that adds an asset names its price source itself.
 */
export class AssetPriceLink1799540000000 implements MigrationInterface {
  name = 'AssetPriceLink1799540000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "wallet_asset_identity" ADD COLUMN "price_asset" text
       CONSTRAINT "wallet_asset_identity_price_asset_fkey" REFERENCES "price_source" ("asset")`,
    );
    await queryRunner.query(
      `UPDATE "wallet_asset_identity" i SET "price_asset" = s."asset" FROM "price_source" s
       WHERE s."asset" = i."id" AND s."source" IS NOT NULL`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "wallet_asset_identity" DROP COLUMN "price_asset"`);
  }
}
