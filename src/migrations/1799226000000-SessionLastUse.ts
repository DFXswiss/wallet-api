import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The last use of a wallet session (README.md, "Reload secret"; SEC-260): the sign-in and the app's activity signal
 * write it (the latter at most once per `WALLET_SESSION_TOUCH_SECONDS`), and a session that was not used for
 * `WALLET_SESSION_IDLE_SECONDS` loses its reload secret for good. A new row starts at its sign-in; the rows that exist
 * when this migration runs start at the migration, so no live session loses its secret at the deployment. All times are
 * the database's. The columns keep the table's grants (the endpoints only).
 *
 * `reload_ended_at` marks, for good, the first time a request found the session idle: from then on the session no
 * longer reads its reload secret nor the password seed (`GET /v1/wallet/seed`), whatever is used later; NULL while the
 * session's reload is live. Only a session whose client signals activity is marked: `signalled_at` is its first
 * activity signal (`POST /v1/wallet/session/activity`), NULL for a client that never sends one (an app without the
 * signal), whose sessions keep the password seed as before.
 */
export class SessionLastUse1799226000000 implements MigrationInterface {
  name = 'SessionLastUse1799226000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "wallet_session" ADD COLUMN "last_used_at" timestamptz NOT NULL DEFAULT now(),
         ADD COLUMN "signalled_at" timestamptz NULL, ADD COLUMN "reload_ended_at" timestamptz NULL`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "wallet_session" DROP COLUMN IF EXISTS "reload_ended_at", DROP COLUMN IF EXISTS "signalled_at",
         DROP COLUMN IF EXISTS "last_used_at"`,
    );
  }
}
