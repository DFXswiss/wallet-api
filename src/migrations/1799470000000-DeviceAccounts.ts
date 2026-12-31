import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** Wallets of one address one transaction writes while it holds the row of the address. */
export const WALLETS_AT_ONCE = 20;

const FUNCTIONS = [
  '"wallet_address_follow"("btc_watched_address", uuid[])',
  '"wallet_address_next"(text, text, uuid)',
  '"wallet_address_synced"()',
];

const KEY_TRIGGER_FUNCTIONS = ['"account_key_address_wallet"()', '"account_key_address_watched"()'];

/**
 * Device accounts (README, sections "Wallets" and "Hardware wallets"): an `xpub` wallet whose key signed a challenge is
 * bound to its wallet account and can spend.
 *
 * - `account_wallet_binding`: one row per bound `xpub` wallet. A key is bound to one wallet account at a time
 *   (`blockchain`, `key_id`); a move rewrites the row. The row goes with its wallet.
 * - `key_proof_challenge`: the open challenges of the proofs, each bound to the wallet account, the blockchain and the
 *   registration (`descriptor`, the stored text). A row goes when a registration binds with it or once it expired.
 * - `account_wallet.scanned_at`: when the first scan of an `xpub` wallet ended; null until the wallet list sees it.
 * - `account_key_address`: which account key derives an address (`accountKeyId`), for every address an `xpub` wallet or a
 *   registered `wpkh` descriptor of any account ever derived. It is a fact about the address, so nothing changes or
 *   deletes it, and a move of the key changes no address: who owns the address of a bound key is its row here and one row
 *   of `account_wallet_binding`. It refers to no other table on purpose: a watch row expires or goes with the descriptor
 *   of a deleted seed, and a wallet is removed, and the ownership must survive all of them. The code stores the row before it
 *   locks an address (`storeKeyAddresses`); two triggers store it in the statement that writes the address, whoever
 *   writes it, also an instance of an earlier image. Rows from before the migration are filled in here.
 * - `btc_watched_address.key_id`: the same key, set by wallet-api when it derives the address for an `xpub` wallet, with
 *   which a sync marks the coins of the address. Nobody reads the ownership from it.
 * - Two indexes find the payments other accounts prepared from the addresses of a key, which a proof ends: the addresses
 *   of a key, and the addresses the inputs of a payment that was not submitted name.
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
 * whichever comes second sees the other. A request waits for that row, so what the trigger does is bounded. It writes no
 * coin: the sync marks the coins before it locks the row. And it writes at most {@link WALLETS_AT_ONCE} wallets, and
 * always the one bound with the key; when more wallets hold the address, it leaves a mark on the row
 * (`btc_watched_address.wallets_left`), and the job `.keys` writes the others, as many per transaction
 * (`wallet_address_next`). Where the coins do not all carry the key, because a sync service of an earlier image wrote
 * them or the key came during the sync, the trigger takes the public key of the address away, so no payment misses a
 * coin: it waits until the job `.keys` marked them. The trigger runs with the rights of `wallet_sync`.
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
    await queryRunner.query(
      `GRANT SELECT ("wallet_id", "blockchain", "key_id") ON "account_wallet_binding" TO "${SYNC_ROLE}"`,
    );

    await this.keyAddresses(queryRunner);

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
      ADD COLUMN "rows_tx_count" int NULL, ADD COLUMN "wallets_left" uuid NULL`);
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_watched_address_wallets_left" ON "btc_watched_address" ("blockchain", "address")
       WHERE "wallets_left" IS NOT NULL`,
    );
    await queryRunner.query(`GRANT UPDATE ("key_id") ON "btc_watched_address" TO "${API_ROLE}"`);
    // Which payments others prepared from the addresses of a key (`releaseKey`). The addresses are an array of
    // text and no JSON: PostgreSQL checks each payment a JSON index finds again against every address it looked for.
    // Without the pending list of a GIN index, which every look at the index would read as a whole. Every role may run
    // the function, because whoever writes a payment writes the index. It is not parallel safe on purpose: a look is
    // shorter than the start of a parallel worker.
    await queryRunner.query(`CREATE FUNCTION "bitcoin_payment_addresses"("inputs" jsonb) RETURNS text[]
      LANGUAGE sql IMMUTABLE AS $$ SELECT ARRAY(SELECT i->>'address' FROM jsonb_array_elements($1) i) $$`);
    await queryRunner.query(
      `CREATE INDEX "IDX_bitcoin_prepared_payment_inputs" ON "bitcoin_prepared_payment"
         USING gin ("bitcoin_payment_addresses"("inputs")) WITH (fastupdate = off)
       WHERE "submitted_at" IS NULL`,
    );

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
    // In place of the index of the first two columns: with both, the planner reads every wallet of an address to find one.
    await queryRunner.query(
      `CREATE INDEX "IDX_account_wallet_address_wallets" ON "account_wallet_address" ("blockchain", "address", "wallet_id")`,
    );
    await queryRunner.query(`DROP INDEX "IDX_account_wallet_address_address"`);
    await queryRunner.query(
      `GRANT UPDATE ("public_key", "sync_state", "used", "confirmed_balance", "unconfirmed_balance", "tx_count")
         ON "account_wallet_address" TO "${SYNC_ROLE}"`,
    );

    // What the accounts of the wallets `wallet_ids` see of the watched address `w`. The requests of the address are read
    // once for all of them: a lookup per wallet would read the requests of every other account each time.
    await queryRunner.query(`CREATE FUNCTION "wallet_address_follow"("w" "btc_watched_address", "wallet_ids" uuid[])
      RETURNS void LANGUAGE plpgsql AS $$
      DECLARE
        "is_refused" boolean := "w"."status" = 'error' AND "w"."last_error" IS NOT DISTINCT FROM 'history too long';
        "is_written" boolean := COALESCE("w"."rows_synced_at" = "w"."synced_at", false);
        "is_marked" boolean := "w"."synced_at" IS NULL OR ("is_written" AND (
          COALESCE("w"."rows_tx_count" = 0, false) OR COALESCE("w"."rows_key_id" = "w"."key_id", false)));
        "has_transactions" boolean := NOT "is_refused" AND EXISTS (
          SELECT 1 FROM "btc_address_transaction" t
          WHERE t."blockchain" = "w"."blockchain" AND t."address" = "w"."address");
      BEGIN
        WITH "held" AS MATERIALIZED (
          SELECT h."wallet_id", h."wallet_account_id" FROM "account_wallet_address" h
          WHERE h."blockchain" = "w"."blockchain" AND h."address" = "w"."address" AND h."wallet_id" = ANY("wallet_ids")
            AND h."chain" IS NOT NULL
        ), "asked" AS MATERIALIZED (
          SELECT r."wallet_account_id" FROM "btc_address_request" r
          WHERE r."blockchain" = "w"."blockchain" AND r."address" = "w"."address"
            AND r."wallet_account_id" = ANY(ARRAY(SELECT h."wallet_account_id" FROM "held" h))
            AND r."first_requested_at" <= "w"."synced_at"
        ), "seeing" AS MATERIALIZED (
          SELECT h."wallet_id", h."wallet_account_id" IN (SELECT a."wallet_account_id" FROM "asked" a) AS "visible"
          FROM "held" h)
        UPDATE "account_wallet_address" f SET "sync_state" = s."state", "used" = s."seen",
          "confirmed_balance" = s."confirmed", "unconfirmed_balance" = s."unconfirmed", "tx_count" = s."transactions",
          "public_key" = CASE WHEN "is_marked" THEN f."public_key" END
        FROM (
          SELECT v."wallet_id", v."visible" AND "has_transactions" AS "seen",
            CASE WHEN "is_refused" THEN 'refused' WHEN v."visible" AND "w"."status" = 'synced' THEN 'synced'
              ELSE 'pending' END AS "state",
            CASE WHEN v."visible" THEN "w"."confirmed_balance" ELSE 0 END AS "confirmed",
            CASE WHEN v."visible" THEN "w"."unconfirmed_balance" ELSE 0 END AS "unconfirmed",
            -- Read with the public key alone, so only where the sync that wrote the rows counted them.
            CASE WHEN v."visible" AND "has_transactions" AND "is_written" THEN "w"."rows_tx_count" ELSE 0 END
              AS "transactions"
          FROM "seeing" v) s
        WHERE f."wallet_id" = s."wallet_id" AND f."address" = "w"."address" AND f."blockchain" = "w"."blockchain"
          AND ((f."sync_state", f."used", f."confirmed_balance", f."unconfirmed_balance", f."tx_count")
              IS DISTINCT FROM (s."state", s."seen", s."confirmed", s."unconfirmed", s."transactions")
            OR (NOT "is_marked" AND f."public_key" IS NOT NULL));
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "wallet_address_synced"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "wallet_ids" uuid[] := ARRAY(
          SELECT h."wallet_id" FROM "account_wallet_address" h
          WHERE h."blockchain" = NEW."blockchain" AND h."address" = NEW."address" AND h."chain" IS NOT NULL
          ORDER BY h."wallet_id" LIMIT ${WALLETS_AT_ONCE} + 1);
      BEGIN
        IF cardinality("wallet_ids") > ${WALLETS_AT_ONCE} THEN
          "wallet_ids" := "wallet_ids"[1:${WALLETS_AT_ONCE}] || ARRAY(
            SELECT b."wallet_id" FROM "account_wallet_binding" b
            WHERE b."blockchain" = NEW."blockchain" AND b."key_id" = NEW."key_id");
          UPDATE "btc_watched_address" SET "wallets_left" = gen_random_uuid()
          WHERE "blockchain" = NEW."blockchain" AND "address" = NEW."address";
        END IF;
        PERFORM "wallet_address_follow"(NEW, "wallet_ids");
        RETURN NULL;
      END
    $$`);
    // The next wallets of the address after `after_id`; answers the last one, or null when none is left after them.
    await queryRunner.query(`CREATE FUNCTION "wallet_address_next"("of_chain" text, "of_address" text, "after_id" uuid)
      RETURNS uuid LANGUAGE plpgsql AS $$
      DECLARE
        "w" "btc_watched_address"%ROWTYPE;
        "wallet_ids" uuid[];
      BEGIN
        SELECT * INTO "w" FROM "btc_watched_address" a
        WHERE a."blockchain" = "of_chain" AND a."address" = "of_address" FOR NO KEY UPDATE;
        "wallet_ids" := ARRAY(
          SELECT h."wallet_id" FROM "account_wallet_address" h
          WHERE h."blockchain" = "of_chain" AND h."address" = "of_address" AND h."chain" IS NOT NULL
            AND h."wallet_id" > "after_id"
          ORDER BY h."wallet_id" LIMIT ${WALLETS_AT_ONCE});
        PERFORM "wallet_address_follow"("w", "wallet_ids");
        RETURN "wallet_ids"[${WALLETS_AT_ONCE}];
      END
    $$`);
    for (const fn of FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`);
    }
    for (const fn of FUNCTIONS.slice(0, 2)) {
      await queryRunner.query(`GRANT EXECUTE ON FUNCTION ${fn} TO "${SYNC_ROLE}"`);
    }
    // Not where a descriptor only takes the address over (`BitcoinStore.addDerived`, a whole gap in one transaction): the
    // wallets see no change.
    await queryRunner.query(
      `CREATE TRIGGER "wallet_address_synced" AFTER UPDATE OF "status", "last_error", "synced_at" ON "btc_watched_address"
       FOR EACH ROW WHEN (NEW."key_id" IS NOT NULL
         AND (NEW."descriptor_id" IS NOT DISTINCT FROM OLD."descriptor_id" OR NEW."status" <> OLD."status"))
       EXECUTE FUNCTION "wallet_address_synced"()`,
    );
  }

  /** `account_key_address`, its triggers, and the rows of the addresses derived before. */
  private async keyAddresses(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "account_key_address" (
      "blockchain" text NOT NULL,
      "address" text NOT NULL,
      "key_id" uuid NOT NULL,
      CONSTRAINT "PK_account_key_address" PRIMARY KEY ("blockchain", "address")
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_account_key_address_key" ON "account_key_address" ("blockchain", "key_id", "address")`,
    );
    for (const role of [API_ROLE, SYNC_ROLE]) {
      await queryRunner.query(`GRANT SELECT, INSERT ON "account_key_address" TO "${role}"`);
    }
    // `accountKeyId` in SQL (test/sync/device-accounts-migration.db-spec.ts compares the two).
    await queryRunner.query(`CREATE FUNCTION "account_key_id"("script_type" text, "account_key" text) RETURNS uuid
      LANGUAGE sql IMMUTABLE AS $$
        SELECT left(encode(sha256(convert_to($1 || ':' || $2, 'UTF8')), 'hex'), 32)::uuid $$`);
    // The addresses of an `xpub` wallet, all of one insert in address order.
    await queryRunner.query(`CREATE FUNCTION "account_key_address_wallet"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO "account_key_address" ("blockchain", "address", "key_id")
        SELECT f."blockchain", f."address", "account_key_id"(f."script_type", a."account_key")
        FROM "added" f JOIN "account_wallet" a ON a."id" = f."wallet_id" AND a."account_key" IS NOT NULL
        WHERE f."chain" IS NOT NULL ORDER BY f."blockchain", f."address"
        ON CONFLICT ("blockchain", "address") DO NOTHING;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(
      `CREATE TRIGGER "account_key_address_wallet" AFTER INSERT ON "account_wallet_address"
       REFERENCING NEW TABLE AS "added" FOR EACH STATEMENT EXECUTE FUNCTION "account_key_address_wallet"()`,
    );
    // An address a registered descriptor derives or takes over. Only `wpkh`: no other key can be bound.
    await queryRunner.query(`CREATE FUNCTION "account_key_address_watched"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO "account_key_address" ("blockchain", "address", "key_id")
        SELECT NEW."blockchain", NEW."address", "account_key_id"('wpkh', d."account_key")
        FROM "btc_wallet_descriptor" d WHERE d."id" = NEW."descriptor_id" AND d."descriptor" LIKE 'wpkh(%'
        ON CONFLICT ("blockchain", "address") DO NOTHING;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(
      `CREATE TRIGGER "account_key_address_watched" AFTER INSERT OR UPDATE OF "descriptor_id" ON "btc_watched_address"
       FOR EACH ROW WHEN (NEW."descriptor_id" IS NOT NULL) EXECUTE FUNCTION "account_key_address_watched"()`,
    );
    for (const fn of KEY_TRIGGER_FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`);
    }
    await queryRunner.query(
      `INSERT INTO "account_key_address" ("blockchain", "address", "key_id")
       SELECT f."blockchain", f."address", "account_key_id"(f."script_type", a."account_key")
       FROM "account_wallet_address" f
       JOIN "account_wallet" a ON a."id" = f."wallet_id" AND a."account_key" IS NOT NULL
       WHERE f."chain" IS NOT NULL
       UNION ALL
       SELECT w."blockchain", w."address", "account_key_id"('wpkh', d."account_key")
       FROM "btc_watched_address" w JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
       WHERE d."descriptor" LIKE 'wpkh(%'
       ON CONFLICT ("blockchain", "address") DO NOTHING`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER "account_key_address_watched" ON "btc_watched_address"`);
    await queryRunner.query(`DROP TRIGGER "account_key_address_wallet" ON "account_wallet_address"`);
    for (const fn of [...KEY_TRIGGER_FUNCTIONS, '"account_key_id"(text, text)']) {
      await queryRunner.query(`DROP FUNCTION ${fn}`);
    }
    await queryRunner.query(`DROP TABLE "account_key_address"`);
    await queryRunner.query(`DROP TRIGGER "wallet_address_synced" ON "btc_watched_address"`);
    for (const fn of FUNCTIONS) {
      await queryRunner.query(`DROP FUNCTION ${fn}`);
    }
    await queryRunner.query(
      `CREATE INDEX "IDX_account_wallet_address_address" ON "account_wallet_address" ("blockchain", "address")`,
    );
    await queryRunner.query(`DROP INDEX "IDX_account_wallet_address_wallets"`);
    await queryRunner.query(`DROP INDEX "IDX_bitcoin_prepared_payment_inputs"`);
    await queryRunner.query(`DROP FUNCTION "bitcoin_payment_addresses"(jsonb)`);
    // The indexes, checks and grants of a column go with it.
    await queryRunner.query(
      `ALTER TABLE "account_wallet_address" DROP COLUMN "public_key", DROP COLUMN "sync_state", DROP COLUMN "used",
         DROP COLUMN "confirmed_balance", DROP COLUMN "unconfirmed_balance", DROP COLUMN "tx_count"`,
    );
    await queryRunner.query(`ALTER TABLE "btc_address_transaction" DROP COLUMN "key_id"`);
    await queryRunner.query(`ALTER TABLE "btc_utxo" DROP COLUMN "key_id"`);
    await queryRunner.query(
      `ALTER TABLE "btc_watched_address" DROP COLUMN "key_id", DROP COLUMN "rows_synced_at", DROP COLUMN "rows_key_id",
         DROP COLUMN "rows_tx_count", DROP COLUMN "wallets_left"`,
    );
    await queryRunner.query(`ALTER TABLE "account_wallet" DROP COLUMN "scanned_at"`);
    await queryRunner.query(`DROP TABLE "key_proof_challenge"`);
    await queryRunner.query(`DROP TABLE "account_wallet_binding"`);
  }
}
