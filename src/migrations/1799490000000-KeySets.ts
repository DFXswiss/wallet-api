import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** The registrations of 2-of-3 key sets among the descriptors: their `account_key` starts with the script type. */
const KEY_SETS = `SELECT "id" FROM "btc_wallet_descriptor" WHERE "account_key" LIKE 'wsh:%'`;

/** What the role `wallet_api` writes of a key set: a proof, a move, a removal and a registration after one. */
const API_DESCRIPTOR_COLUMNS = [
  'wallet_account_id',
  'descriptor',
  'next_receive_index',
  'next_change_index',
  'scanned_at',
  'first_scanned_at',
  'last_error',
  'removed_at',
  'created_at',
]
  .map((column) => `"${column}"`)
  .join(', ');

/**
 * Key sets (README, section "DFX Ultra"): a 2-of-3 multisig descriptor is bound to its wallet account by proofs of its
 * keys, moves to another account with two of them, and can be removed.
 *
 * - `account_wallet_binding.descriptor_id`: a binding is of an `xpub` wallet (`wallet_id`) or of a key set
 *   (`descriptor_id`), and one row per key either way, so every read of who owns the address of a key (`key_id`) stays
 *   one lookup. Key sets stored before have none.
 * - `btc_wallet_descriptor.first_scanned_at`: when the first scan of the key set ended. Unlike `scanned_at` it stays when
 *   the gap grows later.
 * - `btc_wallet_descriptor.removed_at`: the account removed the key set. The row then belongs to no account; the job
 *   `bitcoin.<blockchain>.keys` of the sync service takes its addresses apart in batches and deletes it, so a request
 *   never deletes the coins of thousands of addresses. A registration of the same keys in between takes the row over.
 * - `btc_watched_address.multisig_keys`: the three compressed public keys (hex) of an address of a key set, in the order
 *   of `account_key`, so a payment derives none.
 * - `btc_watched_address.multisig_waiting`: null for every address but those of a key set; true while the address waits
 *   for its sync, for its keys, or for the id of the key set on its coins. The trigger `multisig_address_waiting` keeps
 *   it. A partial index on a column that changes this rarely keeps the update of a synced address as cheap as it is,
 *   and with it a payment finds an address that waits, and its first free change address, at the same cost whatever the
 *   number of addresses.
 * - `account_wallet_held_address`: the derived addresses of an `xpub` wallet whose index another wallet of the account
 *   holds. Such an address never fills the gap of the wallet, so without the row every request derives it again.
 *
 * `btc_watched_address.wallet_account_id` (the account that asked for the address first; the address goes with that
 * account) is null for the addresses of a key set, as the key set can move to another account.
 */
