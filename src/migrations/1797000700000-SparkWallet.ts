import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, DatabaseRole, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The Spark tables of docs/spark-spike.md (step S1). The Breez SDK runs in the sync service; the device signs. Every
 * request and answer between the two goes through these tables, so no wallet-api endpoint reaches Spark, Breez or the
 * SSP (docs/architecture-rule.md).
 *
 * Who writes what is fixed by the grants, down to the column:
 *
 * - `spark_session`: the device's live session (endpoints). The sync service runs an SDK instance only while it is live.
 * - `spark_wallet_state`: the SDK state, balance and sync time of a wallet (sync service).
 * - `spark_sign_request`: a signer call of the SDK (sync service); the device's answer or refusal (endpoints, only the
 *   answer columns). The sync service may change only the status of a request (to expire it), never its answer.
 * - `spark_payment`: the payment history as the SDK reports it, without preimages (sync service).
 * - `spark_receive_request`: a receive the user started (endpoints); its invoice or address (sync service).
 * - `spark_send_request`: a send the user started (endpoints); the unsigned package and the outcome (sync service); the
 *   device's signature of the package or its refusal (endpoints).
 *
 * A send runs requested → prepared → signed → publishing → published. `publishing` is claimed before the package goes
 * to the operators and is never sent twice: the outcome of a publish that ended without an answer is settled from the
 * wallet's payments, and stays `unknown` when they do not show it. Other ends: failed, refused (by the device),
 * expired (not signed, or not published, in time).
 */
export const SPARK_TABLES = [
  'spark_session',
  'spark_wallet_state',
  'spark_sign_request',
  'spark_payment',
  'spark_receive_request',
  'spark_send_request',
] as const;

export const SPARK_SEND_STATUSES = [
  'requested',
  'prepared',
  'signed',
  'publishing',
  'published',
  'unknown',
  'failed',
  'refused',
  'expired',
] as const;

/** The sends that may still go out, of which an invoice may have one (`SPARK_OPEN_INVOICE_INDEX`). */
export const SPARK_OPEN_INVOICE_PREDICATE = `"status" IN ('requested', 'prepared', 'signed', 'publishing', 'unknown') AND "destination" LIKE 'lnbc%'`;
export const SPARK_OPEN_INVOICE_INDEX = 'UQ_spark_send_request_open_invoice';

type Grant = { role: DatabaseRole; table: (typeof SPARK_TABLES)[number]; privileges: string };

export const SPARK_GRANTS: readonly Grant[] = [
  {
    role: API_ROLE,
    table: 'spark_session',
    privileges:
      'SELECT, INSERT ("wallet_account_id", "identity_public_key"), ' +
      'UPDATE ("identity_public_key", "started_at", "last_seen_at", "ended_at")',
  },
  { role: SYNC_ROLE, table: 'spark_session', privileges: 'SELECT' },

  { role: SYNC_ROLE, table: 'spark_wallet_state', privileges: 'SELECT, INSERT, UPDATE, DELETE' },
  { role: API_ROLE, table: 'spark_wallet_state', privileges: 'SELECT' },

  {
    role: SYNC_ROLE,
    table: 'spark_sign_request',
    privileges:
      'SELECT, INSERT ("wallet_account_id", "job", "job_ref", "signer", "method", "request", "expires_at"), ' +
      'UPDATE ("status"), DELETE',
  },
  {
    role: API_ROLE,
    table: 'spark_sign_request',
    privileges: 'SELECT, UPDATE ("status", "answer", "refusal_code", "answered_at")',
  },

  { role: SYNC_ROLE, table: 'spark_payment', privileges: 'SELECT, INSERT, UPDATE, DELETE' },
  { role: API_ROLE, table: 'spark_payment', privileges: 'SELECT' },

  // The endpoints insert only the request; status, invoice and error keep their defaults until the sync service writes them.
  {
    role: API_ROLE,
    table: 'spark_receive_request',
    privileges: 'SELECT, INSERT ("wallet_account_id", "method", "amount_sats", "description")',
  },
  {
    role: SYNC_ROLE,
    table: 'spark_receive_request',
    privileges: 'SELECT, UPDATE ("status", "payment_request", "error_code", "updated_at"), DELETE',
  },

  {
    role: API_ROLE,
    table: 'spark_send_request',
    privileges:
      'SELECT, INSERT ("wallet_account_id", "destination", "amount_sats"), ' +
      'UPDATE ("status", "signature", "signed_at", "error_code", "updated_at")',
  },
  {
    role: SYNC_ROLE,
    table: 'spark_send_request',
    privileges:
      'SELECT, UPDATE ("status", "package", "amount_sat", "fee_sat", "target", "payment_id", "error_code", ' +
      '"prepared_at", "published_at", "expires_at", "updated_at"), DELETE',
  },
];

