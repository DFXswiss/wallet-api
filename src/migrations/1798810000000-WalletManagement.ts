import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The wallets of a wallet account (README, section "Wallets"): next to the passkey wallet and the imported seeds, which
 * keep their own tables, an account may hold private-key wallets and watch-only wallets.
 *
 * - `encrypted_secret.purpose` also takes `private-key`: a private key (WIF) the device encrypted like an imported
 *   seed. Nothing here can open it.
 * - `account_wallet`: one row per private-key, extended-public-key (`xpub`), or address wallet, of one blockchain. A
 *   private-key wallet has the id of its encrypted secret and goes with it. An `xpub` wallet keeps its account
 *   descriptor and the identity of its account key (chain code and public key), at most once per account and
 *   blockchain; it registers no descriptor of `btc_wallet_descriptor`, so a watch-only key reserves nothing.
 * - `account_wallet_address`: the fixed addresses of a wallet: those of an address wallet, one per script type of the
 *   public key of a private-key wallet (with its single-key descriptor), and those this service derives for an `xpub`
 *   wallet (with `chain` and `derivation_index`). An address is in at most one wallet of an account. The sync service
 *   reads it so it never expires the watch of such an address or the account's request of it.
 */
export class WalletManagement1798810000000 implements MigrationInterface {
  name = 'WalletManagement1798810000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    // The check of the purposes has its first name, or the name the wallet seed of passkeys without PRF gives it
    // (`wallet-seed`, developed in parallel); either is replaced by one that allows every purpose, so this migration
    // runs before and after that one.
    await queryRunner.query(
      `ALTER TABLE "encrypted_secret" DROP CONSTRAINT IF EXISTS "encrypted_secret_purpose_check"`,
    );
    await queryRunner.query(`ALTER TABLE "encrypted_secret" DROP CONSTRAINT IF EXISTS "CHK_encrypted_secret_purpose"`);
    await queryRunner.query(`ALTER TABLE "encrypted_secret" ADD CONSTRAINT "CHK_encrypted_secret_purpose"
      CHECK ("purpose" IN ('imported-seed', 'wallet-seed', 'private-key'))`);
    await queryRunner.query(`CREATE TABLE "account_wallet" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "kind" text NOT NULL CHECK ("kind" IN ('private-key', 'xpub', 'address')),
      "blockchain" text NOT NULL,
      "encrypted_secret_id" uuid NULL REFERENCES "encrypted_secret" ("id") ON DELETE CASCADE,
      "descriptor" text NULL,
      "account_key" text NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_account_wallet" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_account_wallet_account" UNIQUE ("id", "wallet_account_id"),
      CONSTRAINT "UQ_account_wallet_secret" UNIQUE ("encrypted_secret_id"),
      CONSTRAINT "UQ_account_wallet_key" UNIQUE ("wallet_account_id", "blockchain", "account_key"),
      CONSTRAINT "CHK_account_wallet_secret" CHECK (
        ("kind" = 'private-key') = ("encrypted_secret_id" IS NOT NULL)
        AND ("encrypted_secret_id" IS NULL OR "encrypted_secret_id" = "id")),
      CONSTRAINT "CHK_account_wallet_xpub" CHECK (
        ("kind" = 'xpub') = ("descriptor" IS NOT NULL) AND ("descriptor" IS NULL) = ("account_key" IS NULL))
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_account_wallet_account" ON "account_wallet" ("wallet_account_id", "created_at")`,
    );
    await queryRunner.query(`CREATE TABLE "account_wallet_address" (
      "wallet_id" uuid NOT NULL,
      "wallet_account_id" uuid NOT NULL,
      "blockchain" text NOT NULL,
      "address" text NOT NULL,
      "script_type" text NOT NULL CHECK ("script_type" IN ('wpkh', 'tr', 'sh-wpkh', 'pkh', 'sh', 'wsh')),
      "descriptor" text NULL,
      "chain" smallint NULL CHECK ("chain" IN (0, 1)),
      "derivation_index" integer NULL CHECK ("derivation_index" >= 0),
      CONSTRAINT "PK_account_wallet_address" PRIMARY KEY ("wallet_id", "address"),
      CONSTRAINT "UQ_account_wallet_address_account" UNIQUE ("wallet_account_id", "blockchain", "address"),
      CONSTRAINT "UQ_account_wallet_address_derivation" UNIQUE ("wallet_id", "chain", "derivation_index"),
      CONSTRAINT "CHK_account_wallet_address_derivation" CHECK (("chain" IS NULL) = ("derivation_index" IS NULL)),
      CONSTRAINT "FK_account_wallet_address_wallet" FOREIGN KEY ("wallet_id", "wallet_account_id")
        REFERENCES "account_wallet" ("id", "wallet_account_id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_account_wallet_address_address" ON "account_wallet_address" ("blockchain", "address")`,
    );
    // Rows are written once and deleted, never updated.
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "account_wallet" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "account_wallet_address" TO "${API_ROLE}"`);
    // The expiry of the sync service keeps the watch of these addresses (`BitcoinStore.expireRequested`).
    await queryRunner.query(`GRANT SELECT ON "account_wallet_address" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // A stored private key may be the only copy of a wallet: never dropped by a rollback.
    const [{ count }] = await queryRunner.query(
      `SELECT count(*)::int AS "count" FROM "encrypted_secret" WHERE "purpose" = 'private-key'`,
    );
    if (count > 0) {
      throw new Error('WalletManagement: private-key wallets exist; their keys would be lost, the rollback is refused');
    }
    await queryRunner.query(`DROP TABLE IF EXISTS "account_wallet_address"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "account_wallet"`);
    await queryRunner.query(`ALTER TABLE "encrypted_secret" DROP CONSTRAINT IF EXISTS "CHK_encrypted_secret_purpose"`);
    await queryRunner.query(`ALTER TABLE "encrypted_secret" ADD CONSTRAINT "CHK_encrypted_secret_purpose"
      CHECK ("purpose" IN ('imported-seed', 'wallet-seed'))`);
  }
}
