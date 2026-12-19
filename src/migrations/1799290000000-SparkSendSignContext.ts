import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../database/database-roles';
import { SPARK_RENEW_TRIGGER } from './1799280000000-SparkSendRenew';

/**
 * A Spark send carries the sign context of its package, and a leaf swap with the service provider runs only after the
 * user confirmed the send (docs/spark-spike.md, sections 6.3 and 6.4). New columns of `spark_send_request`:
 *
 * - `sign_context`: what the device needs to rebuild the refunds of the leaves the package gives away (purpose
 *   `send`). The sync service writes it together with `package`.
 * - `swap_sats`: set on a prepared send that has no package yet because the wallet's leaves have to be swapped first:
 *   the value of the leaves the swap gives to the service provider. The sync service writes it.
 * - `confirmed_at`: when the device said that the user confirmed such a send, swap included. The endpoints write it,
 *   once (`SPARK_CONFIRM_CHECK`: only a send that waits for its swap carries it or keeps it).
 * - `swap_started_at`: when the sync service took the confirmation for its one swap. A confirmation is taken once; a
 *   send whose swap was taken and that has no package is never swapped again.
 *
 * The trigger function of a renewal (`SPARK_RENEW_TRIGGER`) is replaced by one that clears these four as well: a send
 * that is `requested` again has no package, no context, and no confirmation, so its next swap needs a new one.
 *
 * Grants: the endpoints may update `confirmed_at` and nothing else of the new columns; the sync service may update
 * `sign_context`, `swap_sats` and `swap_started_at`, never `confirmed_at`.
 */
export const SPARK_SIGN_CONTEXT_COLUMNS = ['sign_context', 'swap_sats', 'confirmed_at', 'swap_started_at'] as const;

/** What the endpoints may update besides the columns of the earlier Spark migrations. */
export const SPARK_SIGN_CONTEXT_API_UPDATE = ['confirmed_at'] as const;

/** What the sync service may update besides the columns of the earlier Spark migrations. */
export const SPARK_SIGN_CONTEXT_SYNC_UPDATE = ['sign_context', 'swap_sats', 'swap_started_at'] as const;

/** A swap is taken only for a confirmed send, and only a send that names a swap is confirmed. */
export const SPARK_CONFIRM_CHECK = 'CHK_spark_send_request_confirmed_swap';

const quoted = (columns: readonly string[]) => columns.map((column) => `"${column}"`).join(', ');

/** What a renewal clears: the columns of migration 1799280000000-SparkSendRenew, and with `context` the new ones. */
function renewFunction(context: boolean): string {
  const cleared = [
    'package',
    'amount_sat',
    'fee_sat',
    'target',
    'payment_id',
    'error_code',
    'prepared_at',
    'expires_at',
    ...(context ? SPARK_SIGN_CONTEXT_COLUMNS : []),
  ];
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

export class SparkSendSignContext1799290000000 implements MigrationInterface {
  name = 'SparkSendSignContext1799290000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "spark_send_request"
      ADD COLUMN "sign_context" jsonb NULL,
      ADD COLUMN "swap_sats" bigint NULL CHECK ("swap_sats" > 0),
      ADD COLUMN "confirmed_at" timestamptz NULL,
      ADD COLUMN "swap_started_at" timestamptz NULL,
      ADD CONSTRAINT "${SPARK_CONFIRM_CHECK}" CHECK (
        ("confirmed_at" IS NULL OR "swap_sats" IS NOT NULL) AND ("swap_started_at" IS NULL OR "confirmed_at" IS NOT NULL)
      )`);
    await queryRunner.query(renewFunction(true));
    await queryRunner.query(
      `GRANT UPDATE (${quoted(SPARK_SIGN_CONTEXT_API_UPDATE)}) ON "spark_send_request" TO "${API_ROLE}"`,
    );
    await queryRunner.query(
      `GRANT UPDATE (${quoted(SPARK_SIGN_CONTEXT_SYNC_UPDATE)}) ON "spark_send_request" TO "${SYNC_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(renewFunction(false));
    // Dropping a column drops its grants and its checks with it.
    await queryRunner.query(
      `ALTER TABLE "spark_send_request" ${SPARK_SIGN_CONTEXT_COLUMNS.map((column) => `DROP COLUMN "${column}"`).join(', ')}`,
    );
  }
}
