import { MigrationInterface, QueryRunner } from 'typeorm';

/** The asset ids of the asset registry (`<network id>:<symbol>`), the check of `1798800000000-PortfolioHistory`. */
const REGISTRY_ASSET = `"asset_id" ~ '^[A-Z][A-Za-z0-9]{0,63}:[A-Za-z0-9][A-Za-z0-9.]{0,15}$'`;

/**
 * The fiat balances of the linked DFX account as holdings of the pre-computed portfolio (README.md, "Portfolio"): the
 * assets `fiat:EUR` and `fiat:CHF` of the source `fiat`, which the asset id check of `portfolio_holding` refused until
 * now. Only these two are added; every other asset id still has to be a key of the asset registry. No grant changes:
 * the sync service already reads the DFX link and the fiat tables it values, and wallet-api already reads the
 * portfolio tables.
 */
export class PortfolioFiatHolding1799120000000 implements MigrationInterface {
  name = 'PortfolioFiatHolding1799120000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "portfolio_holding" DROP CONSTRAINT "portfolio_holding_asset_id_check"`);
    await queryRunner.query(
      `ALTER TABLE "portfolio_holding" ADD CONSTRAINT "portfolio_holding_asset_id_check"
       CHECK (${REGISTRY_ASSET} OR "asset_id" IN ('fiat:EUR', 'fiat:CHF'))`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The fiat holdings go (their points with them), and their accounts are computed again by the next run of the
    // portfolio job (an inputs key that matches nothing), so no stored total keeps a value of a holding that is gone.
    await queryRunner.query(
      `UPDATE "portfolio_account" SET "inputs_key" = '' WHERE "wallet_account_id" IN (
         SELECT "wallet_account_id" FROM "portfolio_holding" WHERE "asset_id" IN ('fiat:EUR', 'fiat:CHF'))`,
    );
    await queryRunner.query(`DELETE FROM "portfolio_holding" WHERE "asset_id" IN ('fiat:EUR', 'fiat:CHF')`);
    await queryRunner.query(`ALTER TABLE "portfolio_holding" DROP CONSTRAINT "portfolio_holding_asset_id_check"`);
    await queryRunner.query(
      `ALTER TABLE "portfolio_holding" ADD CONSTRAINT "portfolio_holding_asset_id_check" CHECK (${REGISTRY_ASSET})`,
    );
  }
}
