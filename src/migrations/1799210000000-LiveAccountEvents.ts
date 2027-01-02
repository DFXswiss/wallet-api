import { MigrationInterface, QueryRunner } from 'typeorm';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/** A row trigger of a table with `wallet_account_id`: the events it fires on, the kinds it sends, and its filter. */
type RowTrigger = { table: string; name: string; events: string; kinds: string; when?: string };

const distinct = (columns: readonly string[]) =>
  columns.map((column) => `OLD."${column}" IS DISTINCT FROM NEW."${column}"`).join(' OR ');

/**
 * The row triggers on the tables that carry the account. An update fires only when a column the wallet shows changes
 * (`WHEN`, evaluated by the database before the function is called), so the sync's rewrites of `synced_at`,
 * `checked_at`, and other bookkeeping columns send nothing.
 */
export const LIVE_ROW_TRIGGERS: readonly RowTrigger[] = [
  // The outbox of signed payments: wallet-api queues a payment (another device of the account sees it at once), the
  // broadcaster of the sync service moves its status.
  { table: 'btc_outgoing_transaction', name: 'live_outgoing_insert', events: 'INSERT', kinds: 'chain' },
  {
    table: 'btc_outgoing_transaction',
    name: 'live_outgoing_update',
    events: 'UPDATE',
    kinds: 'chain',
    when: distinct(['status', 'block_height']),
  },
  { table: 'fiat_balance', name: 'live_fiat_balance_insert', events: 'INSERT OR DELETE', kinds: 'fiat' },
  {
    table: 'fiat_balance',
    name: 'live_fiat_balance_update',
    events: 'UPDATE',
    kinds: 'fiat',
    when: distinct(['available', 'reserved', 'pending']),
  },
  { table: 'fiat_balance_movement', name: 'live_fiat_movement_insert', events: 'INSERT OR DELETE', kinds: 'fiat' },
  {
    table: 'fiat_balance_movement',
    name: 'live_fiat_movement_update',
    events: 'UPDATE',
    kinds: 'fiat',
    when: distinct([
      'type',
      'currency',
      'amount',
      'available_delta',
      'reserved_delta',
      'order_id',
      'transaction_uid',
      'created',
    ]),
  },
  // The state of the fiat sync: its first success and an error that starts or ends.
  { table: 'fiat_sync_state', name: 'live_fiat_sync_insert', events: 'INSERT', kinds: 'fiat' },
  {
    table: 'fiat_sync_state',
    name: 'live_fiat_sync_update',
    events: 'UPDATE',
    kinds: 'fiat',
    when: `${distinct(['error'])} OR (OLD."synced_at" IS NULL) <> (NEW."synced_at" IS NULL)`,
  },
  // The DFX link: link, relink, unlink, and the sync's refusal change what the history and the fiat balances show.
  { table: 'dfx_link', name: 'live_dfx_link_insert', events: 'INSERT', kinds: 'history,fiat' },
  {
    table: 'dfx_link',
    name: 'live_dfx_link_update',
    events: 'UPDATE',
    kinds: 'history,fiat',
    when: distinct(['state', 'linked_at']),
  },
  { table: 'portfolio_account', name: 'live_portfolio_account_insert', events: 'INSERT OR DELETE', kinds: 'portfolio' },
  {
    table: 'portfolio_account',
    name: 'live_portfolio_account_update',
    events: 'UPDATE',
    kinds: 'portfolio',
    when: distinct(['wallets_key', 'computed_at', 'total_chf', 'total_eur', 'total_usd']),
  },
  { table: 'portfolio_holding', name: 'live_portfolio_holding_insert', events: 'INSERT OR DELETE', kinds: 'portfolio' },
  {
    table: 'portfolio_holding',
    name: 'live_portfolio_holding_update',
    events: 'UPDATE',
    kinds: 'portfolio',
    when: distinct(['state', 'balance', 'value_chf', 'value_eur', 'value_usd']),
  },
];

/**
 * The statement triggers of the merged history: the sync service replaces all entries of an account at once (only when
 * their fingerprint changed), so one statement sends one notification per account instead of one call per row.
 * Postgres allows a transition table on one event per trigger only, hence three.
 */
export const LIVE_HISTORY_TRIGGERS = [
  { name: 'live_history_insert', events: 'INSERT', referencing: 'NEW TABLE AS "live_rows"' },
  { name: 'live_history_update', events: 'UPDATE', referencing: 'NEW TABLE AS "live_rows"' },
  { name: 'live_history_delete', events: 'DELETE', referencing: 'OLD TABLE AS "live_rows"' },
] as const;

/** The chain columns of a watched address that the address sync writes in the transaction of its rows. */
export const LIVE_ADDRESS_COLUMNS = [
  'electrum_status',
  'synced_at',
  'confirmed_balance',
  'unconfirmed_balance',
  'status',
];

