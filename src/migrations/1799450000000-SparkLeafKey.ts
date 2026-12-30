import { MigrationInterface, QueryRunner } from 'typeorm';
import { DatabaseRole, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The leaf public keys the device answered (`getPublicKeyForLeaf`, docs/spark-spike.md, section 4), kept by the sync
 * service across restarts and wallet reopens (`src/sync/spark/spark-leaf-key-store.ts`):
 *
 * - `spark_leaf_key`: one row per wallet account, identity public key of the session and leaf id. `public_key` is the
 *   device's answer in the wire form of the sign requests (`spark-codec.ts`, as `spark_sign_request.answer` holds it),
 *   so it decodes to exactly the value and type of a fresh answer. A public key only; no other signer answer is stored.
 *   `stored_at` is when the device answered; the sync service deletes a row after `SPARK_LEAF_KEY_RETENTION_DAYS`
 *   (job `spark.purge`), so the rows of leaves the wallet no longer holds do not grow without limit.
 *
 * Grants: only the sync service reads and writes it (read, insert, update of the key and its time, delete for the
 * purge); the endpoints get nothing, because no route reads it. A removed account takes its rows with it (cascade).
 */
export const SPARK_LEAF_KEY_TABLE = 'spark_leaf_key';

/** The longest leaf id that is stored; a leaf id of the SDK is a UUID (36 characters). */
export const SPARK_LEAF_ID_MAX_LENGTH = 128;

type Grant = { role: DatabaseRole; privileges: string };

export const SPARK_LEAF_KEY_GRANTS: readonly Grant[] = [
  { role: SYNC_ROLE, privileges: 'SELECT, INSERT, UPDATE ("public_key", "stored_at"), DELETE' },
];

export class SparkLeafKey1799450000000 implements MigrationInterface {
  name = 'SparkLeafKey1799450000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // As in SparkWallet: the role must exist or be creatable, so the migration never counts as done without grants.
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "${SPARK_LEAF_KEY_TABLE}" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "identity_public_key" text NOT NULL CHECK ("identity_public_key" ~ '^0[23][0-9a-f]{64}$'),
      "leaf_id" text NOT NULL CHECK (length("leaf_id") BETWEEN 1 AND ${SPARK_LEAF_ID_MAX_LENGTH}),
      "public_key" jsonb NOT NULL,
      "stored_at" timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY ("wallet_account_id", "identity_public_key", "leaf_id")
    )`);
    for (const grant of SPARK_LEAF_KEY_GRANTS) {
      await queryRunner.query(`GRANT ${grant.privileges} ON "${SPARK_LEAF_KEY_TABLE}" TO "${grant.role}"`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "${SPARK_LEAF_KEY_TABLE}"`);
  }
}
