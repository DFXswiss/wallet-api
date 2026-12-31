import { MigrationInterface, QueryRunner } from 'typeorm';

/** `PREPARE_EXPIRES_AT` (src/bitcoin/bitcoin-limits.ts) as this migration writes it: the end of a live prepared payment. */
const NO_END = '9999-12-31T23:59:59.999Z';

/**
 * A prepared payment has no time limit (docs/payment-lifecycle.md). `bitcoin_prepared_payment.expires_at` is only the
 * end marker: a live row holds a fixed instant in the far future, an ended one the time of its end. The new column
 * `end_reason` names why an unsubmitted payment ended; it is null for a live row, and for one that ended without a
 * recorded cause. The unsubmitted payments that are live when the migration runs lose their end time, but for those the
 * provider of OpenCryptoPay broadcasts (`handover_until`, migration OpenCryptoPay1799552160000): they end with its quote.
 *
 * The partial index on (`wallet_account_id`, `expires_at`) finds the live payments of an account without reading its
 * submitted and ended ones: a live row's `expires_at` lies after every other one, and an account has at most 20 live
 * ones. Every prepare reads them (what it ends, the cap, the reserved coins).
 *
 * `btc_fee_estimate.relay_fee_rate` is the lowest fee rate (sat/vB) the node relays at all, read by the sync service
 * with the estimates (Electrum `blockchain.relayfee`), null when the server gave none. `relay_fee_synced_at` is when it
 * was read, null together with it. It is not `synced_at`: a sync service from before this migration (a rollback of its
 * image) renews `synced_at` and leaves the rate, which would then count as fresh for good. The sync service writes the
 * table and wallet-api reads it already (table grants of BitcoinSync1797000100000), so they need no grant of their own.
 *
 * A rollback of the wallet-api image needs `down()`, or its statement that times the live payments: the service before
 * this migration would otherwise keep their coins reserved and count them toward its cap for good (docs/sync-service.md,
 * "Rollback condition"). The sync service runs with and without the two relay columns.
 */
export class PreparedPaymentNoTimeLimit1799560000000 implements MigrationInterface {
  name = 'PreparedPaymentNoTimeLimit1799560000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "bitcoin_prepared_payment" ADD COLUMN "end_reason" text NULL ` +
        `CONSTRAINT "CHK_bitcoin_prepared_payment_end_reason" CHECK ("end_reason" IN ('released', 'superseded'))`,
    );
    await queryRunner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = '${NO_END}' ` +
        `WHERE "submitted_at" IS NULL AND "expires_at" > now() AND "handover_until" IS NULL`,
    );
    await queryRunner.query(
      'CREATE INDEX "IDX_bitcoin_prepared_payment_unsubmitted_account" ON "bitcoin_prepared_payment" ' +
        '("wallet_account_id", "expires_at") WHERE "submitted_at" IS NULL',
    );
    await queryRunner.query(
      `ALTER TABLE "btc_fee_estimate" ADD COLUMN "relay_fee_rate" double precision NULL ` +
        `CONSTRAINT "CHK_btc_fee_estimate_relay_fee_rate" CHECK ("relay_fee_rate" > 0), ` +
        `ADD COLUMN "relay_fee_synced_at" timestamptz NULL, ` +
        `ADD CONSTRAINT "CHK_btc_fee_estimate_relay_fee_synced" ` +
        `CHECK (("relay_fee_rate" IS NULL) = ("relay_fee_synced_at" IS NULL))`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The check that names both columns goes with them.
    await queryRunner.query(
      `ALTER TABLE "btc_fee_estimate" DROP COLUMN "relay_fee_synced_at", DROP COLUMN "relay_fee_rate"`,
    );
    await queryRunner.query(`DROP INDEX "IDX_bitcoin_prepared_payment_unsubmitted_account"`);
    // The service before this migration ends a prepared payment by its time only: a live one gets its 10 minutes.
    await queryRunner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() + interval '10 minutes' ` +
        `WHERE "submitted_at" IS NULL AND "expires_at" = '${NO_END}'`,
    );
    await queryRunner.query(`ALTER TABLE "bitcoin_prepared_payment" DROP COLUMN "end_reason"`);
  }
}
