import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

const PAYMENT_TABLES = ['bitcoin_prepared_payment', 'btc_outgoing_transaction', 'spark_send_request'] as const;
const SYNCED_TABLES = ['dfx_swap_asset', 'dfx_swap_asset_state', 'wallet_history_swap_entry'] as const;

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
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_spark_send_request_payment"`);
    // Dropping a column drops its check and its grants with it.
    await queryRunner.query(`ALTER TABLE "dfx_transaction" DROP COLUMN "order_uid"`);
    for (const table of PAYMENT_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "swap"`);
    }
    for (const table of [...SYNCED_TABLES].reverse()) {
      await queryRunner.query(`DROP TABLE "${table}"`);
    }
  }
}
