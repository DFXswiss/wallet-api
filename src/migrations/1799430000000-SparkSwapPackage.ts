import { MigrationInterface, QueryRunner } from 'typeorm';
import { SYNC_ROLE } from '../database/database-roles';
import { SPARK_RENEW_TRIGGER } from './1799380000000-SparkSendRenew';

/**
 * A prepared send that needs a leaf swap keeps the swap the user is shown (docs/spark-spike.md, section 6.4). New
 * column of `spark_send_request`:
 *
 * - `swap_package`: the SDK's unsigned `swap` package of the prepare, with exactly the leaves whose value is
 *   `swap_sats`. At the confirmation the sync service carries out this package while its leaves are still held with
 *   the same value; otherwise it builds the swap anew and carries that out only when it gives away exactly the
 *   confirmed value; otherwise the send is renewed. The package is kept because SDK 0.28.3 picks the leaves of a swap
 *   in the order its tree store returns them, which a refresh of the leaves changes, so a swap built anew can differ
 *   with nothing changed by the user. The sync service writes it, together with `swap_sats`.
 *
 * The trigger function of a renewal (`SPARK_RENEW_TRIGGER`) is replaced by one that clears this column as well: a send
 * that is `requested` again is prepared anew, with a new swap the user confirms again. The sync service renews a
 * confirmed send itself when the swap it confirmed can no longer be carried out as it was shown.
 *
 * Grants: the sync service may update `swap_package`; the endpoints never touch it.
 */
export const SPARK_SWAP_PACKAGE_COLUMN = 'swap_package';

/** What the sync service may update besides the columns of the earlier Spark migrations. */
export const SPARK_SWAP_PACKAGE_SYNC_UPDATE = [SPARK_SWAP_PACKAGE_COLUMN] as const;

/** What a renewal clears: the columns of migrations `1799380000000-SparkSendRenew` and `1799390000000-SparkSendSignContext`, and with `swap` the new one. */
const RENEW_CLEARED = [
  'package',
  'amount_sat',
  'fee_sat',
  'target',
  'payment_id',
  'error_code',
  'prepared_at',
  'expires_at',
  'sign_context',
  'swap_sats',
  'confirmed_at',
  'swap_started_at',
];

/** The renewal function of migration `1799390000000-SparkSendSignContext`, and with `swap` the one that clears `swap_package` as well. */
export function sparkSwapRenewFunction(swap: boolean): string {
  const cleared = swap ? [...RENEW_CLEARED, SPARK_SWAP_PACKAGE_COLUMN] : RENEW_CLEARED;
  return `CREATE OR REPLACE FUNCTION "${SPARK_RENEW_TRIGGER}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD."status" NOT IN ('prepared', 'expired') OR OLD."signed_at" IS NOT NULL OR OLD."signature" IS NOT NULL THEN
          RAISE EXCEPTION 'spark_send_request: only a prepared or expired send without a signature is renewed'
            USING ERRCODE = 'check_violation';
        END IF;
        ${cleared.map((column) => `NEW."${column}" := NULL;`).join('\n        ')}
        NEW."requested_at" := now();
        RETURN NEW;
      END
    $$`;
}

export class SparkSwapPackage1799430000000 implements MigrationInterface {
  name = 'SparkSwapPackage1799430000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "spark_send_request"
      ADD COLUMN "${SPARK_SWAP_PACKAGE_COLUMN}" jsonb NULL,
      ADD CONSTRAINT "CHK_spark_send_request_swap_package" CHECK (
        "${SPARK_SWAP_PACKAGE_COLUMN}" IS NULL OR "swap_sats" IS NOT NULL
      )`);
    await queryRunner.query(sparkSwapRenewFunction(true));
    await queryRunner.query(`GRANT UPDATE ("${SPARK_SWAP_PACKAGE_COLUMN}") ON "spark_send_request" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sparkSwapRenewFunction(false));
    // Dropping a column drops its grant and its check with it.
    await queryRunner.query(`ALTER TABLE "spark_send_request" DROP COLUMN "${SPARK_SWAP_PACKAGE_COLUMN}"`);
  }
}
