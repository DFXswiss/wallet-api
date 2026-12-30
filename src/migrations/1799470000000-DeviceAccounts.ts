import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * Device accounts (README, sections "Wallets" and "Hardware wallets"): an `xpub` wallet whose key signed a challenge is
 * bound to its wallet account and can spend.
 *
 * - `account_wallet_binding`: one row per bound `xpub` wallet. A key is bound to one wallet account at a time
 *   (`blockchain`, `key_id`); a move rewrites the row. The row goes with its wallet.
 * - `key_proof_challenge`: the open challenges of the proofs, each bound to the wallet account, the blockchain and the
 *   registration (`descriptor`, the stored text). A row goes when a registration binds with it or once it expired.
 * - `account_wallet.scanned_at`: when the first scan of an `xpub` wallet ended; null until the wallet list sees it.
 * - `btc_watched_address.key_id`: the account key that derives the address (`accountKeyId`), set by wallet-api when it
 *   derives the address for an `xpub` wallet of any account. It is a fact about the address, so a move of the key
 *   changes no address: who owns the address of a bound key is one row of `account_wallet_binding`.
 * - `btc_utxo.key_id` and `btc_address_transaction.key_id`: the same key, so the coins of a key in the order a payment
 *   takes them, and its newest transactions, are read from one index, at the same cost whatever the number of its
 *   addresses.
 * - `btc_watched_address.rows_synced_at`, `rows_key_id`, `rows_tx_count`: which sync wrote the coins and transactions of
 *   the address with their key (equal to `synced_at` when it was the last one), the key they carry, and the number of the
 *   transactions. So whether every coin carries the key is a comparison within one row, whatever their number.
 * - `account_wallet_address.sync_state`, `used`, `confirmed_balance`, `unconfirmed_balance`, `tx_count`: what the
 *   wallet's account sees of an address of an `xpub` wallet: `synced` since the account first asked for it, `refused` for
 *   its long history, else `pending`; `used` with a transaction. With the partial indexes a payment finds whether the
 *   wallet waits for an address, and its first free change address, without reading every address; the account view and
 *   the wallet list read this one table instead of three lookups per address.
 * - `account_wallet_address.public_key`: the compressed public key (hex) of an address of an `xpub` wallet, stored when
 *   the address is derived, so a payment of up to 200 inputs derives no key. The job `bitcoin.<blockchain>.keys` of the
 *   sync service adds it to rows without one; the partial index holds only those.
 *
 * The trigger `wallet_address_synced` writes these columns. A sync of an address always ends with the update of its
 * `btc_watched_address` row, in the transaction that wrote its coins and transactions (`BitcoinStore.saveAddressSync`, as
 * for the live events of `1799210000000`), and wallet-api locks that row before it stores the address for a wallet:
 * whichever comes second sees the other. A request waits for that row, so the trigger reads and writes a few rows per
 * wallet that holds the address and never one per coin: the sync marks the coins before it locks the row. Where the coins
 * do not all carry the key, because a sync service of an earlier image wrote them or the key came during the sync, the
 * trigger takes the public key of the address away, so no payment misses a coin: it waits until the job `.keys` marked
 * them. The trigger runs with the rights of `wallet_sync`.
 *
 * Cascades run with the rights of the table owner, so `wallet_api` gets no DELETE on the bindings.
 */
