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
 * - `encrypted_secret.purpose` also allows `wallet-seed`, at most one per account. The check keeps every other purpose
 *   it allows, so this migration runs before and after one that adds another purpose (`private-key` of
 *   `WalletManagement`, developed in parallel); its rollback removes only `wallet-seed`.
 * - `encrypted_secret_slot`: a `passphrase` slot belongs to no passkey and carries its key derivation (`kdf`, public
 *   parameters only); a `passkey-prf` slot carries none. At most one `passphrase` slot per secret.
 *
 * Only shapes and sizes are checked; nothing in this service can open a ciphertext or a wrapped key. The grants of
 * `wallet_api` on these tables stay as they are.
 */
export class PasswordWallet1798810000000 implements MigrationInterface {
  name = 'PasswordWallet1798810000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    const purposes = await allowedPurposes(queryRunner);
    // The check of `EncryptedSecret` allows `imported-seed`; without it under either name the schema is not the one
    // this migration builds on, and a new check would refuse every imported seed. Refused before any change.
    if (!purposes.includes('imported-seed')) {
      throw new Error('PasswordWallet: the purpose check of encrypted_secret is missing, the migration is refused');
    }
    await queryRunner.query(`ALTER TABLE "wallet_account" ADD COLUMN "seed_protection" text NOT NULL DEFAULT 'prf'
      CONSTRAINT "CHK_wallet_account_seed_protection" CHECK ("seed_protection" IN ('prf', 'password'))`);
    await replacePurposeCheck(queryRunner, [...purposes.filter((purpose) => purpose !== WALLET_SEED), WALLET_SEED]);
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
    // A stored wallet seed, or a secret behind a passphrase slot, may be the only copy of a wallet: never dropped by a
    // rollback.
    const [{ count }] = await queryRunner.query(
      `SELECT (SELECT count(*) FROM "encrypted_secret" WHERE "purpose" = 'wallet-seed')
            + (SELECT count(*) FROM "encrypted_secret_slot" WHERE "kind" = 'passphrase')
            + (SELECT count(*) FROM "wallet_account" WHERE "seed_protection" = 'password') AS "count"`,
    );
    if (Number(count) > 0) {
      throw new Error(
        'PasswordWallet: a password wallet or a passphrase slot exists; its secret would be lost, the rollback is refused',
      );
    }
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_encrypted_secret_slot_passphrase"`);
    await queryRunner.query(
      `ALTER TABLE "encrypted_secret_slot" DROP CONSTRAINT IF EXISTS "CHK_encrypted_secret_slot_kdf"`,
    );
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_encrypted_secret_wallet_seed"`);
    const purposes = await allowedPurposes(queryRunner);
    await replacePurposeCheck(
      queryRunner,
      purposes.filter((purpose) => purpose !== WALLET_SEED),
    );
    await queryRunner.query(`ALTER TABLE "wallet_account" DROP COLUMN IF EXISTS "seed_protection"`);
  }
}

const WALLET_SEED = 'wallet-seed';
/** The name of the purpose check before this migration (Postgres named the inline check of `EncryptedSecret`). */
const FIRST_CHECK_NAME = 'encrypted_secret_purpose_check';
/** The name of the purpose check once a migration widened it (this one, or `WalletManagement` of a parallel branch). */
const CHECK_NAME = 'CHK_encrypted_secret_purpose';

/**
 * The purposes the check of `encrypted_secret.purpose` allows now, in its order. Another migration developed in
 * parallel (`WalletManagement`, purpose `private-key`) widens the same check and may have run before or after this one,
 * so this migration adds and removes only its own purpose and keeps every other one.
 */
async function allowedPurposes(queryRunner: QueryRunner): Promise<string[]> {
  const rows: { definition: string }[] = await queryRunner.query(
    `SELECT pg_get_constraintdef("oid") AS "definition" FROM pg_constraint
      WHERE "conrelid" = '"encrypted_secret"'::regclass AND "contype" = 'c' AND "conname" IN ($1, $2)
      ORDER BY "conname"`,
    [CHECK_NAME, FIRST_CHECK_NAME],
  );
  return rows.flatMap(({ definition }) => [...definition.matchAll(/'([a-z-]+)'::text/g)].map(([, purpose]) => purpose));
}

/**
 * Replaces the purpose check, under either name, by one that allows exactly `purposes`. The first name comes back only
 * when the check is the one before this migration again (`imported-seed` alone), so a rollback restores that schema.
 */
async function replacePurposeCheck(queryRunner: QueryRunner, purposes: string[]): Promise<void> {
  const name = purposes.length === 1 && purposes[0] === 'imported-seed' ? FIRST_CHECK_NAME : CHECK_NAME;
  const list = purposes.map((purpose) => `'${purpose}'`).join(', ');
  await queryRunner.query(`ALTER TABLE "encrypted_secret" DROP CONSTRAINT IF EXISTS "${FIRST_CHECK_NAME}"`);
  await queryRunner.query(`ALTER TABLE "encrypted_secret" DROP CONSTRAINT IF EXISTS "${CHECK_NAME}"`);
  await queryRunner.query(`ALTER TABLE "encrypted_secret" ADD CONSTRAINT "${name}" CHECK ("purpose" IN (${list}))`);
}
