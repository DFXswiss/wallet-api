import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { EVERY_ACCOUNT, LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';
import { LIVE_HISTORY_TRIGGERS } from './1799210000000-LiveAccountEvents';

const PAYMENT_TABLES = ['bitcoin_prepared_payment', 'btc_outgoing_transaction', 'spark_send_request'] as const;
const SYNCED_TABLES = ['dfx_swap_asset', 'dfx_swap_asset_state', 'wallet_history_swap_entry'] as const;

/**
 * The channel that wakes the matching of the history in the sync service (`history.match`, src/sync/dfx/dfx-module.ts):
 * `NOTIFY history_match, '<account id>'` in the transaction that stores or changes a payment of a swap. The payload
 * holds the internal account id only.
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
 * The statements of a trigger function for one account: its history is due (`MARK_DUE` of src/sync/dfx/dfx-store.ts,
 * the mark of every other change of what a match reads), and the matching is woken. The mark is what makes the wake
 * safe: a match whose snapshot is older than this write cannot store its result over it, because its own write of the
 * state row fails with a serialization failure, and a match that has already stored its result is followed by another.
 */
const markDue = (account: string) =>
  `INSERT INTO "wallet_history_state" ("wallet_account_id", "matched_at", "fingerprint", "due")
          VALUES (${account}, NULL, '', true) ON CONFLICT ("wallet_account_id") DO UPDATE SET "due" = true;
          PERFORM pg_notify('${HISTORY_MATCH_CHANNEL}', ${account}::text);`;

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
] as const;

/** The triggers of this migration on tables it does not create; those on its own tables go with the tables. */
export const SWAP_PAYMENT_TRIGGERS = [
  { table: 'btc_transaction', name: 'swap_match_chain_insert' },
  { table: 'btc_transaction', name: 'swap_match_chain_update' },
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
 * - `IDX_spark_send_request_payment`: the send of a payment of the Spark wallet, which the match of the history looks up
 *   for every payment.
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
 *   once (`NOTIFY history_match, '<account id>'`), so the entry of a swap does not wait for the interval of
 *   `history.match`: a chain transaction that an outbox row with a swap names is stored or written again
 *   (`btc_transaction`, one statement trigger per event with the rows of the statement, joined through
 *   `IDX_btc_outgoing_transaction_swap`), a payment of the Spark wallet that a send with a swap names is stored or
 *   changes (`spark_payment`), and a send with a swap names its payment (`spark_send_request`). Nobody has to listen:
 *   the previous version of the sync service writes these tables during a rollout, its notifications are dropped, and
 *   its matching takes the marked accounts with its interval, as it takes every due account.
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
    await queryRunner.query(
      `CREATE INDEX "IDX_spark_send_request_payment" ON "spark_send_request" ("wallet_account_id", "payment_id") ` +
        `WHERE "payment_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_outgoing_transaction_swap" ON "btc_outgoing_transaction" ("blockchain", "txid") ` +
        `WHERE "swap" IS NOT NULL`,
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
    await queryRunner.query(`CREATE FUNCTION "swap_chain_payment_written"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        account uuid;
      BEGIN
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
        ) THEN
          ${markDue('NEW."wallet_account_id"')}
        END IF;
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
    // The triggers on the tables that stay, before the column `swap` two of them name; those on the three tables of
    // this migration go with their tables.
    for (const trigger of SWAP_PAYMENT_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${trigger.name}" ON "${trigger.table}"`);
    }
    await queryRunner.query(`DROP INDEX "IDX_btc_outgoing_transaction_swap"`);
    await queryRunner.query(`DROP INDEX "IDX_spark_send_request_payment"`);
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
