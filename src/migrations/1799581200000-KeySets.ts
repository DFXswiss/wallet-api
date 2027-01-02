import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { TableLock, lockTables } from '../database/migration-steps';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';
import { ADDRESS_REQUESTED_CHANNEL, WALLET_KEYS_CHANNEL } from './1799470000000-DeviceAccounts';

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
 * Every table with rows this migration changes, with the strongest lock one of its statements takes there; `down` drops
 * triggers and foreign keys as well and needs the exclusive one everywhere.
 */
const LOCKS: readonly TableLock[] = [
  { table: 'bitcoin_prepared_payment', mode: 'SHARE ROW EXCLUSIVE' },
  { table: 'btc_watched_address', mode: 'ACCESS EXCLUSIVE' },
  { table: 'account_wallet', mode: 'SHARE ROW EXCLUSIVE' },
  { table: 'wallet_account', mode: 'SHARE ROW EXCLUSIVE' },
  { table: 'btc_wallet_descriptor', mode: 'ACCESS EXCLUSIVE' },
  { table: 'account_wallet_binding', mode: 'ACCESS EXCLUSIVE' },
  { table: 'key_proof_challenge', mode: 'ACCESS EXCLUSIVE' },
];

const FUNCTIONS = ['multisig_address_waiting', 'key_set_changed', 'key_set_prepared'];

/**
 * Key sets (README, section "DFX Ultra"): a 2-of-3 multisig descriptor is bound to its wallet account by proofs of its
 * keys, moves to another account with two of them, and can be removed.
 *
 * - `account_wallet_binding.descriptor_id`: a binding is of an `xpub` wallet (`wallet_id`) or of a key set
 *   (`descriptor_id`), and one row per key either way. The sync service stores the addresses of a key set in
 *   `account_key_address` like those of an account key, so every read of who owns an address stays one lookup. Key sets
 *   stored before have no binding.
 * - `key_proof_challenge.blockchain`, `descriptor`: a challenge is for a wallet (`wallet_id`) or for a key set, which has
 *   no row before its proof, so it names the blockchain and the one form of the descriptor its keys sign.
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
 *   holds. Such an address never fills the gap of the wallet, so without the row every top-up derives it again. A top-up
 *   runs in a request and in the job `.gaps`, so both roles read and add them.
 *
 * `btc_watched_address.wallet_account_id` (the account that asked for the address first; the address goes with that
 * account) is null for the addresses of a key set, as the key set can move to another account.
 *
 * Events (CONTRIBUTING.md, "Hard rule"), each in the transaction of the change:
 *
 * - The accounts of a key set are notified when it is registered, moves, is removed, and when its scan begins or ends
 *   (`key_set_changed`), when one of its addresses waits no more, so a payment refused until then can go on
 *   (`multisig_address_waiting`), and when a payment of it is prepared (`key_set_prepared`). The balances of its
 *   addresses and the end of a payment have their events from before.
 * - A registration leaves work for the job `.addresses` (`address_request_work`) and wakes it, so the scan begins at once.
 * - The job `.keys` is woken by a removal, whose id is the one of the key set, and by an address that has work for it:
 *   without its keys, or synced with coins that do not carry the id of the key set. Its id is
 *   `<key set id>:<address>`.
 *
 * The migration changes the catalog alone and reads no row of a table that grows: everything whose work grows with the
 * rows is in `1799581260000-KeySetIndexes`. It takes all its table locks at its start ({@link LOCKS}, `lockTables`). Only
 * the keys and checks of `account_wallet_binding` and `key_proof_challenge` are built with the rows that are there: one
 * per proven hardware wallet and one per open challenge.
 */
export class KeySets1799581200000 implements MigrationInterface {
  name = 'KeySets1799581200000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await lockTables(queryRunner, LOCKS);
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

