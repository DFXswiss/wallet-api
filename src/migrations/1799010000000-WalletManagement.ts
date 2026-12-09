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
 * - `wallet_api` may update `descriptor_id`, `chain`, and `derivation_index` of a watch row, so the delete of an
 *   imported seed keeps the watch of a fixed wallet address that its descriptor derived, instead of cascading it away.
 *   The column grant allows any value; only the code of wallet-api limits it to null (`EncryptedSecretStore.remove`).
 */
/** The first name of the check of `encrypted_secret.purpose` (migration `1798730000000-EncryptedSecret`). */
const FIRST_PURPOSE_CHECK = 'encrypted_secret_purpose_check';
/** The name of the check once a migration added a purpose. */
const PURPOSE_CHECK = 'CHK_encrypted_secret_purpose';
const PRIVATE_KEY = 'private-key';

/**
 * The purposes the check of `encrypted_secret.purpose` allows now, whichever of its two names it has: the purposes of
 * the migrations that ran, among them `wallet-seed` of `1798810000000-PasswordWallet`. Postgres keeps the check as
 * `purpose = 'imported-seed'::text` or `purpose = ANY (ARRAY['imported-seed'::text, ...])`; the quoted texts are the
 * purposes.
 */
async function purposeCheck(queryRunner: QueryRunner): Promise<{ name: string; purposes: string[] }> {
  const rows: { name: string; definition: string }[] = await queryRunner.query(
    `SELECT "conname" AS "name", pg_get_constraintdef("oid") AS "definition" FROM "pg_constraint"
     WHERE "conrelid" = '"encrypted_secret"'::regclass AND "contype" = 'c' AND "conname" IN ($1, $2)`,
    [FIRST_PURPOSE_CHECK, PURPOSE_CHECK],
  );
  if (rows.length !== 1) {
    throw new Error(`WalletManagement: expected one check of encrypted_secret.purpose, found ${rows.length}`);
  }
  const purposes = [...rows[0].definition.matchAll(/'([^']*)'/g)].map((match) => match[1]);
  return { name: rows[0].name, purposes };
}

/**
 * Replaces the check of the purposes by one that allows `purposes`: under its first name while only `imported-seed`
 * is left (as before any purpose was added), else under `CHK_encrypted_secret_purpose`.
 */
async function replacePurposeCheck(queryRunner: QueryRunner, name: string, purposes: string[]): Promise<void> {
  const next = purposes.length === 1 && purposes[0] === 'imported-seed' ? FIRST_PURPOSE_CHECK : PURPOSE_CHECK;
  const list = purposes.map((purpose) => `'${purpose.replace(/'/g, "''")}'`).join(', ');
  await queryRunner.query(`ALTER TABLE "encrypted_secret" DROP CONSTRAINT "${name}"`);
  await queryRunner.query(`ALTER TABLE "encrypted_secret" ADD CONSTRAINT "${next}" CHECK ("purpose" IN (${list}))`);
}

export class WalletManagement1799010000000 implements MigrationInterface {
  name = 'WalletManagement1799010000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    // Only `private-key` is added to the purposes the check allows now, whichever name it has; the others (`wallet-seed`
    // of `1798810000000-PasswordWallet`) stay, and a rollback of either migration removes only its own purpose.
    const check = await purposeCheck(queryRunner);
    if (!check.purposes.includes(PRIVATE_KEY)) {
      await replacePurposeCheck(queryRunner, check.name, [...check.purposes, PRIVATE_KEY]);
    }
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
    // An imported seed that is deleted first detaches the watch of a fixed wallet address from its descriptors, so the
    // address stays watched with its history (`EncryptedSecretStore.remove`); nothing else of a watch row.
    await queryRunner.query(
      `GRANT UPDATE ("descriptor_id", "chain", "derivation_index") ON "btc_watched_address" TO "${API_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // A stored private key may be the only copy of a wallet: never dropped by a rollback.
    const [{ count }] = await queryRunner.query(
      `SELECT count(*)::int AS "count" FROM "encrypted_secret" WHERE "purpose" = 'private-key'`,
    );
    if (count > 0) {
      throw new Error('WalletManagement: private-key wallets exist; their keys would be lost, the rollback is refused');
    }
    await queryRunner.query(
      `REVOKE UPDATE ("descriptor_id", "chain", "derivation_index") ON "btc_watched_address" FROM "${API_ROLE}"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "account_wallet_address"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "account_wallet"`);
    // Only `private-key` leaves the check; the purposes of other migrations stay as they are.
    const check = await purposeCheck(queryRunner);
    if (check.purposes.includes(PRIVATE_KEY)) {
      await replacePurposeCheck(
        queryRunner,
        check.name,
        check.purposes.filter((purpose) => purpose !== PRIVATE_KEY),
      );
    }
  }
}
