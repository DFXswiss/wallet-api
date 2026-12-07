import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * Storage of secrets the device encrypted (M-03 part B, owner approval of 2026-12-07; README, section "Imported seeds"):
 *
 * - `encrypted_secret`: one ciphertext per secret, made on the device under a random data key; `purpose` names what
 *   it holds (`imported-seed` now; the format is kept generic for the separate project for passkeys without PRF). The
 *   id is chosen by the device before it encrypts, because the device binds it into the associated data.
 * - `encrypted_secret_slot`: the data key, wrapped on the device once per key slot. `passkey-prf` slots belong to one
 *   passkey of the account and go with it (deleted by the revocation, and by the cascade when the credential row goes);
 *   `passphrase` is reserved for the project for passkeys without PRF and refused by the routes until it exists.
 * - `btc_wallet_descriptor.encrypted_secret_id`: the descriptors of an imported seed; deleting the import deletes them
 *   and, by the existing cascade, their watched addresses.
 * - `bitcoin_prepared_payment.encrypted_secret_id` and `btc_outgoing_transaction.encrypted_secret_id`: the wallet a
 *   payment spends from, decided once from its inputs when it is prepared and copied when it is queued (null: the
 *   passkey wallet). No foreign key: an import can be deleted only once its payments are final (the delete is refused
 *   while one is live, since its status follows the import's watched addresses), and they stay that import's, never
 *   the passkey wallet's.
 *
 * Only byte lengths are checked here; nothing in this service can open a ciphertext or a wrapped key.
 */
export class EncryptedSecret1798730000000 implements MigrationInterface {
  name = 'EncryptedSecret1798730000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // The sync service needs none of it: it reads the descriptors as before and never the secrets.
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(`CREATE TABLE "encrypted_secret" (
      "id" uuid NOT NULL,
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "purpose" text NOT NULL CHECK ("purpose" IN ('imported-seed')),
      "format_version" smallint NOT NULL CHECK ("format_version" = 1),
      "alg" text NOT NULL CHECK ("alg" = 'A256GCM'),
      "nonce" bytea NOT NULL CHECK (octet_length("nonce") = 12),
      "ciphertext" bytea NOT NULL CHECK (octet_length("ciphertext") BETWEEN 32 AND 4096),
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_encrypted_secret" PRIMARY KEY ("id")
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_encrypted_secret_account" ON "encrypted_secret" ("wallet_account_id", "purpose", "created_at")`,
    );
    await queryRunner.query(`CREATE TABLE "encrypted_secret_slot" (
      "id" uuid NOT NULL,
      "encrypted_secret_id" uuid NOT NULL REFERENCES "encrypted_secret" ("id") ON DELETE CASCADE,
      "kind" text NOT NULL CHECK ("kind" IN ('passkey-prf', 'passphrase')),
      "credential_id" uuid NULL REFERENCES "passkey_credential" ("id") ON DELETE CASCADE,
      "kdf" jsonb NULL,
      "nonce" bytea NOT NULL CHECK (octet_length("nonce") = 12),
      "wrapped_key" bytea NOT NULL CHECK (octet_length("wrapped_key") = 48),
      "created_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_encrypted_secret_slot" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_encrypted_secret_slot_credential" UNIQUE ("encrypted_secret_id", "credential_id"),
      CONSTRAINT "CHK_encrypted_secret_slot_passkey" CHECK ("kind" <> 'passkey-prf' OR "credential_id" IS NOT NULL)
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_encrypted_secret_slot_credential" ON "encrypted_secret_slot" ("credential_id")`,
    );
    await queryRunner.query(`ALTER TABLE "btc_wallet_descriptor" ADD COLUMN "encrypted_secret_id" uuid NULL
      REFERENCES "encrypted_secret" ("id") ON DELETE CASCADE`);
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_wallet_descriptor_import" ON "btc_wallet_descriptor" ("wallet_account_id", "encrypted_secret_id")`,
    );
    await queryRunner.query(`ALTER TABLE "bitcoin_prepared_payment" ADD COLUMN "encrypted_secret_id" uuid NULL`);
    await queryRunner.query(`ALTER TABLE "btc_outgoing_transaction" ADD COLUMN "encrypted_secret_id" uuid NULL`);
    // Only `updated_at` is ever updated (it also allows the row locks of the store); slots are never updated.
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "encrypted_secret" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT UPDATE ("updated_at") ON "encrypted_secret" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "encrypted_secret_slot" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT INSERT ("encrypted_secret_id") ON "btc_wallet_descriptor" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT INSERT ("encrypted_secret_id") ON "btc_outgoing_transaction" TO "${API_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The descriptors of imports go first (their watched addresses by cascade): without the column they would turn
    // into descriptors of the passkey wallet.
    await queryRunner.query(`DELETE FROM "btc_wallet_descriptor" WHERE "encrypted_secret_id" IS NOT NULL`);
    // Dropping the column drops its index, its foreign key, and its column grant.
    await queryRunner.query(`ALTER TABLE "btc_wallet_descriptor" DROP COLUMN IF EXISTS "encrypted_secret_id"`);
    await queryRunner.query(`ALTER TABLE "btc_outgoing_transaction" DROP COLUMN IF EXISTS "encrypted_secret_id"`);
    await queryRunner.query(`ALTER TABLE "bitcoin_prepared_payment" DROP COLUMN IF EXISTS "encrypted_secret_id"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "encrypted_secret_slot"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "encrypted_secret"`);
  }
}