    // The foreign key of a wallet and its account does not hold for a challenge without a wallet, so it has one of its own.
    await queryRunner.query(`ALTER TABLE "key_proof_challenge"
      ALTER COLUMN "wallet_id" DROP NOT NULL,
      ADD COLUMN "blockchain" text NULL,
      ADD COLUMN "descriptor" text NULL,
      ADD CONSTRAINT "CHK_key_proof_challenge_subject"
        CHECK (num_nonnulls("wallet_id", "descriptor") = 1 AND ("blockchain" IS NULL) = ("descriptor" IS NULL)),
      ADD CONSTRAINT "FK_key_proof_challenge_account" FOREIGN KEY ("wallet_account_id")
        REFERENCES "wallet_account" ("id") ON DELETE CASCADE`);

    await queryRunner.query(`ALTER TABLE "btc_wallet_descriptor" ADD COLUMN "first_scanned_at" timestamptz NULL,
      ADD COLUMN "removed_at" timestamptz NULL`);
    await queryRunner.query(`GRANT UPDATE (${API_DESCRIPTOR_COLUMNS}) ON "btc_wallet_descriptor" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT UPDATE ("first_scanned_at"), DELETE ON "btc_wallet_descriptor" TO "${SYNC_ROLE}"`);

    // A check that is `NOT VALID` holds for every write; only the rows there are go unread.
    await queryRunner.query(`ALTER TABLE "btc_watched_address" ADD COLUMN "multisig_keys" text[] NULL,
      ADD COLUMN "multisig_waiting" boolean NULL,
      ADD CONSTRAINT "CHK_btc_watched_address_multisig_keys" CHECK (cardinality("multisig_keys") = 3) NOT VALID`);

    await queryRunner.query(`CREATE TABLE "account_wallet_held_address" (
      "wallet_id" uuid NOT NULL REFERENCES "account_wallet" ("id") ON DELETE CASCADE,
      "chain" smallint NOT NULL,
      "derivation_index" integer NOT NULL,
      "address" text NOT NULL,
      "public_key" text NOT NULL,
      CONSTRAINT "PK_account_wallet_held_address" PRIMARY KEY ("wallet_id", "chain", "derivation_index"),
      CONSTRAINT "CHK_account_wallet_held_address_public_key" CHECK ("public_key" ~ '^0[23][0-9a-f]{64}$')
    )`);
    await queryRunner.query(
      `GRANT SELECT, INSERT ON "account_wallet_held_address" TO "${API_ROLE}", "${SYNC_ROLE}"`,
    );

