import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { TableLock, isInvalidIndex, lockTables } from '../database/migration-steps';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/** Wallets of one address one transaction writes while it holds the row of the address. */
export const WALLETS_AT_ONCE = 20;

/**
 * The channels that wake a job of the sync service in the moment its work is committed: `.addresses` (an account asked for
 * an address), `.keys` (a wallet address without its public key, or wallets whose copy of an address waits), `.gaps` (the
 * first transaction of an address, or the loss of its last one, so the gap behind it moved), `.releases` (a proof bound a
 * key or moved it, or its binding was removed). The payload is `<blockchain>:<id>`, one notification per row of work: the `id` of `address_request_work`,
 * `account_gap_work` and `key_release_work`, the mark `wallets_left` or `gaps_left`, the id of a new wallet (`extend_at`), or
 * `<wallet id>:<address>` of a missing key. So the job knows of every single row whether its event arrived (`WokenJob`).
 * The job `.broadcast` has a channel from before, on which the trigger `payment_queued` now names each queued payment.
 */
export const ADDRESS_REQUESTED_CHANNEL = 'btc_address_requested';
export const WALLET_KEYS_CHANNEL = 'btc_wallet_keys';
export const WALLET_GAPS_CHANNEL = 'btc_wallet_gaps';
export const KEY_RELEASES_CHANNEL = 'btc_key_releases';
/** `OUTGOING_CHANNEL` of wallet-api and of the sync service. */
const OUTGOING_CHANNEL = 'btc_outgoing';

/**
 * Every table with rows this migration changes, with the strongest lock one of its statements takes there; `down` drops
 * triggers and a foreign key as well and needs the exclusive one everywhere.
 */
const LOCKS: readonly TableLock[] = [
  // Before the prepared payments, as a submit writes the two.
  { table: 'btc_outgoing_transaction', mode: 'SHARE ROW EXCLUSIVE' },
  { table: 'bitcoin_prepared_payment', mode: 'SHARE ROW EXCLUSIVE' },
  { table: 'btc_address_request', mode: 'SHARE ROW EXCLUSIVE' },
  { table: 'btc_address_owner', mode: 'SHARE ROW EXCLUSIVE' },
  { table: 'btc_utxo', mode: 'ACCESS EXCLUSIVE' },
  { table: 'btc_address_transaction', mode: 'ACCESS EXCLUSIVE' },
  { table: 'account_wallet_address', mode: 'ACCESS EXCLUSIVE' },
  { table: 'btc_watched_address', mode: 'ACCESS EXCLUSIVE' },
  { table: 'account_wallet', mode: 'ACCESS EXCLUSIVE' },
  { table: 'wallet_account', mode: 'SHARE ROW EXCLUSIVE' },
];

const FUNCTIONS = [
  '"wallet_address_follow"("btc_watched_address", uuid[])',
  '"wallet_address_next"(text, text, uuid)',
  '"wallet_address_synced"()',
];

const KEY_TRIGGER_FUNCTIONS = ['"account_key_address_wallet"()', '"account_key_address_watched"()'];