export class KeySets1799490000000 implements MigrationInterface {
  name = 'KeySets1799490000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`ALTER TABLE "account_wallet_binding"
      DROP CONSTRAINT "PK_account_wallet_binding",
      DROP CONSTRAINT "UQ_account_wallet_binding_key",
      ALTER COLUMN "wallet_id" DROP NOT NULL,
      ADD COLUMN "descriptor_id" uuid NULL,
      ADD CONSTRAINT "PK_account_wallet_binding" PRIMARY KEY ("blockchain", "key_id"),
      ADD CONSTRAINT "UQ_account_wallet_binding_wallet" UNIQUE ("wallet_id"),
      ADD CONSTRAINT "UQ_account_wallet_binding_descriptor" UNIQUE ("descriptor_id"),
      ADD CONSTRAINT "FK_account_wallet_binding_descriptor" FOREIGN KEY ("descriptor_id")
        REFERENCES "btc_wallet_descriptor" ("id") ON DELETE CASCADE,
      ADD CONSTRAINT "CHK_account_wallet_binding_one" CHECK (num_nonnulls("wallet_id", "descriptor_id") = 1)`);
    // The binding of a removed key set goes at once, its row later.
    await queryRunner.query(`GRANT DELETE ON "account_wallet_binding" TO "${API_ROLE}"`);
    // The proof takes the place of what a submit claimed for single addresses.
    await queryRunner.query(`GRANT DELETE ON "btc_address_owner" TO "${API_ROLE}"`);

    await queryRunner.query(`ALTER TABLE "btc_wallet_descriptor" ADD COLUMN "first_scanned_at" timestamptz NULL,
      ADD COLUMN "removed_at" timestamptz NULL`);
    await queryRunner.query(
      `UPDATE "btc_wallet_descriptor" SET "first_scanned_at" = "scanned_at" WHERE "scanned_at" IS NOT NULL`,
    );
    await queryRunner.query(`GRANT UPDATE (${API_DESCRIPTOR_COLUMNS}) ON "btc_wallet_descriptor" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT UPDATE ("first_scanned_at"), DELETE ON "btc_wallet_descriptor" TO "${SYNC_ROLE}"`);

    await queryRunner.query(`ALTER TABLE "btc_watched_address" ADD COLUMN "multisig_keys" text[] NULL
        CONSTRAINT "CHK_btc_watched_address_multisig_keys" CHECK (cardinality("multisig_keys") = 3),
      ADD COLUMN "multisig_waiting" boolean NULL`);
    await queryRunner.query(`UPDATE "btc_watched_address" SET "multisig_waiting" = true, "wallet_account_id" = NULL
      WHERE "descriptor_id" IN (${KEY_SETS})`);
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_watched_address_multisig_waiting" ON "btc_watched_address" ("descriptor_id", "address")
       WHERE "multisig_waiting"`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_watched_address_multisig_free" ON "btc_watched_address" ("descriptor_id", "derivation_index")
       WHERE "multisig_waiting" IS NOT NULL AND "chain" = 1 AND "rows_tx_count" = 0`,
    );
    // The outputs a transaction in the mempool spends, of a key: what a key set cannot send at the moment.
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_utxo_key_spent" ON "btc_utxo" ("blockchain", "key_id")
       WHERE "key_id" IS NOT NULL AND "spent_by_txid" IS NOT NULL`,
    );
    // An address that gets a descriptor: one lookup by its primary key. Every other change is judged from the row alone.
    await queryRunner.query(`CREATE FUNCTION "multisig_address_waiting"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'INSERT' OR NEW."descriptor_id" IS DISTINCT FROM OLD."descriptor_id" THEN
          IF NOT EXISTS (SELECT 1 FROM "btc_wallet_descriptor" d
                         WHERE d."id" = NEW."descriptor_id" AND d."account_key" LIKE 'wsh:%') THEN
            NEW."multisig_keys" := NULL;
            NEW."multisig_waiting" := NULL;
            RETURN NEW;
          END IF;
        END IF;
        -- The coins carry the id of the key set, or there are none: the rule of "wallet_address_follow".
        NEW."multisig_waiting" := NEW."multisig_keys" IS NULL OR NEW."key_id" IS NULL OR NEW."status" <> 'synced'
          OR NOT COALESCE(NEW."rows_synced_at" = NEW."synced_at", false)
          OR NOT (COALESCE(NEW."rows_tx_count" = 0, false) OR COALESCE(NEW."rows_key_id" = NEW."key_id", false));
        RETURN NEW;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "multisig_address_waiting"() FROM PUBLIC`);
    await queryRunner.query(`CREATE TRIGGER "multisig_address_added" BEFORE INSERT ON "btc_watched_address"
      FOR EACH ROW WHEN (NEW."descriptor_id" IS NOT NULL) EXECUTE FUNCTION "multisig_address_waiting"()`);
    await queryRunner.query(`CREATE TRIGGER "multisig_address_changed" BEFORE UPDATE ON "btc_watched_address"
      FOR EACH ROW WHEN (NEW."descriptor_id" IS DISTINCT FROM OLD."descriptor_id" OR OLD."multisig_waiting" IS NOT NULL)
      EXECUTE FUNCTION "multisig_address_waiting"()`);

    await queryRunner.query(`CREATE TABLE "account_wallet_held_address" (
      "wallet_id" uuid NOT NULL REFERENCES "account_wallet" ("id") ON DELETE CASCADE,
      "chain" smallint NOT NULL,
      "derivation_index" integer NOT NULL,
      "address" text NOT NULL,
      "public_key" text NOT NULL,
      CONSTRAINT "PK_account_wallet_held_address" PRIMARY KEY ("wallet_id", "chain", "derivation_index"),
      CONSTRAINT "CHK_account_wallet_held_address_public_key" CHECK ("public_key" ~ '^0[23][0-9a-f]{64}$')
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT ON "account_wallet_held_address" TO "${API_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "account_wallet_held_address"`);
    await queryRunner.query(`DROP TRIGGER "multisig_address_changed" ON "btc_watched_address"`);
    await queryRunner.query(`DROP TRIGGER "multisig_address_added" ON "btc_watched_address"`);
    await queryRunner.query(`DROP FUNCTION "multisig_address_waiting"()`);
    await queryRunner.query(`DROP INDEX "IDX_btc_utxo_key_spent"`);
    // The indexes, checks and grants of a column go with it.
    await queryRunner.query(
      `ALTER TABLE "btc_watched_address" DROP COLUMN "multisig_waiting", DROP COLUMN "multisig_keys"`,
    );
    // Without the column a removed key set would be registered again.
    await queryRunner.query(`DELETE FROM "btc_wallet_descriptor" WHERE "removed_at" IS NOT NULL`);
    await queryRunner.query(`REVOKE UPDATE ON "btc_wallet_descriptor" FROM "${API_ROLE}"`);
    await queryRunner.query(`REVOKE DELETE ON "btc_wallet_descriptor" FROM "${SYNC_ROLE}"`);
    await queryRunner.query(
      `ALTER TABLE "btc_wallet_descriptor" DROP COLUMN "removed_at", DROP COLUMN "first_scanned_at"`,
    );
    await queryRunner.query(`REVOKE DELETE ON "btc_address_owner" FROM "${API_ROLE}"`);
    await queryRunner.query(`REVOKE DELETE ON "account_wallet_binding" FROM "${API_ROLE}"`);
    await queryRunner.query(`DELETE FROM "account_wallet_binding" WHERE "descriptor_id" IS NOT NULL`);
    await queryRunner.query(`ALTER TABLE "account_wallet_binding"
      DROP CONSTRAINT "PK_account_wallet_binding",
      DROP CONSTRAINT "UQ_account_wallet_binding_wallet",
      DROP COLUMN "descriptor_id",
      ALTER COLUMN "wallet_id" SET NOT NULL,
      ADD CONSTRAINT "PK_account_wallet_binding" PRIMARY KEY ("wallet_id"),
      ADD CONSTRAINT "UQ_account_wallet_binding_key" UNIQUE ("blockchain", "key_id")`);
  }
}
