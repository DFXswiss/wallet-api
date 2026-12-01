import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** Tables the sync service fills completely; wallet-api reads them. */
const SYNCED_TABLES = [
  'btc_chain_tip',
  'btc_fee_estimate',
  'btc_block',
  'btc_transaction',
  'btc_address_transaction',
  'btc_utxo',
];

/**
 * Step 2 of docs/sync-migration-plan.md: the Bitcoin tables of 2.3, and `btc_block` (hash and time per height: the
 * header cache and the reference for reorg detection). Grants: the sync service writes the synced rows and the status
 * columns; wallet-api reads everything and writes only requests (descriptors, watched addresses).
 */
export class BitcoinSync1797000100000 implements MigrationInterface {
  name = 'BitcoinSync1797000100000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "btc_chain_tip" (
      "blockchain" text PRIMARY KEY,
      "height" integer NOT NULL,
      "hash" text NOT NULL,
      "node_height" integer NULL,
      "synced_at" timestamptz NOT NULL
    )`);
    await queryRunner.query(`CREATE TABLE "btc_fee_estimate" (
      "blockchain" text PRIMARY KEY,
      "estimates" jsonb NOT NULL,
      "synced_at" timestamptz NOT NULL
    )`);
    await queryRunner.query(`CREATE TABLE "btc_block" (
      "blockchain" text NOT NULL,
      "height" integer NOT NULL,
      "hash" text NOT NULL,
      "time" timestamptz NOT NULL,
      CONSTRAINT "PK_btc_block" PRIMARY KEY ("blockchain", "height")
    )`);
    await queryRunner.query(`CREATE TABLE "btc_wallet_descriptor" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "blockchain" text NOT NULL,
      "wallet_account_id" uuid NULL,
      "descriptor" text NOT NULL,
      "gap_limit" integer NULL CHECK ("gap_limit" BETWEEN 1 AND 1000),
      "next_receive_index" integer NOT NULL DEFAULT 0,
      "next_change_index" integer NOT NULL DEFAULT 0,
      "scanned_at" timestamptz NULL,
      "last_error" text NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_btc_wallet_descriptor" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_btc_wallet_descriptor" UNIQUE ("blockchain", "descriptor"),
      CONSTRAINT "FK_btc_wallet_descriptor_wallet_account" FOREIGN KEY ("wallet_account_id")
        REFERENCES "wallet_account"("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(`CREATE TABLE "btc_watched_address" (
      "blockchain" text NOT NULL,
      "address" text NOT NULL,
      "wallet_account_id" uuid NULL,
      "descriptor_id" uuid NULL,
      "chain" smallint NULL CHECK ("chain" IN (0, 1)),
      "derivation_index" integer NULL,
      "scripthash" text NULL,
      "first_requested_at" timestamptz NOT NULL DEFAULT now(),
      "last_requested_at" timestamptz NULL,
      "electrum_status" text NULL,
      "synced_at" timestamptz NULL,
      "synced_tip_height" integer NULL,
      "confirmed_balance" bigint NOT NULL DEFAULT 0,
      "unconfirmed_balance" bigint NOT NULL DEFAULT 0,
      "status" text NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'synced', 'error')),
      "last_error" text NULL,
      CONSTRAINT "PK_btc_watched_address" PRIMARY KEY ("blockchain", "address"),
      CONSTRAINT "FK_btc_watched_address_wallet_account" FOREIGN KEY ("wallet_account_id")
        REFERENCES "wallet_account"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_btc_watched_address_descriptor" FOREIGN KEY ("descriptor_id")
        REFERENCES "btc_wallet_descriptor"("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_watched_address_status" ON "btc_watched_address" ("blockchain", "status")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_watched_address_scripthash" ON "btc_watched_address" ("blockchain", "scripthash")`,
    );
    await queryRunner.query(
      'CREATE UNIQUE INDEX "UQ_btc_watched_address_derivation" ON "btc_watched_address" ' +
        '("descriptor_id", "chain", "derivation_index") WHERE "descriptor_id" IS NOT NULL',
    );
    await queryRunner.query(`CREATE TABLE "btc_transaction" (
      "blockchain" text NOT NULL,
      "txid" text NOT NULL,
      "raw_hex" text NOT NULL,
      "block_height" integer NULL,
      "block_hash" text NULL,
      "block_time" timestamptz NULL,
      "fee" bigint NULL,
      "vsize" integer NOT NULL,
      "status" text NOT NULL CHECK ("status" IN ('mempool', 'confirmed', 'dropped')),
      "synced_at" timestamptz NOT NULL,
      CONSTRAINT "PK_btc_transaction" PRIMARY KEY ("blockchain", "txid")
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_transaction_height" ON "btc_transaction" ("blockchain", "block_height")`,
    );
    await queryRunner.query(`CREATE TABLE "btc_address_transaction" (
      "blockchain" text NOT NULL,
      "address" text NOT NULL,
      "txid" text NOT NULL,
      "received" bigint NOT NULL,
      "sent" bigint NOT NULL,
      "block_height" integer NULL,
      "block_time" timestamptz NULL,
      CONSTRAINT "PK_btc_address_transaction" PRIMARY KEY ("blockchain", "address", "txid"),
      CONSTRAINT "FK_btc_address_transaction_address" FOREIGN KEY ("blockchain", "address")
        REFERENCES "btc_watched_address"("blockchain", "address") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_address_transaction_txid" ON "btc_address_transaction" ("blockchain", "txid")`,
    );
    await queryRunner.query(
      'CREATE INDEX "IDX_btc_address_transaction_height" ON "btc_address_transaction" ("blockchain", "block_height")',
    );
    await queryRunner.query(`CREATE TABLE "btc_utxo" (
      "blockchain" text NOT NULL,
      "txid" text NOT NULL,
      "vout" integer NOT NULL,
      "address" text NOT NULL,
      "value" bigint NOT NULL,
      "script" text NOT NULL,
      "block_height" integer NULL,
      "spent_by_txid" text NULL,
      "synced_at" timestamptz NOT NULL,
      CONSTRAINT "PK_btc_utxo" PRIMARY KEY ("blockchain", "txid", "vout"),
      CONSTRAINT "FK_btc_utxo_address" FOREIGN KEY ("blockchain", "address")
        REFERENCES "btc_watched_address"("blockchain", "address") ON DELETE CASCADE
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_btc_utxo_address" ON "btc_utxo" ("blockchain", "address")`);

    // The roles exist since SyncJobState; checked again, so a grant never fails on a missing role unnoticed.
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    for (const table of SYNCED_TABLES) {
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${SYNC_ROLE}"`);
      await queryRunner.query(`GRANT SELECT ON "${table}" TO "${API_ROLE}"`);
    }
    // Descriptors: wallet-api registers them; the sync service advances the derivation and reports errors.
    await queryRunner.query(`GRANT SELECT, INSERT ON "btc_wallet_descriptor" TO "${API_ROLE}"`);
    await queryRunner.query(
      `GRANT SELECT, UPDATE ("next_receive_index", "next_change_index", "scanned_at", "last_error") ` +
        `ON "btc_wallet_descriptor" TO "${SYNC_ROLE}"`,
    );
    // Watched addresses: wallet-api adds an address and marks it requested; the sync service derives and syncs.
    await queryRunner.query(
      `GRANT SELECT, INSERT ("blockchain", "address", "wallet_account_id", "first_requested_at", ` +
        `"last_requested_at"), UPDATE ("last_requested_at") ON "btc_watched_address" TO "${API_ROLE}"`,
    );
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "btc_watched_address" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [
      'btc_utxo',
      'btc_address_transaction',
      'btc_transaction',
      'btc_watched_address',
      'btc_wallet_descriptor',
      'btc_block',
      'btc_fee_estimate',
      'btc_chain_tip',
    ]) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  }
}
