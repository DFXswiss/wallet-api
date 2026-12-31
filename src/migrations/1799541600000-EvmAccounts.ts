import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/**
 * The account data of the EVM networks (docs/evm-foundation.md, section 6). Written only while the wallet family `evm`
 * is on, by the sync service; only `evm_account_address` is written by wallet-api.
 *
 * - `evm_account_address`: the one address of an account; `last_requested_at` is when its wallet was last open,
 *   `asked_at` when the user last opened or reloaded it. Goes with the account.
 * - `evm_address`: how far one address of one network is read. `synced_height` is the block everything is known up to,
 *   `nonce_height` the block up to which every transaction the address sent is known or its nonce was compared (it and
 *   `nonce` stay while the chain counts a payment that is not found), `explained_height` the block up to which the ledger
 *   explained every balance. `asked_at` is the newest request of a user that was taken up; `index_due` lets the next read
 *   ask the provider's transfer index. `history_height` is the block the old history was read back to and `history_from`
 *   where it ends (null: at the first block); `history_scan_at` is the version of the registry a running scan reads and
 *   `history_registry_at` the one the finished history covers. `history_done_at` is set only once the balances and the
 *   nonce were compared with what was read. `incomplete_reads` counts the reads in a row that could not read every token
 *   or lacked a payment the nonce counts: while it is not 0 the data is not complete, and the address stays due while its
 *   wallet is open.
 * - `evm_balance`: what the chain says an address holds. `unexplained` is what the ledger does not account for, first
 *   seen at `unexplained_height`; null when the two agree or the history is not complete. A token without a balance and
 *   without a difference has no row.
 * - `evm_transaction`: a transaction with its receipt. After a reorg it is in no block (`height` null) until found again;
 *   so long `moved` holds the addresses whose transfers the reorg removed, because another address may have paid it.
 *   `fee_known` is false when `fee` and `l1_fee` lack the operator fee of an old block nobody can read anymore.
 * - `evm_transfer`: the ledger. The primary key makes every write idempotent: a transfer has the same `id` from every
 *   source.
 *
 * Token columns are foreign keys to `wallet_asset`: an asset that is not in the registry cannot be stored.
 *
 * The addresses stored in `passkey_address` before are taken over where they look like one; any other text is left out.
 *
 * A write that changes what the wallet shows of an address tells every account that has it, as the live account events
 * of `1799210000000-LiveAccountEvents` do: `NOTIFY wallet_account_changed, '<account id>:chain'` in the transaction of
 * the write. What a sync only notes (heights, times, the same balance again) tells nobody.
 */
export const EVM_ACCOUNT_CHAIN_TABLES = ['evm_address', 'evm_balance', 'evm_transaction', 'evm_transfer'] as const;

/** Whether one of these goes from null to a value or back. */
const turns = (...columns: string[]) =>
  columns.map((column) => `(OLD."${column}" IS NULL) <> (NEW."${column}" IS NULL)`).join(' OR ');

/**
 * The triggers of the live account events. The transfers come in statements of thousands of rows (an old history, a
 * reorg), so they have statement triggers, one per event because of the transition table.
 */
export const EVM_LIVE_TRIGGERS: readonly { name: string; table: string; sql: string }[] = [
  {
    // The first sync, a history that is complete or read again, and a token that cannot be read or can again.
    name: 'evm_live_address_update',
    table: 'evm_address',
    sql: `AFTER UPDATE OF "synced_height", "history_done_at", "incomplete_reads" ON "evm_address" FOR EACH ROW
      WHEN (${turns('synced_height', 'history_done_at')}
        OR (OLD."incomplete_reads" = 0) <> (NEW."incomplete_reads" = 0)) EXECUTE FUNCTION "evm_live_row_changed"()`,
  },
  {
    name: 'evm_live_balance_insert',
    table: 'evm_balance',
    sql: `AFTER INSERT OR DELETE ON "evm_balance" FOR EACH ROW EXECUTE FUNCTION "evm_live_row_changed"()`,
  },
  {
    name: 'evm_live_balance_update',
    table: 'evm_balance',
    sql: `AFTER UPDATE ON "evm_balance" FOR EACH ROW
      WHEN (OLD."amount" <> NEW."amount" OR ${turns('unexplained')}) EXECUTE FUNCTION "evm_live_row_changed"()`,
  },
  ...(['INSERT', 'UPDATE', 'DELETE'] as const).map((event) => ({
    name: `evm_live_transfer_${event.toLowerCase()}`,
    table: 'evm_transfer',
    sql: `AFTER ${event} ON "evm_transfer"
      REFERENCING ${event === 'DELETE' ? 'OLD' : 'NEW'} TABLE AS "live_rows"
      FOR EACH STATEMENT EXECUTE FUNCTION "evm_live_rows_changed"()`,
  })),
  {
    // In a block, in none after a reorg, in one again. A new one comes with its transfers, which tell it.
    name: 'evm_live_transaction_update',
    table: 'evm_transaction',
    sql: `AFTER UPDATE ON "evm_transaction" FOR EACH ROW
      WHEN (OLD."height" IS DISTINCT FROM NEW."height" OR OLD."success" <> NEW."success"
        OR OLD."fee_known" <> NEW."fee_known")
      EXECUTE FUNCTION "evm_live_transaction_changed"()`,
  },
  {
    // A reorg took it out of its block, and no node knows it anymore. Its transfers went before, so nothing else tells it.
    name: 'evm_live_transaction_delete',
    table: 'evm_transaction',
    sql: `AFTER DELETE ON "evm_transaction" FOR EACH ROW
      WHEN (OLD."height" IS NULL) EXECUTE FUNCTION "evm_live_transaction_changed"()`,
  },
];