/** The triggers that tell an account, or a job of the sync service, what a transaction changed; one function each. */
const EVENT_TRIGGERS: readonly { table: string; name: string; on: string; fn: string }[] = [
  {
    table: 'account_wallet',
    name: 'wallet_view_wallet',
    on: 'AFTER INSERT OR DELETE',
    fn: 'FOR EACH ROW EXECUTE FUNCTION "wallet_view_changed"()',
  },
  {
    // Before the row is stored: it marks the new wallet alone and locks no other one.
    table: 'account_wallet',
    name: 'wallet_view_xpub_added',
    on: 'BEFORE INSERT',
    fn: `FOR EACH ROW WHEN (NEW."kind" = 'xpub') EXECUTE FUNCTION "wallet_view_xpub_added"()`,
  },
  {
    table: 'account_wallet_binding',
    name: 'wallet_view_binding',
    on: 'AFTER INSERT OR UPDATE OR DELETE',
    fn: 'FOR EACH ROW EXECUTE FUNCTION "wallet_view_changed"()',
  },
  {
    table: 'bitcoin_prepared_payment',
    name: 'wallet_view_prepared',
    on: 'AFTER INSERT',
    fn: `FOR EACH ROW WHEN (NEW."encrypted_secret_id" IS NOT NULL) EXECUTE FUNCTION "wallet_view_prepared"()`,
  },
  {
    // The end of a payment before its time: released, replaced or cancelled. The end of its time is in the answer.
    table: 'bitcoin_prepared_payment',
    name: 'wallet_view_prepared_ended',
    on: 'AFTER UPDATE OF "expires_at"',
    fn: 'FOR EACH ROW WHEN (NEW."expires_at" < OLD."expires_at") EXECUTE FUNCTION "wallet_view_changed"()',
  },
  {
    table: 'account_wallet_address',
    name: 'wallet_view_address_added',
    on: 'AFTER INSERT',
    fn: `REFERENCING NEW TABLE AS "added" FOR EACH STATEMENT EXECUTE FUNCTION "wallet_view_address_added"()`,
  },
  {
    table: 'account_wallet_address',
    name: 'wallet_view_address_changed',
    on: 'AFTER UPDATE',
    fn: `REFERENCING OLD TABLE AS "before" NEW TABLE AS "after" FOR EACH STATEMENT
         EXECUTE FUNCTION "wallet_view_address_changed"()`,
  },
  {
    table: 'account_wallet_address',
    name: 'wallet_view_address_removed',
    on: 'AFTER DELETE',
    fn: `REFERENCING OLD TABLE AS "removed" FOR EACH STATEMENT EXECUTE FUNCTION "wallet_view_address_removed"()`,
  },
  {
    table: 'account_wallet_binding',
    name: 'wallet_view_bound',
    on: 'AFTER INSERT OR UPDATE',
    fn: 'FOR EACH ROW EXECUTE FUNCTION "wallet_view_bound"()',
  },
  {
    table: 'account_wallet_binding',
    name: 'key_bound',
    on: 'AFTER INSERT OR UPDATE',
    fn: 'FOR EACH ROW EXECUTE FUNCTION "key_bound"()',
  },
  {
    table: 'account_wallet_binding',
    name: 'key_unbound',
    on: 'AFTER DELETE',
    fn: 'FOR EACH ROW EXECUTE FUNCTION "key_unbound"()',
  },
  {
    // Every address, with or without \`key_id\`; not one that had no transaction and has none.
    table: 'btc_watched_address',
    name: 'wallet_view_gap_moved',
    on: 'AFTER UPDATE OF "status", "rows_tx_count"',
    fn: `FOR EACH ROW WHEN (NEW."rows_tx_count" > 0 OR COALESCE(OLD."rows_tx_count", 1) > 0)
         EXECUTE FUNCTION "wallet_view_gap_moved"()`,
  },
  // An account forgets a used address: its watch row goes, or only the request, while others keep the address watched.
  ...['btc_watched_address', 'btc_address_request'].map((table) => ({
    table,
    name: 'wallet_view_forgotten',
    on: 'AFTER DELETE',
    fn: `REFERENCING OLD TABLE AS "removed" FOR EACH STATEMENT EXECUTE FUNCTION "wallet_view_forgotten"()`,
  })),
  // A registered descriptor derives an address: with a new row, or it takes a row over.
  {
    table: 'btc_watched_address',
    name: 'wallet_view_derived',
    on: 'AFTER INSERT',
    fn: `REFERENCING NEW TABLE AS "added" FOR EACH STATEMENT EXECUTE FUNCTION "wallet_view_derived"()`,
  },
  {
    table: 'btc_watched_address',
    name: 'wallet_view_taken_over',
    on: 'AFTER UPDATE OF "descriptor_id"',
    fn: `FOR EACH ROW WHEN (NEW."descriptor_id" IS NOT NULL AND NEW."descriptor_id" IS DISTINCT FROM OLD."descriptor_id")
         EXECUTE FUNCTION "wallet_view_taken_over"()`,
  },
  {
    // An address of a descriptor is the descriptor's account's again once no other account owns it.
    table: 'btc_address_owner',
    name: 'wallet_view_disowned',
    on: 'AFTER UPDATE OR DELETE',
    fn: 'FOR EACH ROW EXECUTE FUNCTION "wallet_view_disowned"()',
  },
  {
    table: 'btc_address_request',
    name: 'address_requested',
    on: 'AFTER INSERT',
    fn: `REFERENCING NEW TABLE AS "added" FOR EACH STATEMENT EXECUTE FUNCTION "address_requested"()`,
  },
  {
    // A request that expired and starts again.
    table: 'btc_address_request',
    name: 'address_requested_again',
    on: 'AFTER UPDATE OF "first_requested_at"',
    fn: `FOR EACH ROW WHEN (NEW."first_requested_at" > OLD."first_requested_at")
         EXECUTE FUNCTION "address_requested_again"()`,
  },
  {
    // Also a payment its provider broadcasts (the column that tells comes with a later migration): the job \`.broadcast\`
    // never finds it and forgets its name.
    table: 'btc_outgoing_transaction',
    name: 'payment_queued',
    on: 'AFTER INSERT',
    fn: `FOR EACH ROW WHEN (NEW."status" = 'queued') EXECUTE FUNCTION "payment_queued"()`,
  },
];

const EVENT_FUNCTIONS = [
  'wallet_view_changed',
  'wallet_view_xpub_added',
  'wallet_view_prepared',
  'wallet_view_address_added',
  'wallet_view_address_changed',
  'wallet_view_address_removed',
  'wallet_view_bound',
  'key_bound',
  'key_unbound',
  'wallet_view_gap_moved',
  'wallet_view_forgotten',
  'wallet_view_derived',
  'wallet_view_taken_over',
  'wallet_view_disowned',
  'address_requested',
  'address_requested_again',
  'payment_queued',
];

/** Has the job `.gaps` look at the `xpub` wallets of an account after the commit (`account_gap_work`). */
const EXTEND_FUNCTION = '"wallet_view_extend"(uuid, text)';

