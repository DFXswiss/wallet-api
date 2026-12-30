import { MigrationInterface, QueryRunner } from 'typeorm';

/** `PREPARE_EXPIRES_AT` (src/bitcoin/bitcoin-limits.ts) as this migration writes it: the end of a live prepared payment. */
const NO_END = '9999-12-31T23:59:59.999Z';

/**
 * A prepared payment has no time limit (docs/payment-lifecycle.md). `bitcoin_prepared_payment.expires_at` is only the
 * end marker: a live row holds a fixed instant in the far future, an ended one the time of its end. The new column
 * `end_reason` names why an unsubmitted payment ended; it is null for a live row, and for one that ended without a
 * recorded cause. The unsubmitted payments that are live when the migration runs lose their end time.
 *
 * `btc_fee_estimate.relay_fee_rate` is the lowest fee rate (sat/vB) the node relays at all, read by the sync service
 * with the estimates (Electrum `blockchain.relayfee`), null when the server gave none. The sync service writes the
 * table and wallet-api reads it already (table grants of BitcoinSync1797000100000), so it needs no grant of its own.
 */
export class PreparedPaymentNoTimeLimit1799540000000 implements MigrationInterface {
  name = 'PreparedPaymentNoTimeLimit1799540000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "bitcoin_prepared_payment" ADD COLUMN "end_reason" text NULL ` +
        `CONSTRAINT "CHK_bitcoin_prepared_payment_end_reason" CHECK ("end_reason" IN ('released', 'superseded'))`,
    );
    await queryRunner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = '${NO_END}' ` +
        `WHERE "submitted_at" IS NULL AND "expires_at" > now()`,
    );
    await queryRunner.query(
      `ALTER TABLE "btc_fee_estimate" ADD COLUMN "relay_fee_rate" double precision NULL ` +
        `CONSTRAINT "CHK_btc_fee_estimate_relay_fee_rate" CHECK ("relay_fee_rate" > 0)`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "btc_fee_estimate" DROP COLUMN "relay_fee_rate"`);
    // The service before this migration ends a prepared payment by its time only: a live one gets its 10 minutes.
    await queryRunner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() + interval '10 minutes' ` +
        `WHERE "submitted_at" IS NULL AND "expires_at" = '${NO_END}'`,
    );
    await queryRunner.query(`ALTER TABLE "bitcoin_prepared_payment" DROP COLUMN "end_reason"`);
  }
}
