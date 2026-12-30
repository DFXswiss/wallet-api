import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The live Waystone regtest path (feature `waystoneRegtest`, README.md "Waystone regtest experiment", "Live regtest
 * path"). wallet-api writes the requests of the accounts; only the sync service talks to the patched regtest node and
 * writes what it answered.
 *
 * - `waystone_live_address`: the one live address of an account, with its demo leaf and control block. wallet-api
 *   writes it; the sync service reads only its scriptPubKey (the UTXO scan).
 * - `waystone_faucet_request`: a request for regtest coins. wallet-api inserts it (queued); the sync service records
 *   the height of the node before it mines the payout (`attempt_height`), then the block of the payout (`block_hash`,
 *   still queued), then `paid` or `failed`; a retry finds a payout mined before in the blocks after that height, so a
 *   request is never paid twice.
 * - `waystone_prepare` and `waystone_prepare_input`: a prepared payment and the UTXOs it locks. wallet-api only.
 * - `waystone_payment`: a signed payment of a prepare, at most one per prepare. wallet-api inserts it (queued); the
 *   sync service records the height of the node before its first attempt (`attempt_height`), mines it and records
 *   `confirmed` or `rejected`; a later run finds a payment mined before in the blocks after that height.
 * - `waystone_utxo`: the unspent outputs of the live addresses, as the sync service last scanned them.
 * - `waystone_node_state`: one row, the state of the node at the last check of the sync service.
 *
 * Everything goes with its account. Nothing here is a payment of any network: the node is an isolated regtest node.
 */
export class WaystoneRegtest1799240000000 implements MigrationInterface {
  name = 'WaystoneRegtest1799240000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "waystone_live_address" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "key_type" text NOT NULL,
      "public_key" text NOT NULL,
      "address" text NOT NULL,
      "script_pubkey" text NOT NULL,
      "leaf_script" text NOT NULL,
      "control_block" text NOT NULL,
      "key_version" smallint NOT NULL,
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_waystone_live_address" PRIMARY KEY ("wallet_account_id"),
      CONSTRAINT "CHK_waystone_live_address_key_type" CHECK ("key_type" IN ('secp521r1', 'secp256k1+secp521r1'))
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "waystone_live_address" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT ("script_pubkey") ON "waystone_live_address" TO "${SYNC_ROLE}"`);

    await queryRunner.query(`CREATE TABLE "waystone_faucet_request" (
      "id" uuid NOT NULL,
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "address" text NOT NULL,
      "status" text NOT NULL DEFAULT 'queued',
      "txid" text NULL,
      "block_hash" text NULL,
      "height" integer NULL,
      "reason" text NULL,
      "attempt_height" integer NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_waystone_faucet_request" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_waystone_faucet_request_status" CHECK ("status" IN ('queued', 'paid', 'failed'))
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_waystone_faucet_request_created" ON "waystone_faucet_request" ("created_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_waystone_faucet_request_account" ON "waystone_faucet_request" ("wallet_account_id", "created_at")`,
    );
    await queryRunner.query(`GRANT SELECT ON "waystone_faucet_request" TO "${API_ROLE}"`);
    await queryRunner.query(
      `GRANT INSERT ("id", "wallet_account_id", "address") ON "waystone_faucet_request" TO "${API_ROLE}"`,
    );
    await queryRunner.query(
      `GRANT SELECT ("id", "address", "status", "block_hash", "attempt_height", "created_at") ON "waystone_faucet_request" TO "${SYNC_ROLE}"`,
    );
    await queryRunner.query(
      `GRANT UPDATE ("status", "txid", "block_hash", "height", "reason", "attempt_height", "updated_at") ON "waystone_faucet_request" TO "${SYNC_ROLE}"`,
    );

    await queryRunner.query(`CREATE TABLE "waystone_prepare" (
      "id" uuid NOT NULL,
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "unsigned_tx" text NOT NULL,
      "leaf_script" text NOT NULL,
      "control_block" text NOT NULL,
      "amount_sats" bigint NOT NULL,
      "fee_sats" bigint NOT NULL,
      "change_sats" bigint NOT NULL,
      "expires_at" timestamptz NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_waystone_prepare" PRIMARY KEY ("id")
    )`);
    await queryRunner.query(`CREATE TABLE "waystone_prepare_input" (
      "prepare_id" uuid NOT NULL REFERENCES "waystone_prepare" ("id") ON DELETE CASCADE,
      "input_index" integer NOT NULL,
      "txid" text NOT NULL,
      "vout" integer NOT NULL,
      "amount_sats" bigint NOT NULL,
      "script_pubkey" text NOT NULL,
      CONSTRAINT "PK_waystone_prepare_input" PRIMARY KEY ("prepare_id", "input_index")
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_waystone_prepare_input_outpoint" ON "waystone_prepare_input" ("txid", "vout")`,
    );
    await queryRunner.query(`GRANT SELECT, INSERT ON "waystone_prepare", "waystone_prepare_input" TO "${API_ROLE}"`);

    await queryRunner.query(`CREATE TABLE "waystone_payment" (
      "id" uuid NOT NULL,
      "prepare_id" uuid NOT NULL REFERENCES "waystone_prepare" ("id") ON DELETE CASCADE,
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "txid" text NOT NULL,
      "signed_tx" text NOT NULL,
      "status" text NOT NULL DEFAULT 'queued',
      "block_hash" text NULL,
      "height" integer NULL,
      "reason" text NULL,
      "attempt_height" integer NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_waystone_payment" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_waystone_payment_prepare" UNIQUE ("prepare_id"),
      CONSTRAINT "CHK_waystone_payment_status" CHECK ("status" IN ('queued', 'confirmed', 'rejected'))
    )`);
    await queryRunner.query(`GRANT SELECT ON "waystone_payment" TO "${API_ROLE}"`);
    await queryRunner.query(
      `GRANT INSERT ("id", "prepare_id", "wallet_account_id", "txid", "signed_tx") ON "waystone_payment" TO "${API_ROLE}"`,
    );
    await queryRunner.query(
      `GRANT SELECT ("id", "txid", "signed_tx", "status", "attempt_height", "created_at") ON "waystone_payment" TO "${SYNC_ROLE}"`,
    );
    await queryRunner.query(
      `GRANT UPDATE ("status", "block_hash", "height", "reason", "attempt_height", "updated_at") ON "waystone_payment" TO "${SYNC_ROLE}"`,
    );

    await queryRunner.query(`CREATE TABLE "waystone_utxo" (
      "txid" text NOT NULL,
      "vout" integer NOT NULL,
      "script_pubkey" text NOT NULL,
      "amount_sats" bigint NOT NULL,
      "height" integer NOT NULL,
      "coinbase" boolean NOT NULL,
      CONSTRAINT "PK_waystone_utxo" PRIMARY KEY ("txid", "vout")
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_waystone_utxo_script" ON "waystone_utxo" ("script_pubkey")`);
    await queryRunner.query(`GRANT SELECT ON "waystone_utxo" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "waystone_utxo" TO "${SYNC_ROLE}"`);

    await queryRunner.query(`CREATE TABLE "waystone_node_state" (
      "id" smallint NOT NULL DEFAULT 1,
      "status" text NOT NULL,
      "height" integer NULL,
      "reason" text NULL,
      "checked_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_waystone_node_state" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_waystone_node_state_one" CHECK ("id" = 1),
      CONSTRAINT "CHK_waystone_node_state_status" CHECK ("status" IN ('ok', 'unavailable'))
    )`);
    await queryRunner.query(`GRANT SELECT ON "waystone_node_state" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "waystone_node_state" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Only regtest play data of the experiment is lost.
    for (const table of [
      'waystone_node_state',
      'waystone_utxo',
      'waystone_payment',
      'waystone_prepare_input',
      'waystone_prepare',
      'waystone_faucet_request',
      'waystone_live_address',
    ]) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  }
}
