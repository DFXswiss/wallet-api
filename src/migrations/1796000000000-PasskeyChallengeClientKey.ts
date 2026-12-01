import { MigrationInterface, QueryRunner } from 'typeorm';

export class PasskeyChallengeClientKey1796000000000 implements MigrationInterface {
  name = 'PasskeyChallengeClientKey1796000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "passkey_challenge" ADD COLUMN "client_key" text NULL`);
    await queryRunner.query(`ALTER TABLE "passkey_challenge" ADD COLUMN "client_network_key" text NULL`);
    await queryRunner.query(
      `CREATE INDEX "IDX_passkey_challenge_client_key" ON "passkey_challenge" ("client_key", "expires_at")`,
    );
    await queryRunner.query(
      'CREATE INDEX "IDX_passkey_challenge_client_network_key" ON "passkey_challenge" ' +
        '("client_network_key", "expires_at")',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_passkey_challenge_client_network_key"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_passkey_challenge_client_key"`);
    await queryRunner.query(`ALTER TABLE "passkey_challenge" DROP COLUMN IF EXISTS "client_network_key"`);
    await queryRunner.query(`ALTER TABLE "passkey_challenge" DROP COLUMN IF EXISTS "client_key"`);
  }
}