export const EVM_LIVE_FUNCTIONS = ['evm_live_row_changed', 'evm_live_rows_changed', 'evm_live_transaction_changed'];

/** Tells the accounts whose address is among these. */
const tellAccounts = (
  addresses: string,
) => `PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."wallet_account_id"::text || ':chain')
        FROM "evm_account_address" a WHERE a."address" ${addresses};
        RETURN NULL;`;

const liveFunction = (name: string, body: string) =>
  `CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END $$`;

const address = (column: string, nullable = false) =>
  `"${column}" text ${nullable ? '' : 'NOT NULL '}CHECK ("${column}" ~ '^0x[0-9a-f]{40}$')`;
const hash = (nullable: boolean) => `"hash" text ${nullable ? '' : 'NOT NULL '}CHECK ("hash" ~ '^0x[0-9a-f]{64}$')`;
const height = (column: string, nullable = false) =>
  `"${column}" bigint ${nullable ? '' : 'NOT NULL '}CHECK ("${column}" >= 0)`;
const NETWORK_ID = `"network_id" text NOT NULL CHECK ("network_id" ~ '^[A-Za-z0-9]{1,64}$')`;
const quoted = (names: readonly string[]) => names.map((name) => `"${name}"`).join(', ');

export class EvmAccounts1799541600000 implements MigrationInterface {
  name = 'EvmAccounts1799541600000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "evm_account_address" (
      "wallet_account_id" uuid PRIMARY KEY REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      ${address('address')},
      "last_requested_at" timestamptz NOT NULL DEFAULT now(),
      "asked_at" timestamptz
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_evm_account_address" ON "evm_account_address" ("address")`);
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_account_address_asked" ON "evm_account_address" ("asked_at") WHERE "asked_at" IS NOT NULL`,
    );
    await queryRunner.query(`CREATE TABLE "evm_address" (
      ${NETWORK_ID},
      ${address('address')},
      "nonce" bigint CHECK ("nonce" >= 0),
      ${height('synced_height', true)},
      "synced_at" timestamptz,
      ${height('nonce_height', true)},
      ${height('explained_height', true)},
      "due_at" timestamptz,
      "asked_at" timestamptz,
      "index_due" boolean NOT NULL DEFAULT false,
      ${height('history_height', true)},
      ${height('history_from', true)},
      "history_scan_at" timestamptz,
      "history_done_at" timestamptz,
      "history_registry_at" timestamptz,
      "last_error" text,
      "failed_attempts" integer NOT NULL DEFAULT 0 CHECK ("failed_attempts" >= 0),
      "incomplete_reads" integer NOT NULL DEFAULT 0 CHECK ("incomplete_reads" >= 0),
      PRIMARY KEY ("network_id", "address")
    )`);
    // Partial, so the write of `synced_height` that every address gets after each head touches no index.
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_address_due" ON "evm_address" ("network_id", "due_at") WHERE "due_at" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_address_history" ON "evm_address" ("network_id", "address")
       WHERE "history_done_at" IS NULL`,
    );
    const owner = `FOREIGN KEY ("network_id", "address") REFERENCES "evm_address" ("network_id", "address") ON DELETE CASCADE`;
    await queryRunner.query(`CREATE TABLE "evm_balance" (
      ${NETWORK_ID},
      ${address('address')},
      "asset_id" text NOT NULL REFERENCES "wallet_asset" ("id"),
      "amount" numeric(78,0) NOT NULL CHECK ("amount" >= 0),
      ${height('height')},
      "unexplained" numeric(79,0) CHECK ("unexplained" <> 0),
      ${height('unexplained_height', true)},
      "unexplained_since" timestamptz,
      PRIMARY KEY ("network_id", "address", "asset_id"),
      ${owner},
      CONSTRAINT "CHK_evm_balance_unexplained" CHECK (
        ("unexplained" IS NULL) = ("unexplained_height" IS NULL)
        AND ("unexplained" IS NULL) = ("unexplained_since" IS NULL)
      )
    )`);
    await queryRunner.query(`CREATE TABLE "evm_transaction" (
      ${NETWORK_ID},
      ${hash(false)},
      ${height('height', true)},
      "block_time" timestamptz,
      ${address('from')},
      ${address('to', true)},
      "success" boolean NOT NULL,
      "fee" numeric(78,0) NOT NULL CHECK ("fee" >= 0),
      "l1_fee" numeric(78,0) NOT NULL CHECK ("l1_fee" >= 0 AND "l1_fee" <= "fee"),
      "fee_known" boolean NOT NULL DEFAULT true,
      "moved" text[],
      PRIMARY KEY ("network_id", "hash"),
      CONSTRAINT "CHK_evm_transaction_block" CHECK (("height" IS NULL) = ("block_time" IS NULL)),
      CONSTRAINT "CHK_evm_transaction_moved" CHECK ("height" IS NULL OR "moved" IS NULL)
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_evm_transaction_height" ON "evm_transaction" ("network_id", "height")`);
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_transaction_no_block" ON "evm_transaction" ("network_id", "from") WHERE "height" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_transaction_moved" ON "evm_transaction" USING gin ("moved") WHERE "height" IS NULL`,
    );
    await queryRunner.query(`CREATE TABLE "evm_transfer" (
      ${NETWORK_ID},
      ${address('address')},
      "id" text NOT NULL CHECK (char_length("id") BETWEEN 1 AND 256),
      ${hash(true)},
      "asset_id" text NOT NULL REFERENCES "wallet_asset" ("id"),
      "kind" text NOT NULL CHECK ("kind" IN ('native', 'internal', 'token', 'fee', 'adjustment')),
      "amount" numeric(79,0) NOT NULL,
      ${address('counterparty', true)},
      ${height('height')},
      "block_time" timestamptz NOT NULL,
      PRIMARY KEY ("network_id", "address", "id"),
      ${owner},
      CONSTRAINT "CHK_evm_transfer_hash" CHECK (("hash" IS NULL) = ("kind" = 'adjustment'))
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_transfer_time" ON "evm_transfer" ("network_id", "address", "block_time" DESC, "id")`,
    );
    // Holds the amounts, so the sum of an address with very many transfers reads this index alone.
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_transfer_asset" ON "evm_transfer" ("network_id", "address", "asset_id") INCLUDE ("amount")`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_evm_transfer_height" ON "evm_transfer" ("network_id", "height")`);
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_transfer_adjustment" ON "evm_transfer" ("network_id", "address")
       WHERE "kind" = 'adjustment'`,
    );
    await queryRunner.query(`INSERT INTO "evm_account_address" ("wallet_account_id", "address", "last_requested_at")
      SELECT "wallet_account_id", lower("address"), to_timestamp(0) FROM "passkey_address"
      WHERE "chain" = 'ethereum' AND "address" ~ '^0x[0-9a-fA-F]{40}$'`);

    await queryRunner.query(
      liveFunction(
        'evm_live_row_changed',
        `IF TG_OP = 'DELETE' THEN ${tellAccounts('= OLD."address"')} END IF; ${tellAccounts('= NEW."address"')}`,
      ),
    );
    await queryRunner.query(
      liveFunction('evm_live_rows_changed', tellAccounts('IN (SELECT DISTINCT r."address" FROM "live_rows" r)')),
    );
    // `from` never changes; after a delete every column of NEW is null.
    await queryRunner.query(
      liveFunction(
        'evm_live_transaction_changed',
        tellAccounts(`= ANY (OLD."from" || coalesce(OLD."moved", '{}') || coalesce(NEW."moved", '{}'))`),
      ),
    );
    for (const name of EVM_LIVE_FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${name}"() FROM PUBLIC`);
    }
    for (const { name, sql } of EVM_LIVE_TRIGGERS) {
      await queryRunner.query(`CREATE TRIGGER "${name}" ${sql}`);
    }

    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`GRANT SELECT, INSERT ON "evm_account_address" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT UPDATE ("last_requested_at", "asked_at") ON "evm_account_address" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT ON ${quoted(EVM_ACCOUNT_CHAIN_TABLES)} TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT ON "evm_account_address" TO "${SYNC_ROLE}"`);
    await queryRunner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${quoted(EVM_ACCOUNT_CHAIN_TABLES)} TO "${SYNC_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The chain data is read again after the next `up`; `passkey_address` keeps the addresses.
    await queryRunner.query(`DROP TABLE "evm_transfer", "evm_transaction", "evm_balance", "evm_address"`);
    await queryRunner.query(`DROP TABLE "evm_account_address"`);
    // The triggers went with their tables.
    for (const name of EVM_LIVE_FUNCTIONS) {
      await queryRunner.query(`DROP FUNCTION "${name}"()`);
    }
  }
}
