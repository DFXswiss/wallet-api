import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** Columns wallet-api writes when `submit` queues a signed transaction. */
export const OUTGOING_API_COLUMNS = [
  'blockchain',
  'txid',
  'prepare_id',
  'wallet_account_id',
  'raw_hex',
  'inputs',
  'amount',
  'fee',
  'destination',
];

/** Columns the broadcaster of the sync service writes: the status of a queued transaction. */
export const OUTGOING_SYNC_COLUMNS = [
  'status',
  'attempts',
  'next_attempt_at',
  'last_error',
  'broadcast_at',
  'confirmed_at',
  'block_height',
  'updated_at',
];

const list = (columns: readonly string[]) => columns.map((column) => `"${column}"`).join(', ');

/**
 * Step 6 of docs/sync-migration-plan.md: `btc_outgoing_transaction`, the outbox of signed Bitcoin transactions.
 * `submit` (wallet-api) inserts a row in the status `queued`; only the broadcaster of the sync service sends it, over
 * Electrum, and writes the status columns. The inputs of a `queued` or `broadcast` row stay reserved for `prepare`.
 */
export class BitcoinOutgoing1797000600000 implements MigrationInterface {
  name = 'BitcoinOutgoing1797000600000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "btc_outgoing_transaction" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "blockchain" text NOT NULL,
      "txid" text NOT NULL,
      "prepare_id" uuid NULL,
      "wallet_account_id" uuid NOT NULL,
      "raw_hex" text NOT NULL,
      "inputs" jsonb NOT NULL,
      "amount" bigint NOT NULL,
      "fee" bigint NOT NULL,
      "destination" text NOT NULL,
      "status" text NOT NULL DEFAULT 'queued'
        CHECK ("status" IN ('queued', 'broadcast', 'rejected', 'failed', 'confirmed')),
      "attempts" integer NOT NULL DEFAULT 0,
      "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
      "last_error" text NULL,
      "broadcast_at" timestamptz NULL,
      "confirmed_at" timestamptz NULL,
      "block_height" integer NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_btc_outgoing_transaction" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_btc_outgoing_transaction_txid" UNIQUE ("blockchain", "txid"),
      CONSTRAINT "CHK_btc_outgoing_transaction_txid" CHECK ("txid" ~ '^[0-9a-f]{64}$'),
      CONSTRAINT "CHK_btc_outgoing_transaction_raw_hex" CHECK ("raw_hex" ~ '^([0-9a-f]{2})+$'),
      CONSTRAINT "FK_btc_outgoing_transaction_prepare" FOREIGN KEY ("prepare_id")
        REFERENCES "bitcoin_prepared_payment"("id") ON DELETE SET NULL,
      CONSTRAINT "FK_btc_outgoing_transaction_wallet_account" FOREIGN KEY ("wallet_account_id")
        REFERENCES "wallet_account"("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      'CREATE INDEX "IDX_btc_outgoing_transaction_due" ON "btc_outgoing_transaction" ' +
        `("blockchain", "next_attempt_at") WHERE "status" IN ('queued', 'broadcast')`,
    );
    await queryRunner.query(
      'CREATE INDEX "IDX_btc_outgoing_transaction_account" ON "btc_outgoing_transaction" ' +
        '("wallet_account_id", "blockchain", "created_at")',
    );
    await queryRunner.query(
      'CREATE UNIQUE INDEX "UQ_btc_outgoing_transaction_prepare" ON "btc_outgoing_transaction" ("prepare_id") ' +
        'WHERE "prepare_id" IS NOT NULL',
    );

    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(
      `GRANT SELECT, INSERT (${list(OUTGOING_API_COLUMNS)}) ON "btc_outgoing_transaction" TO "${API_ROLE}"`,
    );
    await queryRunner.query(
      `GRANT SELECT, UPDATE (${list(OUTGOING_SYNC_COLUMNS)}) ON "btc_outgoing_transaction" TO "${SYNC_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "btc_outgoing_transaction"`);
  }
}
