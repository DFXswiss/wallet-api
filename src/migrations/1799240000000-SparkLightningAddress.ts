import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, DatabaseRole, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The wallet's own Lightning address, step L1 of docs/lightning-address.md (sections 7 and 12):
 *
 * - `spark_lightning_address`: one row per identity and address domain, the sync service's decision at a device session
 *   (job `spark.address`, step L2). `name` is derived from the domain and the identity (section 5); `status` runs
 *   `requested` → `registered`, or ends `failed` with a short `error_code` and is tried again from `next_attempt_at`
 *   (section 6). The sync service reads and writes it; the endpoints only read it (`GET
 *   /v1/wallet/spark/lightning-address`), because the device has nothing to choose. `(domain, name)` is unique only
 *   over `registered` rows, so a second identity whose name collides is stored as `requested` and ends `failed` with
 *   `name-taken` by the LNURL server's answer, never by a failed insert.
 * - `spark_sign_request.job` gains `address`: the sign request of the register message, whose `job_ref` is the id of
 *   the row. The check of 1798200000000-SparkWallet is replaced here; that migration stays as it is.
 */
export const SPARK_LIGHTNING_ADDRESS_TABLE = 'spark_lightning_address';
export const SPARK_LIGHTNING_ADDRESS_STATUSES = ['requested', 'registered', 'failed'] as const;
export const SPARK_LIGHTNING_ADDRESS_IDENTITY_KEY = 'UQ_spark_lightning_address_domain_identity';
export const SPARK_LIGHTNING_ADDRESS_NAME_INDEX = 'UQ_spark_lightning_address_registered_name';

/** The jobs of a sign request before this migration (1798200000000-SparkWallet) and after it. */
export const SPARK_SIGN_JOBS_BEFORE = ['session', 'claim', 'receive', 'send'] as const;
export const SPARK_SIGN_JOBS = [...SPARK_SIGN_JOBS_BEFORE, 'address'] as const;
/** The name Postgres gave the inline check of `job` in 1798200000000-SparkWallet. */
export const SPARK_SIGN_JOB_CHECK = 'spark_sign_request_job_check';

type Grant = { role: DatabaseRole; privileges: string };

// No DELETE: no flow gives a name up (section 4, unregister), and a removed account takes its rows with it (cascade).
export const SPARK_LIGHTNING_ADDRESS_GRANTS: readonly Grant[] = [
  { role: SYNC_ROLE, privileges: 'SELECT, INSERT, UPDATE' },
  { role: API_ROLE, privileges: 'SELECT' },
];

/** A lower-case host name: labels of 1 to 63 letters, digits and inner hyphens, joined by single dots. */
const DOMAIN_LABEL = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_PATTERN = `^${DOMAIN_LABEL}(\\.${DOMAIN_LABEL})*$`;

function list(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(', ');
}

export class SparkLightningAddress1799240000000 implements MigrationInterface {
  name = 'SparkLightningAddress1799240000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // As in SparkWallet: the roles must exist or be creatable, so the migration never counts as done without grants.
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "${SPARK_LIGHTNING_ADDRESS_TABLE}" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "identity_public_key" text NOT NULL CHECK ("identity_public_key" ~ '^0[23][0-9a-f]{64}$'),
      "domain" text NOT NULL CHECK (length("domain") <= 253 AND "domain" ~ '${DOMAIN_PATTERN}'),
      "name" text NOT NULL CHECK ("name" ~ '^[0-9a-f]{16}$'),
      "status" text NOT NULL DEFAULT 'requested' CHECK ("status" IN (${list(SPARK_LIGHTNING_ADDRESS_STATUSES)})),
      "error_code" text NULL CHECK ("error_code" ~ '^[a-z][a-z-]{0,63}$'),
      "attempts" integer NOT NULL DEFAULT 0 CHECK ("attempts" >= 0),
      "next_attempt_at" timestamptz NULL,
      "registered_at" timestamptz NULL,
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "CHK_spark_lightning_address_registered_at" CHECK ("status" <> 'registered' OR "registered_at" IS NOT NULL),
      CONSTRAINT "CHK_spark_lightning_address_failed_code" CHECK ("status" <> 'failed' OR "error_code" IS NOT NULL),
      CONSTRAINT "${SPARK_LIGHTNING_ADDRESS_IDENTITY_KEY}" UNIQUE ("domain", "identity_public_key")
    )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "${SPARK_LIGHTNING_ADDRESS_NAME_INDEX}" ON "${SPARK_LIGHTNING_ADDRESS_TABLE}" ("domain", "name")
       WHERE "status" = 'registered'`,
    );
    // The endpoint reads the row of an account and identity.
    await queryRunner.query(
      `CREATE INDEX "IDX_spark_lightning_address_account" ON "${SPARK_LIGHTNING_ADDRESS_TABLE}" ("wallet_account_id", "identity_public_key")`,
    );
    for (const grant of SPARK_LIGHTNING_ADDRESS_GRANTS) {
      await queryRunner.query(`GRANT ${grant.privileges} ON "${SPARK_LIGHTNING_ADDRESS_TABLE}" TO "${grant.role}"`);
    }

    await queryRunner.query(
      `ALTER TABLE "spark_sign_request" DROP CONSTRAINT "${SPARK_SIGN_JOB_CHECK}",
       ADD CONSTRAINT "${SPARK_SIGN_JOB_CHECK}" CHECK ("job" IN (${list(SPARK_SIGN_JOBS)}))`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Sign requests of the job `address` cannot stay under the old check.
    await queryRunner.query(`DELETE FROM "spark_sign_request" WHERE "job" = 'address'`);
    await queryRunner.query(
      `ALTER TABLE "spark_sign_request" DROP CONSTRAINT "${SPARK_SIGN_JOB_CHECK}",
       ADD CONSTRAINT "${SPARK_SIGN_JOB_CHECK}" CHECK ("job" IN (${list(SPARK_SIGN_JOBS_BEFORE)}))`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "${SPARK_LIGHTNING_ADDRESS_TABLE}"`);
  }
}
