import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE } from '../database/database-roles';

/**
 * A Lightning invoice can be asked for in fiat (`amountFiat` of `POST /v1/wallet/spark/receive`, README.md "Spark"). New
 * columns of `spark_receive_request`, as those of a send (migration 1799270000000-SparkSendRenew):
 *
 * - `fiat_amount`, `fiat_currency`, `fiat_price`, `fiat_price_time`: the amount the user entered in fiat and the price
 *   of `price_quote` it was converted with, once, into `amount_sats`. All four or none, and only for a `bolt11` request
 *   with an amount (`SPARK_RECEIVE_FIAT_CHECK`): the invoice asks for exactly those sats.
 *
 * The endpoints write them with the request and never change them; the sync service only reads them.
 */
export const SPARK_RECEIVE_FIAT_COLUMNS = ['fiat_amount', 'fiat_currency', 'fiat_price', 'fiat_price_time'] as const;
export const SPARK_RECEIVE_FIAT_CHECK = 'CHK_spark_receive_request_fiat';

/** The currencies of `price_quote` (src/prices/price-periods.ts); a migration names its values itself. */
const FIAT_CURRENCIES = ['chf', 'eur', 'usd'];

export class SparkReceiveFiat1799310000000 implements MigrationInterface {
  name = 'SparkReceiveFiat1799310000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const currencies = FIAT_CURRENCIES.map((currency) => `'${currency}'`).join(', ');
    await queryRunner.query(`ALTER TABLE "spark_receive_request"
      ADD COLUMN "fiat_amount" numeric(12, 2) NULL CHECK ("fiat_amount" > 0),
      ADD COLUMN "fiat_currency" text NULL CHECK ("fiat_currency" IN (${currencies})),
      ADD COLUMN "fiat_price" double precision NULL CHECK ("fiat_price" > 0),
      ADD COLUMN "fiat_price_time" timestamptz NULL,
      ADD CONSTRAINT "${SPARK_RECEIVE_FIAT_CHECK}" CHECK (
        num_nonnulls("fiat_amount", "fiat_currency", "fiat_price", "fiat_price_time") = 0
        OR (num_nonnulls("fiat_amount", "fiat_currency", "fiat_price", "fiat_price_time") = 4
            AND "method" = 'bolt11' AND "amount_sats" IS NOT NULL)
      )`);
    await queryRunner.query(
      `GRANT INSERT (${SPARK_RECEIVE_FIAT_COLUMNS.map((column) => `"${column}"`).join(', ')}) ON "spark_receive_request" TO "${API_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Dropping a column drops its grants and its checks with it.
    await queryRunner.query(
      `ALTER TABLE "spark_receive_request" ${SPARK_RECEIVE_FIAT_COLUMNS.map((column) => `DROP COLUMN "${column}"`).join(', ')}`,
    );
  }
}
