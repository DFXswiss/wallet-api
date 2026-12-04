import { MigrationInterface, QueryRunner } from 'typeorm';

/** The session that began a revocation, so its revoke challenges count apart from those of other sessions. */
export class PasskeyChallengeSessionKey1798356420000 implements MigrationInterface {
  name = 'PasskeyChallengeSessionKey1798356420000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "passkey_challenge" ADD COLUMN "session_key" text NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "passkey_challenge" DROP COLUMN IF EXISTS "session_key"`);
  }
}