export class DeviceAccounts1799470000000 implements MigrationInterface {
  name = 'DeviceAccounts1799470000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "account_wallet_binding" (
      "wallet_id" uuid NOT NULL,
      "wallet_account_id" uuid NOT NULL,
      "blockchain" text NOT NULL,
      "key_id" uuid NOT NULL,
      "bound_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_account_wallet_binding" PRIMARY KEY ("wallet_id"),
      CONSTRAINT "UQ_account_wallet_binding_key" UNIQUE ("blockchain", "key_id"),
      CONSTRAINT "FK_account_wallet_binding_wallet" FOREIGN KEY ("wallet_id", "wallet_account_id")
        REFERENCES "account_wallet" ("id", "wallet_account_id") ON DELETE CASCADE
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "account_wallet_binding" TO "${API_ROLE}"`);

    await queryRunner.query(`CREATE TABLE "key_proof_challenge" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "blockchain" text NOT NULL,
      "descriptor" text NOT NULL,
      "nonce" text NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "expires_at" timestamptz NOT NULL,
      CONSTRAINT "PK_key_proof_challenge" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_key_proof_challenge_nonce" CHECK ("nonce" ~ '^[0-9a-f]{32}$')
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_key_proof_challenge_account" ON "key_proof_challenge" ("wallet_account_id", "expires_at")`,
    );
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "key_proof_challenge" TO "${API_ROLE}"`);

    await queryRunner.query(`ALTER TABLE "account_wallet" ADD COLUMN "scanned_at" timestamptz NULL`);
    await queryRunner.query(`GRANT UPDATE ("scanned_at") ON "account_wallet" TO "${API_ROLE}"`);

    await queryRunner.query(`ALTER TABLE "btc_watched_address" ADD COLUMN "key_id" uuid NULL,
      ADD COLUMN "rows_synced_at" timestamptz NULL, ADD COLUMN "rows_key_id" uuid NULL,
      ADD COLUMN "rows_tx_count" int NULL`);
    await queryRunner.query(`GRANT UPDATE ("key_id") ON "btc_watched_address" TO "${API_ROLE}"`);

    // The order of `compareUtxos`: confirmed first, then the largest value.
    await queryRunner.query(`ALTER TABLE "btc_utxo" ADD COLUMN "key_id" uuid NULL`);
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_utxo_key" ON "btc_utxo"
         ("blockchain", "key_id", (CASE WHEN "block_height" IS NULL THEN 1 ELSE 0 END), "value" DESC, "txid", "vout")
       WHERE "key_id" IS NOT NULL AND "spent_by_txid" IS NULL`,
    );

    // The order of the account view: unconfirmed first, then the highest block, then by txid.
    await queryRunner.query(`ALTER TABLE "btc_address_transaction" ADD COLUMN "key_id" uuid NULL`);
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_address_transaction_key" ON "btc_address_transaction"
         ("blockchain", "key_id", (CASE WHEN "block_height" IS NULL THEN 0 ELSE 1 END), "block_height" DESC, "txid")
       WHERE "key_id" IS NOT NULL`,
    );

    await queryRunner.query(`ALTER TABLE "account_wallet_address"
      ADD COLUMN "public_key" text NULL
        CONSTRAINT "CHK_account_wallet_address_public_key" CHECK ("public_key" ~ '^0[23][0-9a-f]{64}$'),
      ADD COLUMN "sync_state" text NOT NULL DEFAULT 'pending'
        CONSTRAINT "CHK_account_wallet_address_sync_state" CHECK ("sync_state" IN ('pending', 'synced', 'refused')),
      ADD COLUMN "used" boolean NOT NULL DEFAULT false,
      ADD COLUMN "confirmed_balance" bigint NOT NULL DEFAULT 0,
      ADD COLUMN "unconfirmed_balance" bigint NOT NULL DEFAULT 0,
      ADD COLUMN "tx_count" int NOT NULL DEFAULT 0`);
    await queryRunner.query(
      `CREATE INDEX "IDX_account_wallet_address_key_missing" ON "account_wallet_address"
         ("blockchain", "wallet_id", "address")
       WHERE "chain" IS NOT NULL AND "public_key" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_account_wallet_address_waiting" ON "account_wallet_address" ("wallet_id")
       WHERE "chain" IS NOT NULL AND ("sync_state" = 'pending' OR ("sync_state" = 'synced' AND "public_key" IS NULL))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_account_wallet_address_free" ON "account_wallet_address" ("wallet_id", "chain", "derivation_index")
       WHERE "chain" IS NOT NULL AND NOT "used" AND "sync_state" <> 'refused'`,
    );
    await queryRunner.query(
      `GRANT UPDATE ("public_key", "sync_state", "used", "confirmed_balance", "unconfirmed_balance", "tx_count")
         ON "account_wallet_address" TO "${SYNC_ROLE}"`,
    );

    await queryRunner.query(`CREATE FUNCTION "wallet_address_synced"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "written" boolean := COALESCE(NEW."rows_synced_at" = NEW."synced_at", false);
        "marked" boolean := NEW."synced_at" IS NULL OR ("written" AND (
          COALESCE(NEW."rows_tx_count" = 0, false) OR COALESCE(NEW."rows_key_id" = NEW."key_id", false)));
      BEGIN
        UPDATE "account_wallet_address" f SET "sync_state" = s."state", "used" = s."used",
          "confirmed_balance" = s."confirmed", "unconfirmed_balance" = s."unconfirmed", "tx_count" = s."transactions",
          "public_key" = CASE WHEN "marked" THEN f."public_key" END
        FROM (
          SELECT v."wallet_id",
            CASE WHEN v."refused" THEN 'refused' WHEN v."visible" AND NEW."status" = 'synced' THEN 'synced'
              ELSE 'pending' END AS "state",
            CASE WHEN v."visible" THEN NEW."confirmed_balance" ELSE 0 END AS "confirmed",
            CASE WHEN v."visible" THEN NEW."unconfirmed_balance" ELSE 0 END AS "unconfirmed",
            -- Read with the public key alone, so only where the sync that wrote the rows counted them.
            CASE WHEN v."visible" AND NOT v."refused" AND "written" THEN NEW."rows_tx_count" ELSE 0 END AS "transactions",
            v."visible" AND NOT v."refused" AND EXISTS (
              SELECT 1 FROM "btc_address_transaction" t
              WHERE t."blockchain" = NEW."blockchain" AND t."address" = NEW."address") AS "used"
          FROM (
            SELECT h."wallet_id",
              NEW."status" = 'error' AND NEW."last_error" IS NOT DISTINCT FROM 'history too long' AS "refused",
              COALESCE(NEW."synced_at" >= (
                SELECT r."first_requested_at" FROM "btc_address_request" r
                WHERE r."blockchain" = h."blockchain" AND r."wallet_account_id" = h."wallet_account_id"
                  AND r."address" = h."address"), false) AS "visible"
            FROM "account_wallet_address" h
            WHERE h."blockchain" = NEW."blockchain" AND h."address" = NEW."address" AND h."chain" IS NOT NULL) v) s
        WHERE f."wallet_id" = s."wallet_id" AND f."address" = NEW."address"
          AND ((f."sync_state", f."used", f."confirmed_balance", f."unconfirmed_balance", f."tx_count")
              IS DISTINCT FROM (s."state", s."used", s."confirmed", s."unconfirmed", s."transactions")
            OR (NOT "marked" AND f."public_key" IS NOT NULL));
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "wallet_address_synced"() FROM PUBLIC`);
    await queryRunner.query(
      `CREATE TRIGGER "wallet_address_synced" AFTER UPDATE OF "status", "last_error", "synced_at" ON "btc_watched_address"
       FOR EACH ROW WHEN (NEW."key_id" IS NOT NULL) EXECUTE FUNCTION "wallet_address_synced"()`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER "wallet_address_synced" ON "btc_watched_address"`);
    await queryRunner.query(`DROP FUNCTION "wallet_address_synced"()`);
    // The indexes, checks and grants of a column go with it.
    await queryRunner.query(
      `ALTER TABLE "account_wallet_address" DROP COLUMN "public_key", DROP COLUMN "sync_state", DROP COLUMN "used",
         DROP COLUMN "confirmed_balance", DROP COLUMN "unconfirmed_balance", DROP COLUMN "tx_count"`,
    );
    await queryRunner.query(`ALTER TABLE "btc_address_transaction" DROP COLUMN "key_id"`);
    await queryRunner.query(`ALTER TABLE "btc_utxo" DROP COLUMN "key_id"`);
    await queryRunner.query(
      `ALTER TABLE "btc_watched_address" DROP COLUMN "key_id", DROP COLUMN "rows_synced_at", DROP COLUMN "rows_key_id",
         DROP COLUMN "rows_tx_count"`,
    );
    await queryRunner.query(`ALTER TABLE "account_wallet" DROP COLUMN "scanned_at"`);
    await queryRunner.query(`DROP TABLE "key_proof_challenge"`);
    await queryRunner.query(`DROP TABLE "account_wallet_binding"`);
  }
}
