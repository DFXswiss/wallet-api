import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Fee rates below 1 sat/vB and between whole sat/vB (0.1 sat/vB steps, the relay minimum of Bitcoin Core since 29.1):
 * `bitcoin_prepared_payment.fee_rate` was an integer and holds the rate of a payment or of a cancelling replacement,
 * so it becomes `double precision`. Its check (`fee_rate` > 0) stays. Down rounds a fraction up, so a stored rate never
 * claims less than the payment pays.
 */
export class FractionalFeeRate1799170000000 implements MigrationInterface {
  name = 'FractionalFeeRate1799170000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "bitcoin_prepared_payment" ALTER COLUMN "fee_rate" TYPE double precision`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "bitcoin_prepared_payment" ALTER COLUMN "fee_rate" TYPE integer USING ceil("fee_rate")::integer`,
    );
  }
}