export const LIVE_FUNCTIONS = ['live_account_row_changed', 'live_account_rows_changed', 'live_address_changed'];

/**
 * Live account events (README.md, "Live events"; feature `liveUpdates`): every write of the sync service (and of
 * wallet-api) that changes what the wallet of an account shows sends `NOTIFY wallet_account_changed,
 * '<account id>:<kinds>'` in the same transaction, so the notification is delivered exactly when the change is
 * committed and never for a write that rolls back. Postgres folds equal notifications of one transaction into one.
 * Not yet the Spark data (feature `spark`): `spark_wallet_state`, `spark_payment`, `spark_send_request`, and
 * `spark_receive_request`, written by `src/sync/spark/spark-store.ts`, have no trigger that sends a live event.
 * `spark_payment` and `spark_send_request` have the triggers of the swap wake (migration `1799512000000-DfxSwap`),
 * which wake the matching of the history in the sync service and send nothing to the open app themselves.
 *
 * Triggers, not calls in the sync's code, so no writer can forget one, also a later one. A chain change of an address
 * (a transaction seen in the mempool, confirmed, replaced or dropped, a balance, the end of a sync, a rollback after a
 * reorg) always ends with the update of its `btc_watched_address` row in the transaction that writes its
 * `btc_transaction`, `btc_address_transaction`, and `btc_utxo` rows (`BitcoinStore.saveAddressSync`), so one row
 * trigger there covers them all; the address is mapped to the accounts that see it (its descriptor's account, the
 * accounts that asked for it, the wallets that hold it) by indexed lookups, and the address itself never leaves the
 * database. The functions run with the rights of the writer (`wallet_sync` reads every table they read); `EXECUTE` is
 * revoked from `PUBLIC`, which does not stop a trigger, only a direct call.
 */
export class LiveAccountEvents1799210000000 implements MigrationInterface {
  name = 'LiveAccountEvents1799210000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE FUNCTION "live_account_row_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', OLD."wallet_account_id"::text || ':' || TG_ARGV[0]);
        ELSE
          PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':' || TG_ARGV[0]);
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "live_account_rows_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', r."wallet_account_id"::text || ':' || TG_ARGV[0])
        FROM (SELECT DISTINCT "wallet_account_id" FROM "live_rows") r;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "live_address_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."id"::text || ':chain')
        FROM (
          SELECT NEW."wallet_account_id" AS "id"
          UNION SELECT d."wallet_account_id" FROM "btc_wallet_descriptor" d WHERE d."id" = NEW."descriptor_id"
          UNION SELECT r."wallet_account_id" FROM "btc_address_request" r
            WHERE r."blockchain" = NEW."blockchain" AND r."address" = NEW."address"
          UNION SELECT f."wallet_account_id" FROM "account_wallet_address" f
            WHERE f."blockchain" = NEW."blockchain" AND f."address" = NEW."address"
        ) a
        WHERE a."id" IS NOT NULL;
        RETURN NULL;
      END
    $$`);
    for (const fn of LIVE_FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${fn}"() FROM PUBLIC`);
    }

    const columns = LIVE_ADDRESS_COLUMNS.map((column) => `"${column}"`).join(', ');
    await queryRunner.query(
      `CREATE TRIGGER "live_address_update" AFTER UPDATE OF ${columns} ON "btc_watched_address"
       FOR EACH ROW WHEN (${distinct(LIVE_ADDRESS_COLUMNS)}) EXECUTE FUNCTION "live_address_changed"()`,
    );
    for (const trigger of LIVE_ROW_TRIGGERS) {
      const when = trigger.when ? ` WHEN (${trigger.when})` : '';
      await queryRunner.query(
        `CREATE TRIGGER "${trigger.name}" AFTER ${trigger.events} ON "${trigger.table}"
         FOR EACH ROW${when} EXECUTE FUNCTION "live_account_row_changed"('${trigger.kinds}')`,
      );
    }
    for (const trigger of LIVE_HISTORY_TRIGGERS) {
      await queryRunner.query(
        `CREATE TRIGGER "${trigger.name}" AFTER ${trigger.events} ON "wallet_history_entry"
         REFERENCING ${trigger.referencing}
         FOR EACH STATEMENT EXECUTE FUNCTION "live_account_rows_changed"('history')`,
      );
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const trigger of LIVE_HISTORY_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER IF EXISTS "${trigger.name}" ON "wallet_history_entry"`);
    }
    for (const trigger of LIVE_ROW_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER IF EXISTS "${trigger.name}" ON "${trigger.table}"`);
    }
    await queryRunner.query(`DROP TRIGGER IF EXISTS "live_address_update" ON "btc_watched_address"`);
    for (const fn of LIVE_FUNCTIONS) {
      await queryRunner.query(`DROP FUNCTION IF EXISTS "${fn}"()`);
    }
  }
}
