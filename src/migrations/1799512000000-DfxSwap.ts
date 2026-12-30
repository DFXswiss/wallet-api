import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

const PAYMENT_TABLES = ['bitcoin_prepared_payment', 'btc_outgoing_transaction', 'spark_send_request'] as const;
const ASSET_TABLES = ['dfx_swap_asset', 'dfx_swap_asset_state'] as const;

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
 *
 * Grants: the sync service writes the two asset tables, the endpoints only read them; the endpoints write `swap` with
 * the payment. The grants of `bitcoin_prepared_payment` and `dfx_transaction` cover their new columns.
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
    for (const table of ASSET_TABLES) {
      await queryRunner.query(`GRANT SELECT ON "${table}" TO "${API_ROLE}"`);
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${SYNC_ROLE}"`);
    }
    for (const table of PAYMENT_TABLES) {
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "swap" jsonb NULL ` +
          `CONSTRAINT "CHK_${table}_swap" CHECK ("swap" IS NULL OR jsonb_typeof("swap") = 'object')`,
      );
    }
    for (const table of ['btc_outgoing_transaction', 'spark_send_request']) {
      await queryRunner.query(`GRANT INSERT ("swap") ON "${table}" TO "${API_ROLE}"`);
    }
    await queryRunner.query(
      `ALTER TABLE "dfx_transaction" ADD COLUMN "order_uid" text NULL ` +
        `CONSTRAINT "CHK_dfx_transaction_order_uid" CHECK (length("order_uid") BETWEEN 1 AND 64)`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "dfx_transaction" DROP COLUMN "order_uid"`);
    for (const table of PAYMENT_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "swap"`);
    }
    for (const table of ASSET_TABLES) {
      await queryRunner.query(`DROP TABLE "${table}"`);
    }
  }
}
