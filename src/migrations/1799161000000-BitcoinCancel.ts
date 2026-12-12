import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/** The statuses of `btc_outgoing_transaction` before this migration. */
const STATUSES_BEFORE = ['queued', 'broadcast', 'rejected', 'failed', 'confirmed'];

/** The statuses with `replaced`: a payment whose cancelling replacement is in a block. */
export const OUTGOING_STATUSES_WITH_REPLACED = [...STATUSES_BEFORE, 'replaced'];

const statusCheck = (statuses: readonly string[]) =>
  `CHECK ("status" IN (${statuses.map((status) => `'${status}'`).join(', ')}))`;

/**
 * Cancelling an unconfirmed outgoing payment with a replacement (feature `bitcoinCancel`, README.md "Cancel a payment"):
 *
 * - `bitcoin_prepared_payment.replaces_txid` and `btc_outgoing_transaction.replaces_txid`: the txid of the account's
 *   payment a prepared replacement cancels, set when it is prepared and copied when it is queued (null: an ordinary
 *   payment). wallet-api writes it (column grant on the outbox; the prepared payments are its own table).
 * - The status `replaced` of `btc_outgoing_transaction`: the sync service sets it on a payment once its cancelling
 *   replacement is in a block, and sets it back to `broadcast` if a reorg takes that block away. It writes the status
 *   column already, so it needs no new grant.
 *
 * The status check was declared inline when the table was created, so PostgreSQL named it
 * `btc_outgoing_transaction_status_check`.
 */
export class BitcoinCancel1799161000000 implements MigrationInterface {
  name = 'BitcoinCancel1799161000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    for (const table of ['bitcoin_prepared_payment', 'btc_outgoing_transaction']) {
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "replaces_txid" text NULL ` +
          `CONSTRAINT "CHK_${table}_replaces_txid" CHECK ("replaces_txid" ~ '^[0-9a-f]{64}$')`,
      );
    }
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_outgoing_transaction_replaces" ON "btc_outgoing_transaction" ` +
        `("blockchain", "replaces_txid") WHERE "replaces_txid" IS NOT NULL`,
    );
    await queryRunner.query(`GRANT INSERT ("replaces_txid") ON "btc_outgoing_transaction" TO "${API_ROLE}"`);
    await queryRunner.query(
      `ALTER TABLE "btc_outgoing_transaction" DROP CONSTRAINT "btc_outgoing_transaction_status_check"`,
    );
    await queryRunner.query(
      `ALTER TABLE "btc_outgoing_transaction" ADD CONSTRAINT "btc_outgoing_transaction_status_check" ` +
        statusCheck(OUTGOING_STATUSES_WITH_REPLACED),
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // A replaced payment is final as rejected: its inputs were spent by the replacement.
    await queryRunner.query(
      `UPDATE "btc_outgoing_transaction" SET "status" = 'rejected', "last_error" = 'replaced' WHERE "status" = 'replaced'`,
    );
    await queryRunner.query(
      `ALTER TABLE "btc_outgoing_transaction" DROP CONSTRAINT "btc_outgoing_transaction_status_check"`,
    );
    await queryRunner.query(
      `ALTER TABLE "btc_outgoing_transaction" ADD CONSTRAINT "btc_outgoing_transaction_status_check" ` +
        statusCheck(STATUSES_BEFORE),
    );
    // Dropping the columns drops their index, check, and column grant.
    await queryRunner.query(`ALTER TABLE "btc_outgoing_transaction" DROP COLUMN IF EXISTS "replaces_txid"`);
    await queryRunner.query(`ALTER TABLE "bitcoin_prepared_payment" DROP COLUMN IF EXISTS "replaces_txid"`);
  }
}
