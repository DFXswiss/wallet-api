import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, DatabaseRole, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * Live events of the Spark wallet and the refresh a user starts (README.md, "Spark" and "Live events"):
 *
 * - `spark_refresh`: one row per started comparison with the Spark network. wallet-api inserts it (`running`), the sync
 *   service ends it (`done` or `failed` with a code). At most one runs per account (`UQ_spark_refresh_running`), so a
 *   second request joins it, and the rows of the last minute are what the limit of started comparisons counts.
 * - `spark_wallet_state.incoming_count` and `incoming_sats`: the transfers that wait at the operators for the wallet
 *   and are not claimed yet, so they are not part of `balance_sats`; both null when none is known.
 * - triggers that send the live event kind `spark` in the transaction of every change the wallet shows: status, error
 *   code, balance and waiting transfers, payments, sends, receives, and the status of a refresh. A write that moves only
 *   `synced_at`, `updated_at` or other bookkeeping sends nothing (`WHEN`). The payload names no other kind: a process
 *   that does not know `spark` ignores the whole payload.
 */
export const SPARK_REFRESH_TABLE = 'spark_refresh';

/** At most one running comparison per account. */
export const SPARK_REFRESH_RUNNING_INDEX = 'UQ_spark_refresh_running';

type Grant = { role: DatabaseRole; privileges: string };

const RESULT_COLUMNS = '"status", "finished_at", "error_code"';

export const SPARK_REFRESH_GRANTS: readonly Grant[] = [
  { role: API_ROLE, privileges: `SELECT, INSERT, UPDATE (${RESULT_COLUMNS})` },
  { role: SYNC_ROLE, privileges: `SELECT, UPDATE (${RESULT_COLUMNS}), DELETE` },
];

type RowTrigger = { table: string; name: string; events: 'INSERT' | 'UPDATE'; when?: string };

const distinct = (columns: readonly string[]) =>
  columns.map((column) => `OLD."${column}" IS DISTINCT FROM NEW."${column}"`).join(' OR ');

const onChange = (table: string, name: string, when: string): RowTrigger[] => [
  { table, name: `live_${name}_insert`, events: 'INSERT' },
  { table, name: `live_${name}_update`, events: 'UPDATE', when },
];

export const SPARK_LIVE_TRIGGERS: readonly RowTrigger[] = [
  ...onChange(
    'spark_wallet_state',
    'spark_state',
    distinct(['status', 'error_code', 'balance_sats', 'incoming_count', 'incoming_sats']),
  ),
  ...onChange('spark_payment', 'spark_payment', distinct(['status', 'amount_sats', 'fee_sats', 'paid_at', 'details'])),
  // `prepared_at` moves with every package that is stored, so the package itself is not compared.
  ...onChange(
    'spark_send_request',
    'spark_send',
    distinct(['status', 'prepared_at', 'swap_sats', 'confirmed_at', 'payment_id', 'error_code', 'expires_at']),
  ),
  ...onChange('spark_receive_request', 'spark_receive', distinct(['status', 'payment_request', 'error_code'])),
  ...onChange(SPARK_REFRESH_TABLE, 'spark_refresh', distinct(['status'])),
];

export class SparkLiveEvents1799573400000 implements MigrationInterface {
  name = 'SparkLiveEvents1799573400000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // As in SparkWallet: the roles must exist or be creatable, so the migration never counts as done without grants.
    for (const role of [API_ROLE, SYNC_ROLE] as const) {
      await queryRunner.query(requireRoleSql(role));
    }
    await queryRunner.query(`CREATE TABLE "spark_refresh" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "status" text NOT NULL DEFAULT 'running' CHECK ("status" IN ('running', 'done', 'failed')),
      "requested_at" timestamptz NOT NULL DEFAULT now(),
      "finished_at" timestamptz,
      "error_code" text,
      CHECK (("status" = 'running') = ("finished_at" IS NULL)),
      CHECK (("status" = 'failed') = ("error_code" IS NOT NULL))
    )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "${SPARK_REFRESH_RUNNING_INDEX}" ON "${SPARK_REFRESH_TABLE}" ("wallet_account_id")
       WHERE "status" = 'running'`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_spark_refresh_account" ON "${SPARK_REFRESH_TABLE}" ("wallet_account_id", "requested_at" DESC)`,
    );
    for (const grant of SPARK_REFRESH_GRANTS) {
      await queryRunner.query(`GRANT ${grant.privileges} ON "${SPARK_REFRESH_TABLE}" TO "${grant.role}"`);
    }
    await queryRunner.query(`ALTER TABLE "spark_wallet_state"
      ADD COLUMN "incoming_count" integer,
      ADD COLUMN "incoming_sats" bigint,
      ADD CONSTRAINT "CHK_spark_wallet_state_incoming" CHECK (
        ("incoming_count" IS NULL AND "incoming_sats" IS NULL)
        OR ("incoming_count" IS NOT NULL AND "incoming_sats" IS NOT NULL AND "incoming_count" > 0 AND "incoming_sats" >= 0)
      )`);
    for (const trigger of SPARK_LIVE_TRIGGERS) {
      const when = trigger.when ? ` WHEN (${trigger.when})` : '';
      await queryRunner.query(
        `CREATE TRIGGER "${trigger.name}" AFTER ${trigger.events} ON "${trigger.table}"
         FOR EACH ROW${when} EXECUTE FUNCTION "live_account_row_changed"('spark')`,
      );
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const trigger of SPARK_LIVE_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER IF EXISTS "${trigger.name}" ON "${trigger.table}"`);
    }
    await queryRunner.query(`ALTER TABLE "spark_wallet_state"
      DROP CONSTRAINT IF EXISTS "CHK_spark_wallet_state_incoming",
      DROP COLUMN IF EXISTS "incoming_sats",
      DROP COLUMN IF EXISTS "incoming_count"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "${SPARK_REFRESH_TABLE}"`);
  }
}
