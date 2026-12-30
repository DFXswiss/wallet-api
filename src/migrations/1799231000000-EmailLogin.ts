import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The e-mail login (feature `emailPasswordLogin`, README.md "E-mail login"): one row per wallet account that signs in
 * with an e-mail address and a login proof instead of a passkey.
 *
 * - `wallet_account_id`: the account (seed protection `password`), one row at most; the row goes with the account.
 * - `email_key`: HMAC-SHA-256 of the normalised address under `WALLET_EMAIL_LOOKUP_SECRET`, 32 bytes, unique. No
 *   address is stored in clear.
 * - `auth_kdf`: the public Argon2id parameters (with the salt) the device derives the login proof with.
 * - `verifier`: HMAC-SHA-256 of the login proof under `WALLET_EMAIL_VERIFIER_SECRET`, 32 bytes. No password and no key
 *   derived from one is stored.
 * - `confirm_public_key`: the Ed25519 public key (32 bytes) the device derives from the password, apart from the login
 *   proof, to sign the confirmation of a payment (README.md, "E-mail login", "Transaction confirmation"), and
 *   `confirm_key_version`, the version of its derivation (1: `dfx-wallet-email-confirm-v1`). A public key only; replaced
 *   together with `verifier` by a password change. Null for an account registered before the key existed (a
 *   development row): its next sign-in with `confirmPublicKey` stores it, only while it is null; a registration always
 *   sets it.
 *
 * Only the endpoints use the table; the sync service gets no grant.
 */
export class EmailLogin1799231000000 implements MigrationInterface {
  name = 'EmailLogin1799231000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(`CREATE TABLE "email_login" (
      "wallet_account_id" uuid PRIMARY KEY REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "email_key" bytea NOT NULL CONSTRAINT "CHK_email_login_email_key" CHECK (octet_length("email_key") = 32),
      "auth_kdf" jsonb NOT NULL CONSTRAINT "CHK_email_login_auth_kdf" CHECK (jsonb_typeof("auth_kdf") = 'object'),
      "verifier" bytea NOT NULL CONSTRAINT "CHK_email_login_verifier" CHECK (octet_length("verifier") = 32),
      "confirm_public_key" bytea NULL
        CONSTRAINT "CHK_email_login_confirm_public_key" CHECK (octet_length("confirm_public_key") = 32),
      "confirm_key_version" smallint NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "UQ_email_login_email_key" UNIQUE ("email_key")
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "email_login" TO "${API_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The row is the only way into its account (it has no passkey): never dropped by a rollback while one exists.
    const [{ count }] = await queryRunner.query(`SELECT count(*)::int AS "count" FROM "email_login"`);
    if (count > 0) {
      throw new Error('EmailLogin: an e-mail account exists; it could no longer sign in, the rollback is refused');
    }
    await queryRunner.query(`DROP TABLE "email_login"`);
  }
}
