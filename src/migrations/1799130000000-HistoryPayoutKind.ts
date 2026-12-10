import { MigrationInterface, QueryRunner } from 'typeorm';

/** The kind check of `wallet_history_entry` (migration DfxHistory1798950000000 created it unnamed: Postgres' name). */
const KIND_CHECK = 'wallet_history_entry_kind_check';

const KINDS = ['buy', 'sell', 'swap', 'deposit', 'send', 'receive', 'self', 'referral'];

const check = (kinds: readonly string[]) =>
  `ALTER TABLE "wallet_history_entry" ADD CONSTRAINT "${KIND_CHECK}" CHECK ("kind" IN (${kinds
    .map((kind) => `'${kind}'`)
    .join(', ')}))`;

/**
 * The merged history takes in the movements of the fiat balances of the linked DFX account (README.md, "DFX history"
 * and "Fiat balances"): a bank payout from the balance is an entry of the new kind `payout`. Only the sync service
 * writes the entries; nothing else of the table changes.
 *
 * Down removes the `payout` entries and marks their accounts due, so the next match of an older sync service builds
 * their history again without them, and then restores the check.
 */
export class HistoryPayoutKind1799130000000 implements MigrationInterface {
  name = 'HistoryPayoutKind1799130000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "wallet_history_entry" DROP CONSTRAINT "${KIND_CHECK}"`);
    await queryRunner.query(check([...KINDS, 'payout']));
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `INSERT INTO "wallet_history_state" ("wallet_account_id", "matched_at", "fingerprint", "due")
       SELECT DISTINCT "wallet_account_id", NULL::timestamptz, '', true FROM "wallet_history_entry"
       WHERE "kind" = 'payout'
       ON CONFLICT ("wallet_account_id") DO UPDATE SET "due" = true, "fingerprint" = ''`,
    );
    await queryRunner.query(`DELETE FROM "wallet_history_entry" WHERE "kind" = 'payout'`);
    await queryRunner.query(`ALTER TABLE "wallet_history_entry" DROP CONSTRAINT "${KIND_CHECK}"`);
    await queryRunner.query(check(KINDS));
  }
}
