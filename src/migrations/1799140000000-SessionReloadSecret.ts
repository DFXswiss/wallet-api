import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The reload secret of a wallet session (feature `sessionReloadSecret`, README.md "Reload secret"): 32 random bytes
 * that `POST /v1/wallet/session/reload-secret` creates on its first call and hands out only while the session is live.
 * The device encrypts what it keeps for a page reload with it as well, so a copy of the browser profile cannot open
 * that once the session has ended. Sign-out and a passkey revocation erase it together with `revoked_at`; the next
 * route call of the account erases the secrets of its expired sessions, and a sign-in deletes their rows. The column
 * keeps the table's grants (the endpoints only).
 */
export class SessionReloadSecret1799140000000 implements MigrationInterface {
  name = 'SessionReloadSecret1799140000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "wallet_session" ADD COLUMN "reload_secret" bytea NULL`);
    await queryRunner.query(`ALTER TABLE "wallet_session" ADD CONSTRAINT "CHK_wallet_session_reload_secret"
      CHECK ("reload_secret" IS NULL OR octet_length("reload_secret") = 32)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "wallet_session" DROP CONSTRAINT IF EXISTS "CHK_wallet_session_reload_secret"`,
    );
    await queryRunner.query(`ALTER TABLE "wallet_session" DROP COLUMN IF EXISTS "reload_secret"`);
  }
}
