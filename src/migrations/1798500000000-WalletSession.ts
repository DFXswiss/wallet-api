import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * One row per wallet session token (its `jti`), so a session can be ended before it expires: `POST /v1/wallet/logout`
 * and a passkey revocation set `revoked_at`, and the session guard accepts a token only while its row is live. All
 * times are the database's. Only the endpoints use the table; the sync service gets no grant.
 */
export class WalletSession1798500000000 implements MigrationInterface {
  name = 'WalletSession1798500000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(`CREATE TABLE "wallet_session" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "issued_at" timestamptz NOT NULL DEFAULT now(),
      "expires_at" timestamptz NOT NULL,
      "revoked_at" timestamptz NULL
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_wallet_session_account" ON "wallet_session" ("wallet_account_id", "expires_at")`,
    );
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "wallet_session" TO "${API_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "wallet_session"`);
  }
}
