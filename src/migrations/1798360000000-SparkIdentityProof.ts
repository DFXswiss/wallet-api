import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * A Spark identity is bound to an account only with a proof that the device holds its key (docs/spark-spike.md,
 * section 9):
 *
 * - `spark_identity_challenge`: the challenge the endpoints issue for one account, one purpose (storing the Spark
 *   address, or starting a session) and one identity. It is short-lived and taken (deleted) by the first proof that
 *   names it, whether that proof holds or not. One row per account and purpose: a new challenge replaces the old one,
 *   so the table never grows beyond two rows per account. Only the endpoints use it.
 * - `UQ_spark_session_open_identity`: an identity has at most one session that is not ended, across all accounts, so
 *   the sync service never opens two SDK instances on one identity (and one storage). Sessions that would break it are
 *   ended first, the most recently seen one of each identity is kept.
 */
export const SPARK_IDENTITY_CHALLENGE_TABLE = 'spark_identity_challenge';
export const SPARK_IDENTITY_PURPOSES = ['address', 'session'] as const;
export const SPARK_OPEN_IDENTITY_INDEX = 'UQ_spark_session_open_identity';

export class SparkIdentityProof1798360000000 implements MigrationInterface {
  name = 'SparkIdentityProof1798360000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    const purposes = SPARK_IDENTITY_PURPOSES.map((purpose) => `'${purpose}'`).join(', ');
    await queryRunner.query(`CREATE TABLE "spark_identity_challenge" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "purpose" text NOT NULL CHECK ("purpose" IN (${purposes})),
      "identity_public_key" text NOT NULL CHECK ("identity_public_key" ~ '^0[23][0-9a-f]{64}$'),
      "challenge" text NOT NULL CHECK ("challenge" ~ '^[0-9a-f]{64}$'),
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "expires_at" timestamptz NOT NULL,
      PRIMARY KEY ("wallet_account_id", "purpose")
    )`);
    await queryRunner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON "${SPARK_IDENTITY_CHALLENGE_TABLE}" TO "${API_ROLE}"`,
    );

    await queryRunner.query(`UPDATE "spark_session" SET "ended_at" = now()
      WHERE "ended_at" IS NULL AND "wallet_account_id" NOT IN (
        SELECT DISTINCT ON ("identity_public_key") "wallet_account_id" FROM "spark_session"
        WHERE "ended_at" IS NULL
        ORDER BY "identity_public_key", "last_seen_at" DESC, "wallet_account_id"
      )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "${SPARK_OPEN_IDENTITY_INDEX}" ON "spark_session" ("identity_public_key") WHERE "ended_at" IS NULL`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "${SPARK_OPEN_IDENTITY_INDEX}"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "${SPARK_IDENTITY_CHALLENGE_TABLE}"`);
  }
}
