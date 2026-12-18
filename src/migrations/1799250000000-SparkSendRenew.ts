import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE } from '../database/database-roles';

/**
 * A Spark send takes a request id of the device and an amount in fiat, and a prepared send can be renewed (README.md,
 * "Spark"). New columns of `spark_send_request`:
 *
 * - `client_request_id`: the UUID the device makes per payment intent. An account has at most one send per id
 *   (`SPARK_CLIENT_REQUEST_INDEX`), so a request that is sent again answers the row of the first one.
 * - `fiat_amount`, `fiat_currency`, `fiat_price`, `fiat_price_time`: the amount the user entered in fiat and the price
 *   of `price_quote` it was converted with, once, into `amount_sats`. All four or none.
 * - `requested_at`: when the send last became `requested`: at its insert, and again at each renewal. The sync service
 *   counts its request timeout from here (`created_at` before).
 *
 * A renewal is the one way back to `requested`. The trigger `SPARK_RENEW_TRIGGER` carries it out in the database, for
 * whoever makes the update: it allows it only for a send that is `prepared` or `expired` and was never signed, and it
 * clears the old package and what belongs to it, so a `requested` send never carries a package. A send with a
 * signature can therefore never be prepared again: it is published at most once.
 *
 * Grants: the endpoints may insert the new request columns and nothing else. They renew with the columns they may
 * already update (`status`, `updated_at`); the trigger writes the rest.
 */
export const SPARK_CLIENT_REQUEST_INDEX = 'UQ_spark_send_request_client_request';
export const SPARK_RENEW_TRIGGER = 'spark_send_request_renew';
export const SPARK_FIAT_CHECK = 'CHK_spark_send_request_fiat';

/** The currencies of `price_quote` (src/prices/price-periods.ts); a migration names its values itself. */
const FIAT_CURRENCIES = ['chf', 'eur', 'usd'];

export const SPARK_SEND_RENEW_COLUMNS = [
  'client_request_id',
  'fiat_amount',
  'fiat_currency',
  'fiat_price',
  'fiat_price_time',
  'requested_at',
] as const;

/** What the endpoints may insert besides the columns of migration 1798200000000-SparkWallet. */
export const SPARK_SEND_RENEW_API_INSERT = [
  'client_request_id',
  'fiat_amount',
  'fiat_currency',
  'fiat_price',
  'fiat_price_time',
] as const;

const quoted = (columns: readonly string[]) => columns.map((column) => `"${column}"`).join(', ');

export class SparkSendRenew1799250000000 implements MigrationInterface {
  name = 'SparkSendRenew1799250000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const currencies = FIAT_CURRENCIES.map((currency) => `'${currency}'`).join(', ');
    await queryRunner.query(`ALTER TABLE "spark_send_request"
      ADD COLUMN "client_request_id" uuid NULL,
      ADD COLUMN "fiat_amount" numeric(12, 2) NULL CHECK ("fiat_amount" > 0),
      ADD COLUMN "fiat_currency" text NULL CHECK ("fiat_currency" IN (${currencies})),
      ADD COLUMN "fiat_price" double precision NULL CHECK ("fiat_price" > 0),
      ADD COLUMN "fiat_price_time" timestamptz NULL,
      ADD COLUMN "requested_at" timestamptz NOT NULL DEFAULT now(),
      ADD CONSTRAINT "${SPARK_FIAT_CHECK}" CHECK (
        num_nonnulls("fiat_amount", "fiat_currency", "fiat_price", "fiat_price_time") IN (0, 4)
      )`);
    await queryRunner.query(`UPDATE "spark_send_request" SET "requested_at" = "created_at"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "${SPARK_CLIENT_REQUEST_INDEX}" ON "spark_send_request" ("wallet_account_id", "client_request_id")
       WHERE "client_request_id" IS NOT NULL`,
    );
    await queryRunner.query(`CREATE FUNCTION "${SPARK_RENEW_TRIGGER}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD."status" NOT IN ('prepared', 'expired') OR OLD."signed_at" IS NOT NULL OR OLD."signature" IS NOT NULL THEN
          RAISE EXCEPTION 'spark_send_request: only a prepared or expired send without a signature is renewed'
            USING ERRCODE = 'check_violation';
        END IF;
        NEW."package" := NULL;
        NEW."amount_sat" := NULL;
        NEW."fee_sat" := NULL;
        NEW."target" := NULL;
        NEW."payment_id" := NULL;
        NEW."error_code" := NULL;
        NEW."prepared_at" := NULL;
        NEW."expires_at" := NULL;
        NEW."requested_at" := now();
        RETURN NEW;
      END
    $$`);
    await queryRunner.query(
      `CREATE TRIGGER "${SPARK_RENEW_TRIGGER}" BEFORE UPDATE ON "spark_send_request" FOR EACH ROW
       WHEN (NEW."status" = 'requested' AND OLD."status" <> 'requested')
       EXECUTE FUNCTION "${SPARK_RENEW_TRIGGER}"()`,
    );
    await queryRunner.query(
      `GRANT INSERT (${quoted(SPARK_SEND_RENEW_API_INSERT)}) ON "spark_send_request" TO "${API_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER IF EXISTS "${SPARK_RENEW_TRIGGER}" ON "spark_send_request"`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "${SPARK_RENEW_TRIGGER}"()`);
    await queryRunner.query(`DROP INDEX IF EXISTS "${SPARK_CLIENT_REQUEST_INDEX}"`);
    // Dropping a column drops its grants and its checks with it.
    await queryRunner.query(
      `ALTER TABLE "spark_send_request" ${SPARK_SEND_RENEW_COLUMNS.map((column) => `DROP COLUMN "${column}"`).join(', ')}`,
    );
  }
}
