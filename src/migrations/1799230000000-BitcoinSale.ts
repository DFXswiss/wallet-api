import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * A payment that pays a DFX sale (README.md, "Sales"): `sale` of `bitcoin_prepared_payment` and of
 * `btc_outgoing_transaction`, the DFX sale the wallet named when it prepared the payment (`{ currency, amount,
 * payoutAccount }`: the fiat currency, the quoted proceeds as a decimal string, and the payout account masked to its
 * country code and last four characters, or null). Set when it is prepared, copied when it is queued; a speed-up of such a
 * payment carries the same sale. Null: an ordinary payment. wallet-api writes it (column grant on the outbox; the
 * prepared payments are its own table); the sync service reads it for the merged history (table-level SELECT).
 */
export class BitcoinSale1799230000000 implements MigrationInterface {
  name = 'BitcoinSale1799230000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    for (const table of ['bitcoin_prepared_payment', 'btc_outgoing_transaction']) {
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "sale" jsonb NULL ` +
          `CONSTRAINT "CHK_${table}_sale" CHECK ("sale" IS NULL OR jsonb_typeof("sale") = 'object')`,
      );
    }
    await queryRunner.query(`GRANT INSERT ("sale") ON "btc_outgoing_transaction" TO "${API_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Dropping the columns drops their check and column grant.
    await queryRunner.query(`ALTER TABLE "btc_outgoing_transaction" DROP COLUMN IF EXISTS "sale"`);
    await queryRunner.query(`ALTER TABLE "bitcoin_prepared_payment" DROP COLUMN IF EXISTS "sale"`);
  }
}