export class SparkWallet1797000700000 implements MigrationInterface {
  name = 'SparkWallet1797000700000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // As in SyncJobState: the roles must exist or be creatable, so the migration never counts as done without grants.
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "spark_session" (
      "wallet_account_id" uuid PRIMARY KEY REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "identity_public_key" text NOT NULL CHECK ("identity_public_key" ~ '^0[23][0-9a-f]{64}$'),
      "started_at" timestamptz NOT NULL DEFAULT now(),
      "last_seen_at" timestamptz NOT NULL DEFAULT now(),
      "ended_at" timestamptz NULL
    )`);

    await queryRunner.query(`CREATE TABLE "spark_wallet_state" (
      "wallet_account_id" uuid PRIMARY KEY REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "status" text NOT NULL CHECK ("status" IN ('connecting', 'ready', 'failed', 'closed')),
      "error_code" text NULL,
      "balance_sats" bigint NULL CHECK ("balance_sats" >= 0),
      "synced_at" timestamptz NULL,
      "updated_at" timestamptz NOT NULL DEFAULT now()
    )`);

    await queryRunner.query(`CREATE TABLE "spark_sign_request" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "job" text NOT NULL CHECK ("job" IN ('session', 'claim', 'receive', 'send')),
      "job_ref" uuid NULL,
      "signer" text NOT NULL CHECK ("signer" IN ('spark', 'breez')),
      "method" text NOT NULL,
      "request" jsonb NOT NULL,
      "status" text NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'answered', 'refused', 'expired')),
      "answer" jsonb NULL,
      "refusal_code" text NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "expires_at" timestamptz NOT NULL,
      "answered_at" timestamptz NULL
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_spark_sign_request_pending" ON "spark_sign_request" ("wallet_account_id", "created_at") WHERE "status" = 'pending'`,
    );

    await queryRunner.query(`CREATE TABLE "spark_payment" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "id" text NOT NULL,
      "direction" text NOT NULL CHECK ("direction" IN ('send', 'receive')),
      "method" text NOT NULL,
      "status" text NOT NULL CHECK ("status" IN ('pending', 'completed', 'failed')),
      "amount_sats" bigint NOT NULL CHECK ("amount_sats" >= 0),
      "fee_sats" bigint NOT NULL DEFAULT 0 CHECK ("fee_sats" >= 0),
      "paid_at" timestamptz NOT NULL,
      "details" jsonb NOT NULL DEFAULT '{}',
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY ("wallet_account_id", "id")
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_spark_payment_history" ON "spark_payment" ("wallet_account_id", "paid_at" DESC, "id")`,
    );

    await queryRunner.query(`CREATE TABLE "spark_receive_request" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "method" text NOT NULL CHECK ("method" IN ('bolt11', 'sparkAddress')),
      "amount_sats" bigint NULL CHECK ("amount_sats" > 0),
      "description" text NULL,
      "status" text NOT NULL DEFAULT 'requested' CHECK ("status" IN ('requested', 'ready', 'failed')),
      "payment_request" text NULL,
      "error_code" text NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_spark_receive_request_account" ON "spark_receive_request" ("wallet_account_id", "created_at")`,
    );

    const sendStatuses = SPARK_SEND_STATUSES.map((status) => `'${status}'`).join(', ');
    await queryRunner.query(`CREATE TABLE "spark_send_request" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "destination" text NOT NULL,
      "amount_sats" bigint NULL CHECK ("amount_sats" > 0),
      "status" text NOT NULL DEFAULT 'requested' CHECK ("status" IN (${sendStatuses})),
      "package" jsonb NULL,
      "amount_sat" bigint NULL,
      "fee_sat" bigint NULL,
      "target" jsonb NULL,
      "signature" jsonb NULL,
      "payment_id" text NULL,
      "error_code" text NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "prepared_at" timestamptz NULL,
      "signed_at" timestamptz NULL,
      "published_at" timestamptz NULL,
      "expires_at" timestamptz NULL,
      "updated_at" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_spark_send_request_account" ON "spark_send_request" ("wallet_account_id", "created_at")`,
    );
    // One unsettled send per BOLT11 invoice and account: two sends would be settled by the same invoice payment. The
    // endpoints store invoices in lower case, so the prefix is always `lnbc`.
    await queryRunner.query(
      `CREATE UNIQUE INDEX "${SPARK_OPEN_INVOICE_INDEX}" ON "spark_send_request" ("wallet_account_id", "destination")
       WHERE ${SPARK_OPEN_INVOICE_PREDICATE}`,
    );

    for (const grant of SPARK_GRANTS) {
      await queryRunner.query(`GRANT ${grant.privileges} ON "${grant.table}" TO "${grant.role}"`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [...SPARK_TABLES].reverse()) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  }
}
