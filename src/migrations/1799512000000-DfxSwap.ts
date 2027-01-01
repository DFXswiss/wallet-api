import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { EVERY_ACCOUNT, LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';
import { LIVE_HISTORY_TRIGGERS } from './1799210000000-LiveAccountEvents';
import { SWAP_INDEXES } from './1799512100000-DfxSwapIndexes';

const PAYMENT_TABLES = ['bitcoin_prepared_payment', 'btc_outgoing_transaction', 'spark_send_request'] as const;
const SYNCED_TABLES = ['dfx_swap_asset', 'dfx_swap_asset_state', 'wallet_history_swap_entry'] as const;

/**
 * The channel that wakes the matching of the history in the sync service (`history.match`, src/sync/dfx/dfx-module.ts):
 * `NOTIFY history_match, '<account id>:<transaction id>'` in the transaction of a write of a swap. The payload holds
 * the internal account id and the id of that database transaction only.
 */
export const HISTORY_MATCH_CHANNEL = 'history_match';

/** The payload of the live event of the swap assets: every account, the kind `swapAssets`. */
export const SWAP_ASSETS_EVENT = `${EVERY_ACCOUNT}:swapAssets`;

/** The columns of `dfx_swap_asset` whose change is a change of the list; the id is the key. */
const ASSET_COLUMNS = ['blockchain', 'name', 'contract_address', 'buyable', 'sellable'] as const;

/** What the history reads of a payment of the Spark wallet and the Spark sync writes again (`upsertPayments`). */
const SPARK_PAYMENT_COLUMNS = ['status', 'fee_sats', 'details'] as const;

const distinct = (columns: readonly string[]) =>
  columns.map((column) => `OLD."${column}" IS DISTINCT FROM NEW."${column}"`).join(' OR ');

/** A list older than this is not offered (`SWAP_ASSETS_FRESH_MS` of src/swap/swap.service.ts). */
const isStale = (row: 'OLD' | 'NEW') => `clock_timestamp() - ${row}."read_at" > interval '60 minutes'`;

/**
 * What DFX's history says of a business transaction, without the time of its sync: a write that changes none of these
 * columns changes nothing of the history.
 */
const DFX_COLUMNS = [
  'kind',
  'state',
  'reason',
  'input_amount',
  'input_asset',
  'input_network',
  'input_payment_method',
  'input_tx_id',
  'output_amount',
  'output_asset',
  'output_network',
  'output_payment_method',
  'output_tx_id',
  'output_date',
  'exchange_rate',
  'rate',
  'fees',
  'chargeback_amount',
  'chargeback_asset',
  'chargeback_tx_id',
  'chargeback_date',
  'created_at',
  'input_address',
  'output_address',
  'order_uid',
] as const;

/**
 * The notification of a write of a swap: `'<account id>:<transaction id>'`, at most 57 characters. Nobody has to
 * listen, and a listener that only wants to be woken needs none of it.
 */
const wake = (account: string) =>
  `PERFORM pg_notify('${HISTORY_MATCH_CHANNEL}', ${account}::text || ':' || txid_current()::text);`;

/**
 * The marks a state row keeps at most (`wallet_history_state.swap_written_xids`): the transactions of the newest 100
 * writes of a swap of the account since its last match. A match follows a write at once, so a row holds one mark or a
 * few; the bound only keeps the row of an account that is written faster than it is matched from growing without an
 * end (100 marks are 800 bytes). A write beyond it drops the oldest mark and is counted (`swap_written_more`).
 */
export const SWAP_MARKS_KEPT = 100;

const STATE = `"wallet_history_state"`;

/**
 * SQL: the state row as it was before this write holds marks no match has taken: it is due with a write after its last
 * match (the rule of the match that takes them, `replace` of src/sync/dfx/history-store.ts). A match of a sync service
 * that does not take marks (the previous version, or this one while `dfxSwap` is off) ends `due` and leaves the list:
 * that list is none any more, and the next write begins a new one.
 */
const MARKED = `(${STATE}."due" AND ${STATE}."swap_written_xids" IS NOT NULL
            AND (${STATE}."matched_at" IS NULL OR ${STATE}."swap_written_at" > ${STATE}."matched_at")) IS TRUE`;
const IN_LIST = `txid_current() = ANY (${STATE}."swap_written_xids")`;
const LENGTH = `cardinality(${STATE}."swap_written_xids")`;

/**
 * The mark of a write on a state row that exists: due, with the time of the write, and its transaction appended to the
 * marks the row holds, once per transaction. The list keeps the newest {@link SWAP_MARKS_KEPT}; `swap_written_more`
 * counts the writes whose mark was dropped for it. Every column on the right is the row before this write.
 */
const MARK = `"due" = true, "swap_written_at" = clock_timestamp(),
            "swap_written_xids" = CASE
              WHEN NOT ${MARKED} THEN ARRAY[txid_current()]
              WHEN ${IN_LIST} THEN ${STATE}."swap_written_xids"
              ELSE (${STATE}."swap_written_xids" || txid_current())[greatest(1, ${LENGTH} + 2 - ${SWAP_MARKS_KEPT}):]
            END,
            "swap_written_more" = CASE
              WHEN NOT ${MARKED} THEN 0
              WHEN ${IN_LIST} THEN ${STATE}."swap_written_more"
              ELSE ${STATE}."swap_written_more" + greatest(0, ${LENGTH} + 1 - ${SWAP_MARKS_KEPT})
            END`;

/**
 * The statements of a trigger function for one account: its history is due (`MARK_DUE` of src/sync/dfx/dfx-store.ts,
 * the mark of every other change of what a match reads), and the matching is woken. The mark is what makes the wake
 * safe: a match whose snapshot is older than this write cannot store its result over it, because its own write of the
 * state row fails with a serialization failure, and a match that has already stored its result is followed by another.
 *
 * `swap_written_at` is the time of the write, by the clock and not by the start of the transaction, so it is never
 * older than a match that could not see it. `swap_written_xids` holds the transaction of the write, and the
 * notification carries it after the account ({@link wake}): the two name the mark, so the matching can tell whether
 * the notification of exactly a mark a match takes has arrived (`swapSafetyNet` of src/sync/dfx/dfx-module.ts). A
 * later write of the account adds its mark and replaces none ({@link MARK}), so every write is judged by its own
 * notification. The marks of one transaction for one account are one mark and one notification, because equal
 * payloads of a transaction are sent once.
 */
const markDue = (account: string) =>
  `INSERT INTO "wallet_history_state" ("wallet_account_id", "matched_at", "fingerprint", "due", "swap_written_at",
            "swap_written_xids")
          VALUES (${account}, NULL, '', true, clock_timestamp(), ARRAY[txid_current()])
          ON CONFLICT ("wallet_account_id") DO UPDATE SET ${MARK};
          ${wake(account)}`;

/**
 * SQL: the account can have a swap to join a receipt with, because it paid one (an outbox row or a Spark send with a
 * swap) or DFX's history has a swap of it, in any state: a payout or a refund can arrive after DFX calls the swap done.
 * Three lookups by the account, two of them in an index of the swaps only (`SWAP_INDEXES` of the migration
 * `1799512100000-DfxSwapIndexes`, which builds them after this one; until they are valid the lookups read the tables
 * and say the same).
 */
const hasSwap = (account: string) =>
  `(EXISTS (SELECT 1 FROM "dfx_transaction" d WHERE d."wallet_account_id" = ${account} AND d."kind" = 'swap')
          OR EXISTS (SELECT 1 FROM "btc_outgoing_transaction" o
                     WHERE o."wallet_account_id" = ${account} AND o."swap" IS NOT NULL)
          OR EXISTS (SELECT 1 FROM "spark_send_request" q
                     WHERE q."wallet_account_id" = ${account} AND q."swap" IS NOT NULL))`;

/**
 * SQL: any account has a swap. Each lookup reads one index that holds the swaps only, so the trigger of a table every
 * address sync writes costs next to nothing while nobody has swapped.
 */
const ANY_SWAP = `(EXISTS (SELECT 1 FROM "dfx_transaction" WHERE "kind" = 'swap')
          OR EXISTS (SELECT 1 FROM "btc_outgoing_transaction" WHERE "swap" IS NOT NULL)
          OR EXISTS (SELECT 1 FROM "spark_send_request" WHERE "swap" IS NOT NULL))`;

/**
 * The statements of a trigger function for one account whose row is gone: as {@link markDue}, but the state is only
 * written where it exists. Rows that are deleted can be the rows of an account that is deleted with them, whose state
 * no row may name any more; an account without a state was never matched and is due without a mark.
 */
const markDueWhereMatched = (account: string) =>
  `UPDATE "wallet_history_state" SET ${MARK} WHERE "wallet_account_id" = ${account};
          ${wake(account)}`;

/** What a receipt is compared by: its key, and what the history shows of it. */
const RECEIPT_COLUMNS = `"blockchain", "address", "txid", "received", "sent", "block_height"`;
const receiptsOnlyIn = (rows: string, other: string) =>
  `(SELECT ${RECEIPT_COLUMNS} FROM "${rows}" EXCEPT SELECT ${RECEIPT_COLUMNS} FROM "${other}")`;

/**
 * The trigger functions of the receipts on a chain, by the event of `btc_address_transaction` they follow, each with
 * the addresses (`blockchain`, `address`) whose coins coming in changed: a row that is new, one whose amounts or block
 * changed (a confirmation, a reorg), and one that is gone (a transaction dropped from the mempool). The sync of an
 * address writes all of its rows again, so an update that changes none of these is none.
 *
 * The changed rows are the difference of the two sets of rows of the statement, in both directions, never a join of
 * them: a function keeps the plan of its first call on a connection, which is made for the rows of that call. A join
 * planned for the one row of a short address is a nested loop without an index, and the sync of an address with n rows
 * would then compare n times n rows while it holds the lock of the chain. A difference of sets is hashed or sorted
 * whatever it was planned for.
 *
 * `guards` and `mark`: a deleted row is also the row of an address that goes with its account
 * (`btc_address_transaction` goes with `btc_watched_address`, which goes with `wallet_account` and with its
 * descriptor). So the delete never stores a state row, it only writes the one that exists
 * ({@link markDueWhereMatched}), and it does nothing for a role that may not write the state: the endpoints, which
 * delete none of these rows themselves and may only delete what they go with. The guards are statements of their own,
 * one after the other, so the role that stops at the first needs no right the later ones read with.
 */
const RECEIPT_FUNCTIONS = [
  {
    name: 'swap_receipt_stored',
    event: 'INSERT',
    referencing: 'NEW TABLE AS "live_rows"',
    addresses: `SELECT n."blockchain", n."address" FROM "live_rows" n WHERE n."received" > 0`,
    guards: [ANY_SWAP],
    mark: markDue,
  },
  {
    name: 'swap_receipt_changed',
    event: 'UPDATE',
    referencing: 'OLD TABLE AS "old_rows" NEW TABLE AS "live_rows"',
    addresses: `SELECT n."blockchain", n."address"
            FROM (${receiptsOnlyIn('live_rows', 'old_rows')} UNION ALL ${receiptsOnlyIn('old_rows', 'live_rows')}) n
            WHERE n."received" > 0`,
    guards: [ANY_SWAP],
    mark: markDue,
  },
  {
    name: 'swap_receipt_removed',
    event: 'DELETE',
    referencing: 'OLD TABLE AS "old_rows"',
    addresses: `SELECT p."blockchain", p."address" FROM "old_rows" p WHERE p."received" > 0`,
    guards: [`has_table_privilege('wallet_history_state', 'UPDATE')`, ANY_SWAP],
    mark: markDueWhereMatched,
  },
] as const;

/**
 * The statement triggers of the history with the swaps: those of `wallet_history_entry` (`LIVE_HISTORY_TRIGGERS`) under
 * names and with a function of their own, so this migration and `1799210000000-LiveAccountEvents` go down independently.
 */
export const SWAP_HISTORY_TRIGGERS = LIVE_HISTORY_TRIGGERS.map((trigger) => ({
  ...trigger,
  name: trigger.name.replace('live_', 'swap_'),
}));

export const SWAP_FUNCTIONS = [
  'swap_history_changed',
  'swap_assets_changed',
  'swap_chain_payment_written',
  'swap_spark_payment_written',
  'swap_spark_send_named',
  ...RECEIPT_FUNCTIONS.map(({ name }) => name),
  'swap_dfx_written',
  'swap_dfx_other_written',
  'swap_dfx_removed',
] as const;

/** The triggers of this migration on tables it does not create; those on its own tables go with the tables. */
export const SWAP_PAYMENT_TRIGGERS = [
  { table: 'btc_transaction', name: 'swap_match_chain_insert' },
  { table: 'btc_transaction', name: 'swap_match_chain_update' },
  { table: 'btc_address_transaction', name: 'swap_match_receipt_insert' },
  { table: 'btc_address_transaction', name: 'swap_match_receipt_update' },
  { table: 'btc_address_transaction', name: 'swap_match_receipt_delete' },
  { table: 'dfx_transaction', name: 'swap_match_dfx_insert' },
  { table: 'dfx_transaction', name: 'swap_match_dfx_update' },
  { table: 'dfx_transaction', name: 'swap_match_dfx_delete' },
  { table: 'dfx_transaction', name: 'swap_match_dfx_other_insert' },
  { table: 'dfx_transaction', name: 'swap_match_dfx_other_update' },
  { table: 'spark_payment', name: 'swap_match_spark_payment_insert' },
  { table: 'spark_payment', name: 'swap_match_spark_payment_update' },
  { table: 'spark_send_request', name: 'swap_match_spark_send_insert' },
  { table: 'spark_send_request', name: 'swap_match_spark_send_update' },
] as const;

/**
 * The swap through DFX (README.md, "Swap"; feature `dfxSwap`).
 *
 * - `dfx_swap_asset`: the assets of DFX's public asset list on the networks of the wallet, as the sync service read them
 *   last (`dfx.swap-assets`), each with whether DFX sells it to a customer (`buyable`) and takes it from one
 *   (`sellable`). `contract_address` is null for the coin of a network.
 * - `dfx_swap_asset_state`: one row once a list was read, with the time of the last read (`read_at`).
 * - `swap` of a prepared Bitcoin payment, of its outbox row and of a Spark send: the DFX swap the payment pays
 *   (src/swap/payment-swap.ts), an object or null for every other payment.
 * - `dfx_transaction.order_uid`: the uid of the order a DFX business transaction belongs to, as DFX's history names it.
 * - `wallet_history_swap_entry`: the merged history of an account with the swaps of the wallet, in the shape of
 *   `wallet_history_entry`, only for an account whose history differs with them and only while the feature is on in the
 *   sync service. `wallet_history_entry` stays the history without the feature, so a reader answers by its own switch
 *   (src/dfx-history/history-source.ts). `joined` holds the ids the entries of the payments of the Spark wallet had before
 *   they became part of the entry, so an opaque id the app holds still finds it (src/dfx-history/history-ids.ts).
 *
 * This migration creates no index on a table that holds rows before it: a plain `CREATE INDEX` would stop every write
 * of such a table until the migration run commits. The indexes of the feature (`IDX_spark_send_request_payment` and the
 * three of the swaps only that the triggers below read) are built concurrently by the migration
 * `1799512100000-DfxSwapIndexes`, which follows this one outside its transaction. Nothing here needs them to be right,
 * only to be fast.
 *
 * The checks of the new columns are added `NOT VALID`: they hold for every row written from now on, and a validation
 * would read four live tables whole. It would do so under the exclusive lock of this migration, because all pending
 * migrations run in one transaction, so none is made here. Nothing is left unchecked by it: the columns are new, without
 * a default, and null in every row that exists, which both checks allow. A later migration can validate them
 * (`ALTER TABLE … VALIDATE CONSTRAINT …`), which only lets the constraints be shown as validated and changes no rule. It
 * has to be deployed alone, with no other migration pending: then its transaction holds only the SHARE UPDATE EXCLUSIVE
 * lock of the validation, under which reads and writes of the tables go on.
 *
 * Grants: the sync service writes the three new tables, the endpoints only read them; the endpoints write `swap` with
 * the payment. The grants of `bitcoin_prepared_payment` and `dfx_transaction` cover their new columns.
 *
 * Events (CONTRIBUTING.md, "Hard rule: every event reaches the user in under one second, event-based"), all sent by
 * triggers in the transaction of the write, so none is sent for a write that rolls back and no writer can forget one:
 *
 * - `wallet_history_swap_entry` has statement triggers like those of `wallet_history_entry` (`LIVE_HISTORY_TRIGGERS`,
 *   migration `1799210000000-LiveAccountEvents`): a change of the history with the swaps sends
 *   `NOTIFY wallet_account_changed, '<account id>:history'`, also for an account whose history without the feature has no
 *   row. A match replaces both tables in one transaction and both send the same payload, which Postgres folds into one
 *   notification.
 * - `dfx_swap_asset` and `dfx_swap_asset_state` send `NOTIFY wallet_account_changed, '*:swapAssets'` (README.md, "Live
 *   events"), to every account, because the list belongs to none: when an asset is added or removed or one of its
 *   columns changes, when the list is read for the first time, and when a read follows one that was older than 60
 *   minutes, from when on the route offered nothing. A read that changes nothing sends nothing.
 * - The payments of a swap mark the history of their account due (`wallet_history_state.due`) and wake the matching at
 *   once (`NOTIFY history_match, '<account id>:<transaction id>'`), so the entry of a swap does not wait for the interval of
 *   `history.match`: a chain transaction that an outbox row with a swap names is stored or written again
 *   (`btc_transaction`, one statement trigger per event with the rows of the statement, joined through
 *   `IDX_btc_outgoing_transaction_swap`), a payment of the Spark wallet that a send with a swap names is stored or
 *   changes (`spark_payment`), and a send with a swap names its payment (`spark_send_request`). Nobody has to listen:
 *   the previous version of the sync service writes these tables during a rollout, its notifications are dropped, and
 *   its matching takes the marked accounts with its interval, as it takes every due account.
 * - What comes in for a swap does the same, so its payout or refund is joined at once: a receipt on a chain that is
 *   stored, changes its amounts or its block, or is deleted because its transaction left the mempool
 *   (`btc_address_transaction`, one statement trigger per event; the changed rows are the difference of the old and
 *   the new rows of the statement as sets, never their join, whose cost would hang on the plan the connection keeps),
 *   and a receipt of the Spark wallet over Spark or Lightning that is stored or changes (`spark_payment`), each for an
 *   account that can have a swap to join it with: it paid one, or DFX's history has a swap of it, in any state. While
 *   nobody has swapped, the trigger of the chain reads three indexes that hold the swaps only and ends
 *   (`IDX_btc_outgoing_transaction_swap`, `IDX_spark_send_request_swap`, `IDX_dfx_transaction_swap`).
 * - A swap in DFX's history does the same when its row is stored or one of its columns other than the time of the sync
 *   changes (`dfx_transaction`), so its entry follows in the middle of a batch of the link job. Every other
 *   transaction of DFX does the same for an account that has a swap, because a purchase can share a receipt on a chain
 *   with a swap and change what the swap is credited; for an account without a swap it reads three indexes of the
 *   swaps only. A row that is deleted, a swap or one of an account that has a swap, marks the state that exists,
 *   stores none, and wakes the matching.
 * - `wallet_history_state.swap_written_at` is the time of the last of these marks and `swap_written_xids` the
 *   transactions of all of them since the last match, each of which its notification names too: a write adds its mark
 *   and replaces none. The list keeps the newest 100 (`SWAP_MARKS_KEPT`), and `swap_written_more` counts the writes
 *   beyond them. While `dfxSwap` is on, the match that takes the marks clears the three columns in the write that
 *   stores its result and hands every mark to the safety net, which logs each mark whose notification does not arrive
 *   (`swapSafetyNet` of src/sync/dfx/dfx-module.ts). The previous version of the sync service, and this one while
 *   `dfxSwap` is off, name none of the three columns; their match ends `due`, without which a list is none, and the
 *   next write begins a new one.
 *
 * The functions run with the rights of the writer, which reads every table they read; `EXECUTE` is revoked from
 * `PUBLIC`, which does not stop a trigger, only a direct call.
 */
export class DfxSwap1799512000000 implements MigrationInterface {
  name = 'DfxSwap1799512000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "dfx_swap_asset" (
      "dfx_asset_id" integer PRIMARY KEY CHECK ("dfx_asset_id" > 0),
      "blockchain" text NOT NULL CHECK (length("blockchain") BETWEEN 1 AND 64),
      "name" text NOT NULL CHECK (length("name") BETWEEN 1 AND 64),
      "contract_address" text CHECK (length("contract_address") BETWEEN 1 AND 128),
      "buyable" boolean NOT NULL,
      "sellable" boolean NOT NULL
    )`);
    await queryRunner.query(`CREATE TABLE "dfx_swap_asset_state" (
      "id" boolean PRIMARY KEY DEFAULT true CHECK ("id"),
      "read_at" timestamptz NOT NULL
    )`);
    await queryRunner.query(`CREATE TABLE "wallet_history_swap_entry" (
      LIKE "wallet_history_entry" INCLUDING ALL,
      "joined" text[] NOT NULL DEFAULT '{}',
      FOREIGN KEY ("wallet_account_id") REFERENCES "wallet_account" ("id") ON DELETE CASCADE
    )`);
    for (const table of SYNCED_TABLES) {
      await queryRunner.query(`GRANT SELECT ON "${table}" TO "${API_ROLE}"`);
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${SYNC_ROLE}"`);
    }
    for (const table of PAYMENT_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" ADD COLUMN "swap" jsonb NULL`);
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD CONSTRAINT "CHK_${table}_swap" ` +
          `CHECK ("swap" IS NULL OR jsonb_typeof("swap") = 'object') NOT VALID`,
      );
    }
    for (const table of ['btc_outgoing_transaction', 'spark_send_request']) {
      await queryRunner.query(`GRANT INSERT ("swap") ON "${table}" TO "${API_ROLE}"`);
    }
    await queryRunner.query(`ALTER TABLE "dfx_transaction" ADD COLUMN "order_uid" text NULL`);
    await queryRunner.query(
      `ALTER TABLE "dfx_transaction" ADD CONSTRAINT "CHK_dfx_transaction_order_uid" ` +
        `CHECK (length("order_uid") BETWEEN 1 AND 64) NOT VALID`,
    );
    await queryRunner.query(`ALTER TABLE "wallet_history_state" ADD COLUMN "swap_written_at" timestamptz NULL`);
    await queryRunner.query(`ALTER TABLE "wallet_history_state" ADD COLUMN "swap_written_xids" bigint[] NULL`);
    // A constant default: no row is rewritten, and a writer that does not name the column stores 0.
    await queryRunner.query(
      `ALTER TABLE "wallet_history_state" ADD COLUMN "swap_written_more" integer NOT NULL DEFAULT 0`,
    );
    await this.createFunctions(queryRunner);
    await this.createTriggers(queryRunner);
  }

  private async createFunctions(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE FUNCTION "swap_history_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', r."wallet_account_id"::text || ':history')
        FROM (SELECT DISTINCT "wallet_account_id" FROM "live_rows") r;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "swap_assets_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', '${SWAP_ASSETS_EVENT}');
        RETURN NULL;
      END
    $$`);
    // In the order of the account ids, so two writers never wait for each other's state rows in the opposite order.
    // The rows of the statement are joined to the outbox rows with a swap through their index of the swaps only, or
    // hashed against them, so the work grows with the rows and never with their square; without a swap in the outbox
    // the function ends before it reads a row.
    await queryRunner.query(`CREATE FUNCTION "swap_chain_payment_written"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        account uuid;
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM "btc_outgoing_transaction" WHERE "swap" IS NOT NULL) THEN
          RETURN NULL;
        END IF;
        FOR account IN
          SELECT DISTINCT o."wallet_account_id"
          FROM "live_rows" r
          JOIN "btc_outgoing_transaction" o ON o."blockchain" = r."blockchain" AND o."txid" = r."txid"
          WHERE o."swap" IS NOT NULL
          ORDER BY 1
        LOOP
          ${markDue('account')}
        END LOOP;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "swap_spark_payment_written"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM "spark_send_request" s
          WHERE s."wallet_account_id" = NEW."wallet_account_id" AND s."payment_id" = NEW."id"
            AND s."swap" IS NOT NULL
        ) OR (NEW."direction" = 'receive' AND ${hasSwap('NEW."wallet_account_id"')}) THEN
          ${markDue('NEW."wallet_account_id"')}
        END IF;
        RETURN NULL;
      END
    $$`);
    // The accounts of an address are those of its descriptor and of its requests. Which of them the address is shown
    // to is the match's to say (`accountAddressesSql`): an account woken for nothing is matched for nothing.
    for (const { name, addresses, guards, mark } of RECEIPT_FUNCTIONS) {
      const unless = guards.map((guard) => `IF NOT ${guard} THEN RETURN NULL; END IF;`).join('\n          ');
      await queryRunner.query(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE
          account uuid;
        BEGIN
          ${unless}
          FOR account IN
            WITH "written" AS (SELECT DISTINCT r."blockchain", r."address" FROM (${addresses}) r)
            SELECT c."id" FROM (
              SELECT d."wallet_account_id" AS "id" FROM "written" r
              JOIN "btc_watched_address" w ON w."blockchain" = r."blockchain" AND w."address" = r."address"
              JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
              UNION
              SELECT q."wallet_account_id" FROM "written" r
              JOIN "btc_address_request" q ON q."blockchain" = r."blockchain" AND q."address" = r."address"
            ) c
            WHERE c."id" IS NOT NULL AND ${hasSwap('c."id"')}
            ORDER BY 1
          LOOP
            ${mark('account')}
          END LOOP;
          RETURN NULL;
        END
      $$`);
    }
    await queryRunner.query(`CREATE FUNCTION "swap_dfx_written"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        ${markDue('NEW."wallet_account_id"')}
        RETURN NULL;
      END
    $$`);
    // A transaction of DFX that is no swap, a purchase for one: it can change what a swap of the account is credited,
    // because the two can share one receipt on a chain (`receivedShares` of src/sync/dfx/history-matcher.ts). So it
    // marks and wakes too, for an account that has a swap; for every other account it reads three indexes and ends.
    await queryRunner.query(`CREATE FUNCTION "swap_dfx_other_written"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF ${hasSwap('NEW."wallet_account_id"')} THEN
          ${markDue('NEW."wallet_account_id"')}
        END IF;
        RETURN NULL;
      END
    $$`);
    // A row of DFX that is gone, a swap or a transaction of an account that has one. Its rows also go with an account
    // that is deleted, so the state is only written where it exists, and not by a role that may not write it, as for a
    // receipt that is gone (`markDueWhereMatched`); the notification is sent in every case.
    await queryRunner.query(`CREATE FUNCTION "swap_dfx_removed"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD."kind" <> 'swap' AND NOT ${hasSwap('OLD."wallet_account_id"')} THEN
          RETURN NULL;
        END IF;
        IF has_table_privilege('wallet_history_state', 'UPDATE') THEN
          UPDATE "wallet_history_state" SET ${MARK} WHERE "wallet_account_id" = OLD."wallet_account_id";
        END IF;
        ${wake('OLD."wallet_account_id"')}
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "swap_spark_send_named"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        ${markDue('NEW."wallet_account_id"')}
        RETURN NULL;
      END
    $$`);
    for (const fn of SWAP_FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${fn}"() FROM PUBLIC`);
    }
  }

  private async createTriggers(queryRunner: QueryRunner): Promise<void> {
    for (const trigger of SWAP_HISTORY_TRIGGERS) {
      await queryRunner.query(
        `CREATE TRIGGER "${trigger.name}" AFTER ${trigger.events} ON "wallet_history_swap_entry"
         REFERENCING ${trigger.referencing}
         FOR EACH STATEMENT EXECUTE FUNCTION "swap_history_changed"()`,
      );
    }
    const assets = `EXECUTE FUNCTION "swap_assets_changed"()`;
    await queryRunner.query(
      `CREATE TRIGGER "swap_asset_insert" AFTER INSERT OR DELETE ON "dfx_swap_asset" FOR EACH ROW ${assets}`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "swap_asset_update" AFTER UPDATE ON "dfx_swap_asset" FOR EACH ROW
       WHEN (${distinct(ASSET_COLUMNS)}) ${assets}`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "swap_asset_state_insert" AFTER INSERT ON "dfx_swap_asset_state" FOR EACH ROW ${assets}`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "swap_asset_state_update" AFTER UPDATE ON "dfx_swap_asset_state" FOR EACH ROW
       WHEN (${isStale('OLD')} AND NOT (${isStale('NEW')})) ${assets}`,
    );
    for (const event of ['insert', 'update']) {
      await queryRunner.query(
        `CREATE TRIGGER "swap_match_chain_${event}" AFTER ${event.toUpperCase()} ON "btc_transaction"
         REFERENCING NEW TABLE AS "live_rows"
         FOR EACH STATEMENT EXECUTE FUNCTION "swap_chain_payment_written"()`,
      );
    }
    for (const { name, event, referencing } of RECEIPT_FUNCTIONS) {
      await queryRunner.query(
        `CREATE TRIGGER "swap_match_receipt_${event.toLowerCase()}" AFTER ${event} ON "btc_address_transaction"
         REFERENCING ${referencing}
         FOR EACH STATEMENT EXECUTE FUNCTION "${name}"()`,
      );
    }
    const written = `EXECUTE FUNCTION "swap_dfx_written"()`;
    await queryRunner.query(
      `CREATE TRIGGER "swap_match_dfx_insert" AFTER INSERT ON "dfx_transaction" FOR EACH ROW
       WHEN (NEW."kind" = 'swap') ${written}`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "swap_match_dfx_update" AFTER UPDATE ON "dfx_transaction" FOR EACH ROW
       WHEN ((OLD."kind" = 'swap' OR NEW."kind" = 'swap') AND (${distinct(DFX_COLUMNS)})) ${written}`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "swap_match_dfx_delete" AFTER DELETE ON "dfx_transaction" FOR EACH ROW
       EXECUTE FUNCTION "swap_dfx_removed"()`,
    );
    const other = `EXECUTE FUNCTION "swap_dfx_other_written"()`;
    await queryRunner.query(
      `CREATE TRIGGER "swap_match_dfx_other_insert" AFTER INSERT ON "dfx_transaction" FOR EACH ROW
       WHEN (NEW."kind" <> 'swap') ${other}`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "swap_match_dfx_other_update" AFTER UPDATE ON "dfx_transaction" FOR EACH ROW
       WHEN (OLD."kind" <> 'swap' AND NEW."kind" <> 'swap' AND (${distinct(DFX_COLUMNS)})) ${other}`,
    );
    const payment = `EXECUTE FUNCTION "swap_spark_payment_written"()`;
    await queryRunner.query(
      `CREATE TRIGGER "swap_match_spark_payment_insert" AFTER INSERT ON "spark_payment" FOR EACH ROW ${payment}`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "swap_match_spark_payment_update" AFTER UPDATE ON "spark_payment" FOR EACH ROW
       WHEN (${distinct(SPARK_PAYMENT_COLUMNS)}) ${payment}`,
    );
    const named = `NEW."swap" IS NOT NULL AND NEW."payment_id" IS NOT NULL`;
    const send = `EXECUTE FUNCTION "swap_spark_send_named"()`;
    await queryRunner.query(
      `CREATE TRIGGER "swap_match_spark_send_insert" AFTER INSERT ON "spark_send_request" FOR EACH ROW
       WHEN (${named}) ${send}`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "swap_match_spark_send_update" AFTER UPDATE ON "spark_send_request" FOR EACH ROW
       WHEN (${named} AND (${distinct(['payment_id', 'swap'])})) ${send}`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The triggers on the tables that stay, before the columns `swap` and `order_uid` some of them name; those on the
    // three tables of this migration go with their tables.
    for (const trigger of SWAP_PAYMENT_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${trigger.name}" ON "${trigger.table}"`);
    }
    await queryRunner.query(`ALTER TABLE "wallet_history_state" DROP COLUMN "swap_written_more"`);
    await queryRunner.query(`ALTER TABLE "wallet_history_state" DROP COLUMN "swap_written_xids"`);
    await queryRunner.query(`ALTER TABLE "wallet_history_state" DROP COLUMN "swap_written_at"`);
    // The indexes of `1799512100000-DfxSwapIndexes`. The runner takes that migration back before this one, and then
    // none is left. But it builds outside the transaction that records it: when a build fails, or a migration after it
    // does, some or all of its indexes exist (one of them perhaps `INVALID`) and it is not recorded, so the runner
    // takes back this migration alone. Two of the indexes would go with the column `swap`; the other two name only
    // what stays. A plain drop, in the transaction of this `down`, which alters these tables anyway.
    for (const index of [...SWAP_INDEXES].reverse()) {
      await queryRunner.query(`DROP INDEX IF EXISTS "${index.name}"`);
    }
    // Dropping a column drops its check and its grants with it.
    await queryRunner.query(`ALTER TABLE "dfx_transaction" DROP COLUMN "order_uid"`);
    for (const table of PAYMENT_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "swap"`);
    }
    for (const table of [...SYNCED_TABLES].reverse()) {
      await queryRunner.query(`DROP TABLE "${table}"`);
    }
    for (const fn of SWAP_FUNCTIONS) {
      await queryRunner.query(`DROP FUNCTION "${fn}"()`);
    }
  }
}
