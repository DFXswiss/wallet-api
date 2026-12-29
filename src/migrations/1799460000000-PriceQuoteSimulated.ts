import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Marks a current price as invented: the sync service sets `simulated` with every price of the price simulator
 * (docs/sync-service.md, "Price simulator") and of a rate derived from one, and clears it with the next price of a real
 * source. A simulated price is
 * shown like any other, but no amount in fiat is converted to sats with it (`SparkService.convert`). Every price stored
 * before comes from a real source, so the default is false. The grants of `price_quote` cover the new column.
 */
export class PriceQuoteSimulated1799460000000 implements MigrationInterface {
  name = 'PriceQuoteSimulated1799460000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "price_quote" ADD COLUMN "simulated" boolean NOT NULL DEFAULT false`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Without the column an invented price would read as a real one.
    await queryRunner.query(`DELETE FROM "price_quote" WHERE "simulated"`);
    await queryRunner.query(`ALTER TABLE "price_quote" DROP COLUMN "simulated"`);
  }
}
