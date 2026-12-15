import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/** The kinds of a replacement (`replaces_txid` set): a cancellation or a speed-up of the payment. */
export const REPLACEMENT_KINDS = ['cancel', 'speedUp'];

const TABLES = ['bitcoin_prepared_payment', 'btc_outgoing_transaction'];

/**
 * Speeding up an unconfirmed transaction (feature `bitcoinSpeedUp`, README.md "Speed up a transaction"), on top of the
 * replacements of `BitcoinCancel1799161000000`:
 *
 * - `replacement_kind` of `bitcoin_prepared_payment` and `btc_outgoing_transaction`: `cancel` or `speedUp` for a row
 *   with `replaces_txid` (the payment it replaces); null on an ordinary payment. A replacement without it (written
 *   before this migration, or by an API container of the earlier image during the rollout) is a cancellation: the code
 *   reads `COALESCE("replacement_kind", 'cancel')`, so no row needs to be rewritten and an earlier container keeps
 *   working.
 * - `parent_txid` of both tables: the unconfirmed incoming transaction whose outputs a child spends to pay for it
 *   (child pays for parent); null otherwise.
 *
 * wallet-api writes both columns (column grants on the outbox; the prepared payments are its own table), the sync
 * service only reads them (it reads every column of the outbox already).
 */
export class BitcoinSpeedUp1799220000000 implements MigrationInterface {
  name = 'BitcoinSpeedUp1799220000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    // Each check allows null explicitly: a check that evaluates to false refuses the row, and `NULL IN (...) AND false`
    // is false, so without `IS NULL OR` every ordinary payment (or every cancellation) would be refused.
    for (const table of TABLES) {
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "replacement_kind" text NULL ` +
          `CONSTRAINT "CHK_${table}_replacement_kind" CHECK ("replacement_kind" IS NULL OR ("replacement_kind" IN ` +
          `(${REPLACEMENT_KINDS.map((kind) => `'${kind}'`).join(', ')}) AND "replaces_txid" IS NOT NULL))`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "parent_txid" text NULL ` +
          `CONSTRAINT "CHK_${table}_parent_txid" CHECK ("parent_txid" IS NULL OR ` +
          `("parent_txid" ~ '^[0-9a-f]{64}$' AND "replaces_txid" IS NULL))`,
      );
    }
    await queryRunner.query(
      `GRANT INSERT ("replacement_kind", "parent_txid") ON "btc_outgoing_transaction" TO "${API_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // A speed-up stays a replacement of its payment (`replaces_txid`) and then reads as a cancellation, which the sync
    // service follows the same way. Dropping the columns drops their checks and column grants.
    for (const table of TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "parent_txid"`);
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "replacement_kind"`);
    }
  }
}
