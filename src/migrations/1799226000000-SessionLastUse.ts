import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The last use of a wallet session (README.md, "Reload secret"; SEC-260): the sign-in and the app's activity signal
 * write it (the latter at most once per `WALLET_SESSION_TOUCH_SECONDS`), and a session that was not used for
 * `WALLET_SESSION_IDLE_SECONDS` loses its reload secret for good. A new row starts at its sign-in; the rows that exist
 * when this migration runs start at the migration, so no live session loses its secret at the deployment. All times are
 * the database's. The column keeps the table's grants (the endpoints only).
 */
export class SessionLastUse1799226000000 implements MigrationInterface {
  name = 'SessionLastUse1799226000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "wallet_session" ADD COLUMN "last_used_at" timestamptz NOT NULL DEFAULT now()`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "wallet_session" DROP COLUMN IF EXISTS "last_used_at"`);
  }
}
