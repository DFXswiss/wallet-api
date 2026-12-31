import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The account data of the EVM networks (docs/evm-foundation.md, section 6). Written only while the wallet family `evm`
 * is on, by the sync service; only `evm_account_address` is written by wallet-api.
 *
 * - `evm_account_address`: the one address of an account, and when its wallet last asked for it. Goes with the account.
 * - `evm_address`: how far one address of one network is read. `synced_height` is the block everything is known up to,
 *   `native_height` the block up to which the ledger explained the native balance. `history_height` is the block the old
 *   history was read back to; `history_scan_at` is the version of the registry a running scan reads and
 *   `history_registry_at` the one the finished history covers.
 * - `evm_balance`: what the chain says an address holds. `unexplained` is what the ledger does not account for, first
 *   seen at `unexplained_height`; null when the two agree or the history is not complete. A token without a balance and
 *   without a difference has no row.
 * - `evm_transaction`: a transaction with its receipt. After a reorg it is in no block (`height` null) until found again;
 *   so long `moved` holds the addresses whose transfers the reorg removed, because another address may have paid it.
 * - `evm_transfer`: the ledger. The primary key makes every write idempotent: a transfer has the same `id` from every
 *   source.
 *
 * Token columns are foreign keys to `wallet_asset`: an asset that is not in the registry cannot be stored.
 *
 * The addresses stored in `passkey_address` before are taken over where they look like one; any other text is left out.
 */
export const EVM_ACCOUNT_CHAIN_TABLES = ['evm_address', 'evm_balance', 'evm_transaction', 'evm_transfer'] as const;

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
      "last_requested_at" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_evm_account_address" ON "evm_account_address" ("address")`);
    await queryRunner.query(`CREATE TABLE "evm_address" (
      ${NETWORK_ID},
      ${address('address')},
      "nonce" bigint CHECK ("nonce" >= 0),
      ${height('synced_height', true)},
      "synced_at" timestamptz,
      ${height('native_height', true)},
      "due_at" timestamptz,
      ${height('history_height', true)},
      "history_scan_at" timestamptz,
      "history_done_at" timestamptz,
      "history_registry_at" timestamptz,
      "last_error" text,
      "failed_attempts" integer NOT NULL DEFAULT 0 CHECK ("failed_attempts" >= 0),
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

    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`GRANT SELECT, INSERT ON "evm_account_address" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT UPDATE ("last_requested_at") ON "evm_account_address" TO "${API_ROLE}"`);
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
  }
}
