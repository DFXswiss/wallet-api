import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The session that began a revocation, so its revoke challenges count apart from those of other sessions, and the index
 * of the full-pool queries: live challenges of one purpose by bucket (network key, else client key) and expiry.
 */
export class PasskeyChallengeSessionKey1798356420000 implements MigrationInterface {
  name = 'PasskeyChallengeSessionKey1798356420000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "passkey_challenge" ADD COLUMN "session_key" text NULL`);
    await queryRunner.query(
      'CREATE INDEX "IDX_passkey_challenge_pool" ON "passkey_challenge" ' +
        '("purpose", (COALESCE("client_network_key", "client_key")), "expires_at")',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_passkey_challenge_pool"`);
    await queryRunner.query(`ALTER TABLE "passkey_challenge" DROP COLUMN IF EXISTS "session_key"`);
  }
}
