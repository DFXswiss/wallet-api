import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Submitted prepared payments are kept for good (docs/payment-lifecycle.md), so every row of
 * `bitcoin_prepared_payment` that is submitted has an `expires_at` in the past. The sweep of unsubmitted prepares past
 * their retention (`submitted_at IS NULL AND expires_at <= ...`, in every prepare under the spend lock) and the reads
 * of live prepares (`submitted_at IS NULL AND expires_at > now()`: the reserved inputs and the count of live prepares)
 * would scan all of them through `IDX_bitcoin_prepared_payment_expires`. This partial index holds only the unsubmitted
 * rows, which the sweep keeps bounded.
 */
export class PreparedPaymentUnsubmittedIndex1798460000000 implements MigrationInterface {
  name = 'PreparedPaymentUnsubmittedIndex1798460000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'CREATE INDEX "IDX_bitcoin_prepared_payment_unsubmitted_expires" ON "bitcoin_prepared_payment" ("expires_at") ' +
        'WHERE "submitted_at" IS NULL',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_bitcoin_prepared_payment_unsubmitted_expires"`);
  }
}
