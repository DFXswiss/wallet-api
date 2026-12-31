import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE } from '../database/database-roles';

/**
 * The OpenCryptoPay payment a Lightning send belongs to (README.md, "OpenCryptoPay"). New column of `lnurl_lookup` and
 * `spark_send_request`:
 *
 * - `open_crypto_pay_id`: the payment (`open_crypto_pay_payment`) for which the lookup was made; a renewal of the lookup
 *   and a send of it take it over. Null for every other lookup and send. No foreign key: a payment is removed after a
 *   day, the send and its record stay.
 *
 * The endpoints write it with the row, and nobody changes it. No index: a payment looks for its send among the sends of
 * its account.
 *
 * The rows stored before get it where it is certain: a lookup its payment names, a renewed one when exactly one payment
 * can be its origin, and a send from its lookup. Every other one stays null and shows on no payment but the one that
 * names its lookup. What keeps a payment from being paid twice does not read this column.
 */
export const OPEN_CRYPTO_PAY_ID_COLUMN = 'open_crypto_pay_id';
export const OPEN_CRYPTO_PAY_ID_TABLES = ['lnurl_lookup', 'spark_send_request'] as const;

export class OpenCryptoPaySend1799556360000 implements MigrationInterface {
  name = 'OpenCryptoPaySend1799556360000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const table of OPEN_CRYPTO_PAY_ID_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" ADD COLUMN "${OPEN_CRYPTO_PAY_ID_COLUMN}" uuid`);
      await queryRunner.query(`GRANT INSERT ("${OPEN_CRYPTO_PAY_ID_COLUMN}") ON "${table}" TO "${API_ROLE}"`);
    }
    await queryRunner.query(`UPDATE "lnurl_lookup" l SET "open_crypto_pay_id" = p."id"
      FROM "open_crypto_pay_payment" p
      WHERE p."lookup_id" = l."id" AND p."wallet_account_id" = l."wallet_account_id"`);
    // A renewed lookup has the link and the provider's payment of its origin, and is younger than it.
    await queryRunner.query(`UPDATE "lnurl_lookup" l SET "open_crypto_pay_id" = origin."id"
      FROM (
        SELECT r."id" AS "lookup_id", min(p."id"::text)::uuid AS "id"
        FROM "lnurl_lookup" r
        JOIN "open_crypto_pay_payment" p ON p."wallet_account_id" = r."wallet_account_id" AND p."lookup_id" IS NOT NULL
          AND p."link" = r."target" AND p."offer"->>'paymentId' = r."seen_payment_id"
          AND p."created_at" <= r."requested_at"
        WHERE r."open_crypto_pay_id" IS NULL
        GROUP BY r."id" HAVING count(*) = 1
      ) origin
      WHERE origin."lookup_id" = l."id"`);
    await queryRunner.query(`UPDATE "spark_send_request" s SET "open_crypto_pay_id" = l."open_crypto_pay_id"
      FROM "lnurl_lookup" l
      WHERE l."id" = s."lnurl_lookup_id" AND l."wallet_account_id" = s."wallet_account_id"
        AND l."open_crypto_pay_id" IS NOT NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Dropping a column drops its grant with it.
    for (const table of OPEN_CRYPTO_PAY_ID_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "${OPEN_CRYPTO_PAY_ID_COLUMN}"`);
    }
  }
}
