import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The wallet seed of a passkey without PRF under a personal password (README, section "Password wallet"; feature
 * `passwordWallet`):
 *
 * - `wallet_account.seed_protection`: how the device unlocks the account's own seed. `prf` (every account before this
 *   migration, and the default): the device derives it from the PRF output of the passkey, and nothing is stored.
 *   `password`: the device stores it here as ciphertext (`encrypted_secret` of purpose `wallet-seed`) and opens it with
 *   a key it derives from the user's password. Chosen once at registration, never changed.
 * - `encrypted_secret.purpose` also allows `wallet-seed`, at most one per account.
 * - `encrypted_secret_slot`: a `passphrase` slot belongs to no passkey and carries its key derivation (`kdf`, public
 *   parameters only); a `passkey-prf` slot carries none. At most one `passphrase` slot per secret.
 *
 * Only shapes and sizes are checked; nothing in this service can open a ciphertext or a wrapped key. The grants of
 * `wallet_api` on these tables stay as they are.
 */
export class PasswordWallet1798750000000 implements MigrationInterface {
  name = 'PasswordWallet1798750000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(`ALTER TABLE "wallet_account" ADD COLUMN "seed_protection" text NOT NULL DEFAULT 'prf'
      CONSTRAINT "CHK_wallet_account_seed_protection" CHECK ("seed_protection" IN ('prf', 'password'))`);
    await queryRunner.query(`ALTER TABLE "encrypted_secret" DROP CONSTRAINT "encrypted_secret_purpose_check"`);
    await queryRunner.query(`ALTER TABLE "encrypted_secret" ADD CONSTRAINT "CHK_encrypted_secret_purpose"
      CHECK ("purpose" IN ('imported-seed', 'wallet-seed'))`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_encrypted_secret_wallet_seed" ON "encrypted_secret" ("wallet_account_id")
       WHERE "purpose" = 'wallet-seed'`,
    );
    await queryRunner.query(`ALTER TABLE "encrypted_secret_slot" ADD CONSTRAINT "CHK_encrypted_secret_slot_kdf" CHECK (
      ("kind" = 'passkey-prf' AND "kdf" IS NULL)
      OR ("kind" = 'passphrase' AND "credential_id" IS NULL AND "kdf" IS NOT NULL AND jsonb_typeof("kdf") = 'object'))`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_encrypted_secret_slot_passphrase" ON "encrypted_secret_slot" ("encrypted_secret_id")
       WHERE "kind" = 'passphrase'`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // A stored wallet seed may be the only copy of a wallet: never dropped by a rollback.
    const [{ count }] = await queryRunner.query(
      `SELECT (SELECT count(*) FROM "encrypted_secret" WHERE "purpose" = 'wallet-seed')
            + (SELECT count(*) FROM "encrypted_secret_slot" WHERE "kind" = 'passphrase')
            + (SELECT count(*) FROM "wallet_account" WHERE "seed_protection" = 'password') AS "count"`,
    );
    if (Number(count) > 0) {
      throw new Error('PasswordWallet: password wallets exist; their seeds would be lost, the rollback is refused');
    }
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_encrypted_secret_slot_passphrase"`);
    await queryRunner.query(
      `ALTER TABLE "encrypted_secret_slot" DROP CONSTRAINT IF EXISTS "CHK_encrypted_secret_slot_kdf"`,
    );
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_encrypted_secret_wallet_seed"`);
    await queryRunner.query(`ALTER TABLE "encrypted_secret" DROP CONSTRAINT IF EXISTS "CHK_encrypted_secret_purpose"`);
    await queryRunner.query(`ALTER TABLE "encrypted_secret" ADD CONSTRAINT "encrypted_secret_purpose_check"
      CHECK ("purpose" IN ('imported-seed'))`);
    await queryRunner.query(`ALTER TABLE "wallet_account" DROP COLUMN IF EXISTS "seed_protection"`);
  }
}