/**
 * What the jobs `.gaps` and `.releases` of the sync service need: the one extends a wallet as wallet-api does
 * (`topUpXpubWallet`), the other ends payments (`endForeignPrepares`).
 */
const GAP_GRANTS: readonly [string, string][] = [
  [
    'SELECT ("id", "wallet_account_id", "kind", "blockchain", "descriptor", "account_key", "created_at", "extend_at")',
    'account_wallet',
  ],
  ['UPDATE ("extend_at")', 'account_wallet'],
  ['INSERT', 'account_wallet_address'],
  ['INSERT', 'btc_address_request'],
  ['UPDATE ("first_requested_at", "last_requested_at")', 'btc_address_request'],
  [
    'SELECT ("id", "wallet_account_id", "blockchain", "inputs", "submitted_at", "expires_at", "created_at")',
    'bitcoin_prepared_payment',
  ],
  ['UPDATE ("expires_at")', 'bitcoin_prepared_payment'],
];

/**
 * Device accounts (README, sections "Wallets" and "Hardware wallets"): an `xpub` wallet whose key signed a challenge is
 * bound to its wallet account and can spend.
 *
 * - `account_wallet_binding`: one row per bound `xpub` wallet. A key is bound to one wallet account at a time
 *   (`blockchain`, `key_id`); a move rewrites the row. The row goes with its wallet.
 * - `key_proof_challenge`: the open challenges of the proofs. A challenge belongs to its wallet and is removed with it; it
 *   also goes when the wallet binds with it or once it expired.
 * - `account_wallet.scanned_at`: when the first scan of an `xpub` wallet ended; null until the wallet list sees it.
 * - `account_gap_work`: work of the job `.gaps`, one row per change that may give the `xpub` wallets of an account an
 *   address or room under its cap. Written by the transaction of the change without a look at the wallets: one that is
 *   being registered beside it is not visible. The job reads the wallets after the commit and deletes the rows it read.
 *   Rows are only added, so no transaction waits for another one here. No foreign key: the deletion of an account deletes
 *   its requests, which writes such a row while the account goes; the job finds no wallet for it.
 * - `address_request_work`: work of the job `.addresses`, one row per statement that asks for addresses first (or per
 *   expired request that starts again), written by the transaction of the request, with the time the requests carry. The
 *   job deletes the rows it read before it looked for the addresses. So a request whose transaction began before a run
 *   and ended after it is found by the next one, whenever that is, also when its notification is lost: a comparison with
 *   the time of an earlier run would miss it, because a request carries the time its transaction began.
 * - `key_release_work`: work of the job `.releases`, one row per proof that bound a key or moved it (trigger `key_bound`)
 *   and per binding that is removed (trigger `key_unbound`, whoever removes it, also a cascade), written by its
 *   transaction: the payments other accounts had prepared from the addresses of the key end for good. Their number and the
 *   number of addresses have no bound, so neither request waits for it. The binding blocks these payments from its commit
 *   on. The row of a removal names the account that held the key and the time of the removal (`released_at`), and blocks
 *   what every other account had prepared until then, as long as it stands. The job deletes the rows it read, once the
 *   payments have ended. No foreign key: the binding may move or go before the job comes.
 * - `account_wallet.extend_at`: when the job `.gaps` has to extend one `xpub` wallet: at once from its insert (the time
 *   `created_at`, by which the job tells it from a time it planned itself), at a later one where the account's cap of requested addresses stopped it (then the next request leaves the count), at
 *   `infinity` where only another change makes room; null when there is nothing to do.
 * - `account_key_address`: which account key derives an address (`accountKeyId`), for every address an `xpub` wallet or a
 *   registered `wpkh` descriptor of any account ever derived. It is a fact about the address, so nothing changes or
 *   deletes it, and a move of the key changes no address: who owns the address of a bound key is its row here and one row
 *   of `account_wallet_binding`. It refers to no other table on purpose: a watch row expires or goes with the descriptor
 *   of a deleted seed, and a wallet is removed, and the ownership must survive all of them. The code stores the row before it
 *   locks an address (`storeKeyAddresses`); two triggers store it in the statement that writes the address, whoever
 *   writes it, also an instance of an earlier image. Rows from before are filled in by `1799578200000-DeviceAccountIndexes`.
 * - `btc_watched_address.key_id`: the same key, set by wallet-api when it derives the address for an `xpub` wallet, with
 *   which a sync marks the coins of the address. Nobody reads the ownership from it.
 * - Two indexes find the payments other accounts prepared from the addresses of a key, which end after a proof: the addresses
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
 * Events (CONTRIBUTING.md, "Hard rule"): what changes an answer notifies every account that sees it in its own
 * transaction, on the channel of the live events: a wallet that comes or goes, a proof, a move (both accounts) and the
 * removal of a binding, a payment of a device account that is prepared, any payment that ends before its time, and the
 * state the wallet's row of an address holds, so also the wallets the job writes after the sync and an address that gets
 * its public key. What leaves work for the
 * sync service wakes the job that does it: a new request of an address the job `.addresses`, `wallets_left` and an address
 * without public key the job `.keys`, and the first transaction of an address, or the loss of its last one (a shorter gap
 * may fit under the cap), the job `.gaps`, which extends the wallets of the address and the `xpub` wallets of every account
 * that sees it (`btc_watched_address.gaps_left`, a mark like `wallets_left`), whether or not a wallet holds the address or
 * it has its `key_id`; only the job reads who that is, so a wallet that is being added meanwhile is not missed. So the
 * scan of a used key goes on window after window without a request. What gives an `xpub` wallet an address or room under
 * the cap in another way leaves work for the account (`account_gap_work`, function `wallet_view_extend`) in the
 * transaction that does it, whichever wallets it sees.
 *
 * Room under the cap has one definition, the count of `requestWatchedAddresses`: the requests of the account
 * (`btc_address_request`) that are recent or of an address of its wallets (`account_wallet_address`), without the
 * addresses of its own descriptors (`btc_watched_address.descriptor_id`, unless another account owns the address,
 * `btc_address_owner`) and without those of its bound wallets (`account_wallet_binding`). So the triggers are on these
 * tables and not at the callers, one for every change that can lower the count, whoever makes it: a request that goes, an
 * address that leaves a wallet, an address a bound wallet takes, a binding, a descriptor that derives an address or takes
 * one over, and an owner that goes or changes. They do not ask whether the address was requested: one that was not needs
 * no request any more, which is room as well. Three changes have no trigger: a renewal never takes `last_requested_at` back,
 * whatever the order in which the transactions get the lock of the account, so a request leaves the count no earlier than
 * planned; no statement changes the account of a descriptor or the key columns of these tables; and the 30 days after which
 * a request leaves the count end without a transaction (`extend_at`).
 *
 * The other work of this kind is a used address the account forgets because its request or its watch row expired (also
 * one whose `gaps_left` the job did not follow yet), an expired request that starts again (the account sees the address
 * only after the next sync, so until then the gap may be shorter and fit, also when that sync fails), and a top-up that
 * finds an address used which was not when it measured the gap. Every `xpub` wallet is marked with its own insert
 * (`account_wallet.extend_at`), whoever writes it: work that is committed before the wallet finds none.
 * `1799578200000-DeviceAccountIndexes` leaves work for every account with an `xpub` wallet from before. A proof and
 * the removal of a binding wake the job `.releases` (`key_release_work`). A queued payment wakes the job `.broadcast`, which
 * sends it; the notification names the row (trigger `payment_queued`), whichever image of wallet-api queued it.
 * For the job `.gaps` the sync service may do what a top-up of wallet-api does: read the
 * registrations and the inputs of prepared payments, add addresses and requests, and end payments; nothing else.
 *
 * Cascades run with the rights of the table owner, so `wallet_api` gets no DELETE on the bindings.
 *
 * The tables are live, and the runner applies all pending migrations in one transaction, so a lock taken here stands until
 * its end. This migration therefore changes the catalog alone and reads no row: new columns with a constant default, checks
 * that are `NOT VALID`, functions, triggers and empty tables. It takes all its table locks at its start ({@link LOCKS},
 * `lockTables`), so it never waits for one table while it holds another for long. Everything whose work grows with the
 * rows is in `1799578200000-DeviceAccountIndexes`, outside a transaction: the indexes of the tables that are there already,
 * the validation of the checks, and the rows from before in `account_key_address` and `account_gap_work`.
 */