    await this.events(queryRunner);
  }

  private async events(queryRunner: QueryRunner): Promise<void> {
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
        IF NEW."multisig_waiting" THEN
          -- What the job gives: the keys, and the id on coins of a sync that did not write it. A first sync it waits for.
          IF NEW."multisig_keys" IS NULL OR NEW."status" = 'synced' THEN
            PERFORM pg_notify('${WALLET_KEYS_CHANNEL}',
              concat_ws(':', NEW."blockchain", NEW."descriptor_id", NEW."address"));
          END IF;
        ELSIF TG_OP = 'UPDATE' THEN
          IF OLD."multisig_waiting" THEN
            PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', d."wallet_account_id"::text || ':chain')
            FROM "btc_wallet_descriptor" d WHERE d."id" = NEW."descriptor_id" AND d."wallet_account_id" IS NOT NULL;
          END IF;
        END IF;
        RETURN NEW;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "key_set_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "before" uuid;
        "told" boolean := true;
        "work" uuid := gen_random_uuid();
      BEGIN
        IF TG_OP = 'UPDATE' THEN
          "before" := OLD."wallet_account_id";
          "told" := (OLD."wallet_account_id", OLD."scanned_at" IS NULL, OLD."first_scanned_at" IS NULL)
            IS DISTINCT FROM (NEW."wallet_account_id", NEW."scanned_at" IS NULL, NEW."first_scanned_at" IS NULL);
          IF NEW."removed_at" IS NOT NULL AND OLD."removed_at" IS NULL THEN
            PERFORM pg_notify('${WALLET_KEYS_CHANNEL}', concat_ws(':', NEW."blockchain", NEW."id"));
          END IF;
        END IF;
        IF "told" THEN
          PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."id"::text || ':chain')
          FROM (SELECT "before" AS "id" UNION SELECT NEW."wallet_account_id") a WHERE a."id" IS NOT NULL;
        END IF;
        -- New, or registered again after its removal: a scan from the first address.
        IF "before" IS NULL AND NEW."wallet_account_id" IS NOT NULL THEN
          INSERT INTO "address_request_work" ("blockchain", "id", "first_requested_at")
          VALUES (NEW."blockchain", "work", now());
          PERFORM pg_notify('${ADDRESS_REQUESTED_CHANNEL}', concat_ws(':', NEW."blockchain", "work"));
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "key_set_prepared"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':chain');
        RETURN NULL;
      END
    $$`);
    for (const fn of FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${fn}"() FROM PUBLIC`);
    }
    await queryRunner.query(`CREATE TRIGGER "multisig_address_added" BEFORE INSERT ON "btc_watched_address"
      FOR EACH ROW WHEN (NEW."descriptor_id" IS NOT NULL) EXECUTE FUNCTION "multisig_address_waiting"()`);
    // The last condition is the one of `1799581260000-KeySetIndexes`, which marks the addresses from before.
    await queryRunner.query(`CREATE TRIGGER "multisig_address_changed" BEFORE UPDATE ON "btc_watched_address"
      FOR EACH ROW WHEN (NEW."descriptor_id" IS DISTINCT FROM OLD."descriptor_id" OR OLD."multisig_waiting" IS NOT NULL
        OR NEW."multisig_waiting" IS NOT NULL)
      EXECUTE FUNCTION "multisig_address_waiting"()`);
    await queryRunner.query(`CREATE TRIGGER "key_set_changed" AFTER INSERT OR UPDATE ON "btc_wallet_descriptor"
      FOR EACH ROW WHEN (NEW."account_key" LIKE 'wsh:%') EXECUTE FUNCTION "key_set_changed"()`);
    await queryRunner.query(`CREATE TRIGGER "key_set_prepared" AFTER INSERT ON "bitcoin_prepared_payment"
      FOR EACH ROW WHEN (NEW."multisig_descriptor_id" IS NOT NULL) EXECUTE FUNCTION "key_set_prepared"()`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await lockTables(
      queryRunner,
      LOCKS.map(({ table }) => ({ table, mode: 'ACCESS EXCLUSIVE' })),
    );
    await queryRunner.query(`DROP TRIGGER "key_set_prepared" ON "bitcoin_prepared_payment"`);
    await queryRunner.query(`DROP TRIGGER "key_set_changed" ON "btc_wallet_descriptor"`);
    await queryRunner.query(`DROP TRIGGER "multisig_address_changed" ON "btc_watched_address"`);
    await queryRunner.query(`DROP TRIGGER "multisig_address_added" ON "btc_watched_address"`);
    for (const fn of FUNCTIONS) {
      await queryRunner.query(`DROP FUNCTION "${fn}"()`);
    }
    await queryRunner.query(`DROP TABLE "account_wallet_held_address"`);
    // The `down` of `1799581260000-KeySetIndexes` did this already; where that migration only did a part of its work, it is
    // not recorded and its `down` does not run.
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_btc_utxo_key_spent"`);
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
    await queryRunner.query(`DELETE FROM "key_proof_challenge" WHERE "wallet_id" IS NULL`);
    await queryRunner.query(`ALTER TABLE "key_proof_challenge"
      DROP CONSTRAINT "FK_key_proof_challenge_account",
      DROP CONSTRAINT "CHK_key_proof_challenge_subject",
      DROP COLUMN "descriptor",
      DROP COLUMN "blockchain",
      ALTER COLUMN "wallet_id" SET NOT NULL`);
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
