import { MigrationInterface, QueryRunner } from 'typeorm';
import { SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { OPEN_CRYPTO_PAY_TABLE } from './1799552160000-OpenCryptoPay';

const EVM_TABLES = ['evm_prepared_payment', 'evm_outgoing_transaction'] as const;
/** What the sync service writes of a hand-over; the endpoints write the other new columns with the row. */
export const OPEN_CRYPTO_PAY_EVM_SYNC_UPDATE = [
  'handover_sent_at',
  'handover_attempts',
  'handover_attempt_at',
  'handover_unseen_since',
] as const;

/**
 * OpenCryptoPay payments on the EVM networks (feature `openCryptoPay`, README.md "OpenCryptoPay").
 *
 * `evm_prepared_payment` and `evm_outgoing_transaction` get, as the Bitcoin tables did with
 * `1799552160000-OpenCryptoPay`:
 *
 * - `open_crypto_pay_id`: the payment (`open_crypto_pay_payment`) they pay. Null for every other payment, and for the
 *   cancellation that takes the nonce of such a payment back.
 * - `handover_until`: set for the transaction the provider broadcasts, the time until which it may be handed over. The
 *   broadcaster never sends such a row (`EvmPaymentSyncStore.takeQueued`). Only a payment itself has it, never a speed-up
 *   or a cancellation (`kind`, and `version` 0 in the outbox).
 *
 * `evm_outgoing_transaction` gets also:
 *
 * - `handover_sent_at`: when the transaction was last handed over; written before the request, so null means that the
 *   provider never had it.
 * - `handover_attempts`: how often it was handed over.
 * - `handover_attempt_at`: when it is due to be handed over; null once its outcome is known.
 * - `handover_unseen_since`: of one the provider accepted (`broadcast`) that is in no block: since when every look of
 *   the follower found it at no node; null while one shows it, and before the first look. From it the nonce may be
 *   taken back earlier (`evmRecoverableAtSql`).
 *
 * The endpoints write `open_crypto_pay_id` and `handover_until` with the row (they may insert every column of both
 * tables); the sync service updates the four of the hand-over. Every check allows null explicitly. The purge of old
 * payments leaves the rows in place (ON DELETE SET NULL).
 */
export class OpenCryptoPayEvm1799583000000 implements MigrationInterface {
  name = 'OpenCryptoPayEvm1799583000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    for (const table of EVM_TABLES) {
      const own = table === 'evm_prepared_payment' ? `"kind" = 'payment'` : `"version" = 0`;
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "open_crypto_pay_id" uuid NULL ` +
          `CONSTRAINT "FK_${table}_open_crypto_pay" REFERENCES "${OPEN_CRYPTO_PAY_TABLE}"("id") ON DELETE SET NULL`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "handover_until" timestamptz NULL ` +
          `CONSTRAINT "CHK_${table}_handover_until" CHECK ("handover_until" IS NULL OR ${own})`,
      );
      await queryRunner.query(
        `CREATE INDEX "IDX_${table}_open_crypto_pay" ON "${table}" ("open_crypto_pay_id") ` +
          `WHERE "open_crypto_pay_id" IS NOT NULL`,
      );
    }
    await queryRunner.query(
      `ALTER TABLE "evm_outgoing_transaction"
         ADD COLUMN "handover_sent_at" timestamptz NULL CONSTRAINT "CHK_evm_outgoing_transaction_handover_sent_at"
           CHECK ("handover_sent_at" IS NULL OR "handover_until" IS NOT NULL),
         ADD COLUMN "handover_attempts" integer NOT NULL DEFAULT 0 CHECK ("handover_attempts" >= 0),
         ADD COLUMN "handover_attempt_at" timestamptz NULL CONSTRAINT "CHK_evm_outgoing_transaction_handover_attempt_at"
           CHECK ("handover_attempt_at" IS NULL OR "handover_until" IS NOT NULL),
         ADD COLUMN "handover_unseen_since" timestamptz NULL
           CONSTRAINT "CHK_evm_outgoing_transaction_handover_unseen_since"
           CHECK ("handover_unseen_since" IS NULL OR "handover_until" IS NOT NULL)`,
    );
    // The sync service takes the transactions to hand over, and ends those whose quote ran out before.
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_outgoing_transaction_handover" ON "evm_outgoing_transaction" ("handover_attempt_at")
       WHERE "handover_until" IS NOT NULL AND "status" = 'queued'`,
    );
    await queryRunner.query(
      `GRANT UPDATE (${OPEN_CRYPTO_PAY_EVM_SYNC_UPDATE.map((column) => `"${column}"`).join(', ')}) ` +
        `ON "evm_outgoing_transaction" TO "${SYNC_ROLE}"`,
    );
  }

  /**
   * Refused for good once a transaction was handed to the provider, whatever its status: without `handover_until` the
   * broadcaster would send it, a `queued` one at once and any other one after a reorganization that takes its block
   * back. Only a `rejected` one the provider never had (`handover_sent_at` null) can never come back: nobody has it.
   */
  async down(queryRunner: QueryRunner): Promise<void> {
    // Before the look, so no payment is submitted between it and the end of the transaction.
    await queryRunner.query(`LOCK TABLE "evm_outgoing_transaction", "evm_prepared_payment" IN ACCESS EXCLUSIVE MODE`);
    const [{ standing }] = await queryRunner.query(
      `SELECT count(*)::int AS "standing" FROM "evm_outgoing_transaction"
       WHERE "handover_until" IS NOT NULL AND NOT ("status" = 'rejected' AND "handover_sent_at" IS NULL)`,
    );
    if (standing > 0) {
      throw new Error(
        `OpenCryptoPay on the EVM networks cannot be removed: wallet-api could broadcast ${standing} payment(s) of the provider again`,
      );
    }
    // A prepared one that is not submitted moved nothing; it must not become an ordinary payment this service broadcasts.
    await queryRunner.query(
      `UPDATE "evm_prepared_payment" SET "expires_at" = now()
       WHERE "handover_until" IS NOT NULL AND "submitted_at" IS NULL AND "expires_at" > now()`,
    );
    // Dropping a column drops its checks, its index and its grant with it.
    for (const column of OPEN_CRYPTO_PAY_EVM_SYNC_UPDATE) {
      await queryRunner.query(`ALTER TABLE "evm_outgoing_transaction" DROP COLUMN IF EXISTS "${column}"`);
    }
    for (const table of EVM_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "handover_until"`);
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "open_crypto_pay_id"`);
    }
  }
}