export class DeviceAccounts1799470000000 implements MigrationInterface {
  name = 'DeviceAccounts1799470000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await lockTables(queryRunner, LOCKS);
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
      `GRANT SELECT ("wallet_id", "wallet_account_id", "blockchain", "key_id") ON "account_wallet_binding"
         TO "${SYNC_ROLE}"`,
    );

    await this.keyAddresses(queryRunner);

    await queryRunner.query(`CREATE TABLE "key_proof_challenge" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "wallet_id" uuid NOT NULL,
      "wallet_account_id" uuid NOT NULL,
      "nonce" text NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "expires_at" timestamptz NOT NULL,
      CONSTRAINT "PK_key_proof_challenge" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_key_proof_challenge_nonce" CHECK ("nonce" ~ '^[0-9a-f]{32}$'),
      CONSTRAINT "FK_key_proof_challenge_wallet" FOREIGN KEY ("wallet_id", "wallet_account_id")
        REFERENCES "account_wallet" ("id", "wallet_account_id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_key_proof_challenge_wallet" ON "key_proof_challenge" ("wallet_id", "wallet_account_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_key_proof_challenge_account" ON "key_proof_challenge" ("wallet_account_id", "expires_at")`,
    );
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "key_proof_challenge" TO "${API_ROLE}"`);

    await queryRunner.query(`ALTER TABLE "account_wallet" ADD COLUMN "scanned_at" timestamptz NULL`);
    await queryRunner.query(`ALTER TABLE "account_wallet" ADD COLUMN "extend_at" timestamptz NULL`);
    await queryRunner.query(`GRANT UPDATE ("scanned_at") ON "account_wallet" TO "${API_ROLE}"`);
    await queryRunner.query(`ALTER TABLE "btc_watched_address" ADD COLUMN "key_id" uuid NULL,
      ADD COLUMN "rows_synced_at" timestamptz NULL, ADD COLUMN "rows_key_id" uuid NULL,
      ADD COLUMN "rows_tx_count" int NULL, ADD COLUMN "wallets_left" uuid NULL, ADD COLUMN "gaps_left" uuid NULL`);
    await queryRunner.query(`GRANT UPDATE ("key_id") ON "btc_watched_address" TO "${API_ROLE}"`);
    // The addresses of the inputs of a payment, for `IDX_bitcoin_prepared_payment_inputs`. Every role may run the function,
    // because whoever writes a payment writes the index. It is not parallel safe on purpose: a look is shorter than the
    // start of a parallel worker.
    await queryRunner.query(`CREATE FUNCTION "bitcoin_payment_addresses"("inputs" jsonb) RETURNS text[]
      LANGUAGE sql IMMUTABLE AS $$ SELECT ARRAY(SELECT i->>'address' FROM jsonb_array_elements($1) i) $$`);
    await queryRunner.query(`ALTER TABLE "btc_utxo" ADD COLUMN "key_id" uuid NULL`);
    await queryRunner.query(`ALTER TABLE "btc_address_transaction" ADD COLUMN "key_id" uuid NULL`);

    // A check of a new column that is `NOT VALID` holds for every write; only the rows there are go unread.
    await queryRunner.query(`ALTER TABLE "account_wallet_address"
      ADD COLUMN "public_key" text NULL,
      ADD COLUMN "sync_state" text NOT NULL DEFAULT 'pending',
      ADD COLUMN "used" boolean NOT NULL DEFAULT false,
      ADD COLUMN "confirmed_balance" bigint NOT NULL DEFAULT 0,
      ADD COLUMN "unconfirmed_balance" bigint NOT NULL DEFAULT 0,
      ADD COLUMN "tx_count" int NOT NULL DEFAULT 0,
      ADD CONSTRAINT "CHK_account_wallet_address_public_key" CHECK ("public_key" ~ '^0[23][0-9a-f]{64}$') NOT VALID,
      ADD CONSTRAINT "CHK_account_wallet_address_sync_state"
        CHECK ("sync_state" IN ('pending', 'synced', 'refused')) NOT VALID`);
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
        -- Taken away just now, or not given yet because a sync wrote the address in between.
        PERFORM pg_notify('${WALLET_KEYS_CHANNEL}', concat_ws(':', h."blockchain", h."wallet_id", h."address"))
        FROM "account_wallet_address" h
        WHERE h."blockchain" = "w"."blockchain" AND h."address" = "w"."address" AND h."wallet_id" = ANY("wallet_ids")
          AND h."chain" IS NOT NULL AND h."public_key" IS NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "wallet_address_synced"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "wallet_ids" uuid[] := ARRAY(
          SELECT h."wallet_id" FROM "account_wallet_address" h
          WHERE h."blockchain" = NEW."blockchain" AND h."address" = NEW."address" AND h."chain" IS NOT NULL
          ORDER BY h."wallet_id" LIMIT ${WALLETS_AT_ONCE} + 1);
        "mark" uuid := gen_random_uuid();
      BEGIN
        IF cardinality("wallet_ids") > ${WALLETS_AT_ONCE} THEN
          "wallet_ids" := "wallet_ids"[1:${WALLETS_AT_ONCE}] || ARRAY(
            SELECT b."wallet_id" FROM "account_wallet_binding" b
            WHERE b."blockchain" = NEW."blockchain" AND b."key_id" = NEW."key_id");
          UPDATE "btc_watched_address" SET "wallets_left" = "mark"
          WHERE "blockchain" = NEW."blockchain" AND "address" = NEW."address";
          PERFORM pg_notify('${WALLET_KEYS_CHANNEL}', concat_ws(':', NEW."blockchain", "mark"));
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
    await this.events(queryRunner);
  }

  /**
   * The events of what this migration adds to an answer (header, "Events"). Functions and triggers of their own, not
   * those of `1799210000000-LiveAccountEvents`, so either migration goes down alone.
   */
  private async events(queryRunner: QueryRunner): Promise<void> {
    // The account of the row, on a move the earlier one as well.
    await queryRunner.query(`CREATE FUNCTION "wallet_view_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP <> 'INSERT' THEN
          PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', OLD."wallet_account_id"::text || ':chain');
        END IF;
        IF TG_OP <> 'DELETE' THEN
          PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':chain');
        END IF;
        RETURN NULL;
      END
    $$`);
    // The payments the account view lists before they are submitted: those of a device account.
    await queryRunner.query(`CREATE FUNCTION "wallet_view_prepared"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':chain')
        FROM "account_wallet" a WHERE a."id" = NEW."encrypted_secret_id" AND a."kind" = 'xpub';
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "wallet_view_address_added"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', f."account"::text || ':chain')
        FROM (SELECT DISTINCT a."wallet_account_id" AS "account" FROM "added" a WHERE a."chain" IS NOT NULL) f;
        PERFORM pg_notify('${WALLET_KEYS_CHANNEL}', concat_ws(':', a."blockchain", a."wallet_id", a."address"))
        FROM "added" a WHERE a."chain" IS NOT NULL AND a."public_key" IS NULL;
        -- An address a bound wallet takes counts no more, so another wallet of the account may have room. The binding cannot
        -- come meanwhile: a proof and a top-up both hold the lock of the account's wallets (\`lockWallets\`).
        PERFORM "wallet_view_extend"(f."account", f."blockchain")
        FROM (SELECT DISTINCT a."wallet_account_id" AS "account", a."blockchain" FROM "added" a
              JOIN "account_wallet_binding" b ON b."wallet_id" = a."wallet_id") f;
        RETURN NULL;
      END
    $$`);
    // Whether the address has its public key counts as well: a payment refused until then (\`AccountSyncPending\`) can go on.
    // With a first transaction the gap moved; with the loss of the last one it shrank and may fit under the cap. The
    // writer holds the row of the address already (\`wallet_address_synced\`, \`wallet_address_next\`), so the mark waits
    // for nobody.
    await queryRunner.query(`CREATE FUNCTION "wallet_view_address_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "marked" record;
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', f."account"::text || ':chain')
        FROM (SELECT DISTINCT n."wallet_account_id" AS "account" FROM "after" n
              JOIN "before" o ON o."wallet_id" = n."wallet_id" AND o."address" = n."address"
              WHERE (o."sync_state", o."used", o."confirmed_balance", o."unconfirmed_balance", o."tx_count",
                  o."public_key" IS NULL)
                IS DISTINCT FROM (n."sync_state", n."used", n."confirmed_balance", n."unconfirmed_balance", n."tx_count",
                  n."public_key" IS NULL)) f;
        FOR "marked" IN
          UPDATE "btc_watched_address" w SET "gaps_left" = gen_random_uuid()
          FROM (SELECT DISTINCT n."blockchain", n."address" FROM "after" n
                JOIN "before" o ON o."wallet_id" = n."wallet_id" AND o."address" = n."address"
                WHERE n."used" <> o."used") f
          WHERE w."blockchain" = f."blockchain" AND w."address" = f."address"
          RETURNING w."blockchain", w."gaps_left"
        LOOP
          PERFORM pg_notify('${WALLET_GAPS_CHANNEL}', concat_ws(':', "marked"."blockchain", "marked"."gaps_left"));
        END LOOP;
        RETURN NULL;
      END
    $$`);
    // A top-up counts an address of its key as used when the account sees a transaction of it (\`visiblyUsed\`): one it asked
    // for, or its own descriptor derives, whichever wallet holds it, also none, and whether or not the address has its
    // \`key_id\` (a top-up the cap refuses gives none).
    // The gap of the \`xpub\` wallets of these accounts moves with the first transaction an account sees, and with
    // the loss of the last one (dropped, or refused for its long history; an earlier image did not count them). The copy of a wallet that holds the address may follow later and marks
    // it again (\`wallet_view_address_changed\`). Whether one of them has an \`xpub\` wallet is not asked: one that is added
    // right now is not seen here, and the job may be done with it before this transaction ends. The job reads who sees the
    // address after the commit, and finds nobody where there is no wallet.
    await queryRunner.query(`CREATE FUNCTION "wallet_view_gap_moved"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "mark" uuid := gen_random_uuid();
      BEGIN
        IF (NEW."rows_tx_count" > 0 AND (COALESCE(OLD."rows_tx_count", 0) = 0 OR EXISTS (
              SELECT 1 FROM "btc_address_request" r
              WHERE r."blockchain" = NEW."blockchain" AND r."address" = NEW."address"
                AND r."first_requested_at" > OLD."synced_at" AND r."first_requested_at" <= NEW."synced_at")))
          OR (OLD."synced_at" IS NOT NULL AND COALESCE(OLD."rows_tx_count", 1) > 0 AND (NEW."rows_tx_count" = 0
            OR (NEW."status" = 'error' AND NEW."last_error" = 'history too long'))) THEN
          UPDATE "btc_watched_address" SET "gaps_left" = "mark"
          WHERE "blockchain" = NEW."blockchain" AND "address" = NEW."address";
          PERFORM pg_notify('${WALLET_GAPS_CHANNEL}', concat_ws(':', NEW."blockchain", "mark"));
        END IF;
        RETURN NULL;
      END
    $$`);
    // Whether the account has an \`xpub\` wallet is not asked: one that is registered right now is not seen here, and the job
    // may have stopped it at the cap before this transaction ends. Always a new row, so the job, which deletes the rows it
    // read, never takes one away it did not follow.
    await queryRunner.query(`CREATE TABLE "account_gap_work" (
      "blockchain" text NOT NULL,
      "wallet_account_id" uuid NOT NULL,
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      CONSTRAINT "PK_account_gap_work" PRIMARY KEY ("blockchain", "wallet_account_id", "id")
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT ON "account_gap_work" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "account_gap_work" TO "${SYNC_ROLE}"`);
    await queryRunner.query(`CREATE FUNCTION "wallet_view_extend"("of_account" uuid, "of_chain" text) RETURNS void
      LANGUAGE plpgsql AS $$
      DECLARE
        "work" uuid := gen_random_uuid();
      BEGIN
        INSERT INTO "account_gap_work" ("blockchain", "wallet_account_id", "id")
        VALUES ("of_chain", "of_account", "work");
        PERFORM pg_notify('${WALLET_GAPS_CHANNEL}', concat_ws(':', "of_chain", "work"));
      END
    $$`);
    // The top-up of a new wallet locks no address another wallet of the account holds and that has its key already. A sync of
    // it that commits before the wallet does is not in the measured gap, and its own mark may be followed and gone by then.
    // So every new \`xpub\` wallet has one look of the job after its commit, one of an earlier image as well.
    await queryRunner.query(`CREATE FUNCTION "wallet_view_xpub_added"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW."extend_at" := NEW."created_at";
        PERFORM pg_notify('${WALLET_GAPS_CHANNEL}', concat_ws(':', NEW."blockchain", NEW."id"));
        RETURN NEW;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION ${EXTEND_FUNCTION} FROM PUBLIC`);
    await queryRunner.query(`GRANT EXECUTE ON FUNCTION ${EXTEND_FUNCTION} TO "${API_ROLE}", "${SYNC_ROLE}"`);
    await queryRunner.query(`CREATE FUNCTION "wallet_view_address_removed"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM "wallet_view_extend"(f."account", f."blockchain")
        FROM (SELECT DISTINCT r."wallet_account_id" AS "account", r."blockchain" FROM "removed" r) f;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "wallet_view_bound"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM "wallet_view_extend"(NEW."wallet_account_id", NEW."blockchain");
        RETURN NULL;
      END
    $$`);
    // Always a new row, as in "account_gap_work".
    await queryRunner.query(`CREATE TABLE "key_release_work" (
      "blockchain" text NOT NULL,
      "key_id" uuid NOT NULL,
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NULL,
      "released_at" timestamptz NULL,
      CONSTRAINT "PK_key_release_work" PRIMARY KEY ("blockchain", "key_id", "id"),
      CONSTRAINT "CHK_key_release_work_removal" CHECK (("wallet_account_id" IS NULL) = ("released_at" IS NULL))
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT ON "key_release_work" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, DELETE ON "key_release_work" TO "${SYNC_ROLE}"`);
    await queryRunner.query(`CREATE FUNCTION "key_bound"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "work" uuid := gen_random_uuid();
      BEGIN
        INSERT INTO "key_release_work" ("blockchain", "key_id", "id") VALUES (NEW."blockchain", NEW."key_id", "work");
        PERFORM pg_notify('${KEY_RELEASES_CHANNEL}', concat_ws(':', NEW."blockchain", "work"));
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "key_unbound"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "work" uuid := gen_random_uuid();
      BEGIN
        INSERT INTO "key_release_work" ("blockchain", "key_id", "id", "wallet_account_id", "released_at")
        VALUES (OLD."blockchain", OLD."key_id", "work", OLD."wallet_account_id", clock_timestamp());
        PERFORM pg_notify('${KEY_RELEASES_CHANNEL}', concat_ws(':', OLD."blockchain", "work"));
        RETURN NULL;
      END
    $$`);
    // The same rule (\`visiblyUsed\`) where the expiry (\`BitcoinStore.expireRequested\`) ends it: an address an account asked
    // for, with a transaction it sees, counts no more once its watch row or its request is gone, so the gap may be shorter
    // and fit. The row that carried \`gaps_left\` may be gone, so the work is left for the account. An
    // address with \`gaps_left\` counts whatever its transactions: the job has not followed their loss yet, and without the
    // watch row or the request it no longer finds the account. A request that goes may have counted itself, so its account
    // gets the work whatever the address.
    await queryRunner.query(`CREATE FUNCTION "wallet_view_forgotten"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_TABLE_NAME = 'btc_watched_address' THEN
          PERFORM "wallet_view_extend"(f."account", f."blockchain")
          FROM (SELECT DISTINCT r."wallet_account_id" AS "account", r."blockchain" FROM "removed" w
                JOIN "btc_address_request" r ON r."blockchain" = w."blockchain" AND r."address" = w."address"
                WHERE w."gaps_left" IS NOT NULL
                  OR (w."synced_at" >= r."first_requested_at" AND COALESCE(w."rows_tx_count", 1) > 0)) f;
        ELSE
          PERFORM "wallet_view_extend"(f."account", f."blockchain")
          FROM (SELECT DISTINCT r."wallet_account_id" AS "account", r."blockchain" FROM "removed" r) f;
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "wallet_view_derived"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM "wallet_view_extend"(f."account", f."blockchain")
        FROM (SELECT DISTINCT d."wallet_account_id" AS "account", a."blockchain" FROM "added" a
              JOIN "btc_wallet_descriptor" d ON d."id" = a."descriptor_id" AND d."wallet_account_id" IS NOT NULL) f;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "wallet_view_taken_over"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM "wallet_view_extend"(d."wallet_account_id", NEW."blockchain")
        FROM "btc_wallet_descriptor" d WHERE d."id" = NEW."descriptor_id" AND d."wallet_account_id" IS NOT NULL;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "wallet_view_disowned"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM "wallet_view_extend"(d."wallet_account_id", w."blockchain") FROM "btc_watched_address" w
        JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id" AND d."wallet_account_id" IS NOT NULL
        WHERE w."blockchain" = OLD."blockchain" AND w."address" = OLD."address";
        RETURN NULL;
      END
    $$`);
    // Always a new row, as in "account_gap_work": no request waits for another one, and the job deletes only what it read.
    await queryRunner.query(`CREATE TABLE "address_request_work" (
      "blockchain" text NOT NULL,
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "first_requested_at" timestamptz NOT NULL,
      CONSTRAINT "PK_address_request_work" PRIMARY KEY ("blockchain", "id")
    )`);
    await queryRunner.query(`GRANT INSERT ON "address_request_work" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "address_request_work" TO "${SYNC_ROLE}"`);
    await queryRunner.query(`CREATE FUNCTION "address_requested"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "asked" record;
      BEGIN
        FOR "asked" IN
          SELECT a."blockchain", min(a."first_requested_at") AS "at", gen_random_uuid() AS "id"
          FROM "added" a GROUP BY a."blockchain"
        LOOP
          INSERT INTO "address_request_work" ("blockchain", "id", "first_requested_at")
          VALUES ("asked"."blockchain", "asked"."id", "asked"."at");
          PERFORM pg_notify('${ADDRESS_REQUESTED_CHANNEL}', concat_ws(':', "asked"."blockchain", "asked"."id"));
        END LOOP;
        RETURN NULL;
      END
    $$`);
    // The account sees the address no more until a sync after this request (\`visiblyUsed\`), and that sync may fail for long.
    // So the work for its wallets is left here and not with the sync. Whether the address was used is not asked: a first
    // transaction that is being written beside it is not seen.
    await queryRunner.query(`CREATE FUNCTION "address_requested_again"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "work" uuid := gen_random_uuid();
      BEGIN
        INSERT INTO "address_request_work" ("blockchain", "id", "first_requested_at")
        VALUES (NEW."blockchain", "work", NEW."first_requested_at");
        PERFORM pg_notify('${ADDRESS_REQUESTED_CHANNEL}', concat_ws(':', NEW."blockchain", "work"));
        PERFORM "wallet_view_extend"(NEW."wallet_account_id", NEW."blockchain");
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "payment_queued"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${OUTGOING_CHANNEL}', concat_ws(':', NEW."blockchain", NEW."id"));
        RETURN NULL;
      END
    $$`);
    for (const fn of EVENT_FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${fn}"() FROM PUBLIC`);
    }
    for (const { table, name, on, fn } of EVENT_TRIGGERS) {
      await queryRunner.query(`CREATE TRIGGER "${name}" ${on} ON "${table}" ${fn}`);
    }
    for (const [privilege, table] of GAP_GRANTS) {
      await queryRunner.query(`GRANT ${privilege} ON "${table}" TO "${SYNC_ROLE}"`);
    }
  }

  /** `account_key_address` and its triggers. */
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
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await lockTables(
      queryRunner,
      LOCKS.map(({ table }) => ({ table, mode: 'ACCESS EXCLUSIVE' })),
    );
    for (const [privilege, table] of GAP_GRANTS) {
      await queryRunner.query(`REVOKE ${privilege} ON "${table}" FROM "${SYNC_ROLE}"`);
    }
    for (const { table, name } of EVENT_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${name}" ON "${table}"`);
    }
    for (const fn of EVENT_FUNCTIONS) {
      await queryRunner.query(`DROP FUNCTION "${fn}"()`);
    }
    await queryRunner.query(`DROP FUNCTION ${EXTEND_FUNCTION}`);
    await queryRunner.query(`DROP TABLE "account_gap_work"`);
    await queryRunner.query(`DROP TABLE "address_request_work"`);
    await queryRunner.query(`DROP TABLE "key_release_work"`);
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
    // The `down` of `1799578200000-DeviceAccountIndexes` did this already; where that migration only did a part of its work,
    // it is not recorded and its `down` does not run.
    if (await isInvalidIndex(queryRunner, 'IDX_account_wallet_address_address')) {
      await queryRunner.query(`DROP INDEX "IDX_account_wallet_address_address"`);
    }
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_account_wallet_address_address"
       ON "account_wallet_address" ("blockchain", "address")`,
    );
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_account_wallet_address_wallets"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_bitcoin_prepared_payment_inputs"`);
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
         DROP COLUMN "rows_tx_count", DROP COLUMN "wallets_left", DROP COLUMN "gaps_left"`,
    );
    await queryRunner.query(`ALTER TABLE "account_wallet" DROP COLUMN "scanned_at", DROP COLUMN "extend_at"`);
    await queryRunner.query(`DROP TABLE "key_proof_challenge"`);
    await queryRunner.query(`DROP TABLE "account_wallet_binding"`);
  }
}
