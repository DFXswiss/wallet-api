import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE } from '../database/database-roles';
import { SPARK_SWAP_PACKAGE_COLUMN, sparkSwapRenewFunction } from './1799430000000-SparkSwapPackage';

/**
 * The passkey confirmation of a Spark send (feature `transactionPasskeyConfirmation`, README.md, "Transaction
 * confirmation", "Spark sends"). New columns of `spark_send_request`:
 *
 * - `passkey_confirmed_at`: when wallet-api took a confirmation of the send (`POST /v1/wallet/spark/send/:id/confirm`
 *   with `confirmation`, checked and used up in the same transaction).
 * - `confirmed_amount_sat`, `confirmed_fee_sat`: the amount and fee of the prepared send the confirmation was bound to.
 *   While the feature is on, the endpoints store a signature only for a package with exactly these.
 *
 * All three are set together or none (`SPARK_SEND_CONFIRMATION_CHECK`). A renewal clears them: the trigger function of
 * `SPARK_RENEW_TRIGGER` is replaced by one that clears them besides the columns of the earlier migrations, so a send
 * prepared anew needs a new confirmation.
 *
 * Grants: the endpoints may update the three columns; the sync service never touches them.
 */
export const SPARK_SEND_CONFIRMATION_COLUMNS = [
  'passkey_confirmed_at',
  'confirmed_amount_sat',
  'confirmed_fee_sat',
] as const;
export const SPARK_SEND_CONFIRMATION_CHECK = 'CHK_spark_send_request_passkey_confirmation';

const quoted = (columns: readonly string[]) => columns.map((column) => `"${column}"`).join(', ');

/** The renewal function of migration `1799430000000-SparkSwapPackage`, and with `confirmation` the one that clears the new columns too. */
export function sparkConfirmationRenewFunction(confirmation: boolean): string {
  const base = sparkSwapRenewFunction(true);
  if (!confirmation) {
    return base;
  }
  const cleared = SPARK_SEND_CONFIRMATION_COLUMNS.map((column) => `NEW."${column}" := NULL;`).join('\n        ');
  const anchor = `NEW."${SPARK_SWAP_PACKAGE_COLUMN}" := NULL;`;
  return base.replace(anchor, `${anchor}\n        ${cleared}`);
}

export class SparkSendConfirmation1799440000000 implements MigrationInterface {
  name = 'SparkSendConfirmation1799440000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "spark_send_request"
      ADD COLUMN "passkey_confirmed_at" timestamptz NULL,
      ADD COLUMN "confirmed_amount_sat" bigint NULL CHECK ("confirmed_amount_sat" >= 0),
      ADD COLUMN "confirmed_fee_sat" bigint NULL CHECK ("confirmed_fee_sat" >= 0),
      ADD CONSTRAINT "${SPARK_SEND_CONFIRMATION_CHECK}" CHECK (
        num_nonnulls("passkey_confirmed_at", "confirmed_amount_sat", "confirmed_fee_sat") IN (0, 3)
      )`);
    await queryRunner.query(sparkConfirmationRenewFunction(true));
    await queryRunner.query(
      `GRANT UPDATE (${quoted(SPARK_SEND_CONFIRMATION_COLUMNS)}) ON "spark_send_request" TO "${API_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sparkConfirmationRenewFunction(false));
    // Dropping a column drops its grant and its checks with it.
    await queryRunner.query(
      `ALTER TABLE "spark_send_request" ${SPARK_SEND_CONFIRMATION_COLUMNS.map((column) => `DROP COLUMN "${column}"`).join(', ')}`,
    );
  }
}
