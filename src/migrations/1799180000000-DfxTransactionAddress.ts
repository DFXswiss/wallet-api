import { MigrationInterface, QueryRunner } from 'typeorm';

const COLUMNS = ['input_address', 'output_address'] as const;

/**
 * The addresses of a DFX business transaction (README.md, "DFX history"): `input_address` is the address its crypto
 * input came from (`sourceAccount` of the DFX API), `output_address` the address its crypto output went to
 * (`targetAccount`, the payout address); DFX may list several sender addresses in one, separated by commas (at most
 * 2048 characters, `MAX_ADDRESS_LENGTH` of dfx-parser.ts). Each is stored only for the side on a blockchain, never a
 * bank account. The
 * matching keeps a DFX row in the history of a wallet account only when one of them is an address of the account or the
 * row names one of its chain transactions (src/sync/dfx/history-matcher.ts, `ownDfxRows`), so a DFX account that serves
 * several wallets no longer shows the business transactions of the others in each.
 *
 * The rows stored before have no address: the matching leaves them out until the next sync of their link stores the
 * addresses (every sync writes every row again), unless they name a chain transaction of the account. Their accounts
 * are marked due, so the history is matched again at once and never keeps the entries of another wallet.
 *
 * Grants: the sync service has SELECT, INSERT, UPDATE and DELETE on the whole table and wallet-api SELECT
 * (DfxHistory1798950000000), so the new columns need none.
 */
export class DfxTransactionAddress1799180000000 implements MigrationInterface {
  name = 'DfxTransactionAddress1799180000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const column of COLUMNS) {
      await queryRunner.query(
        `ALTER TABLE "dfx_transaction" ADD COLUMN "${column}" text NULL ` +
          `CONSTRAINT "CHK_dfx_transaction_${column}" CHECK (length("${column}") BETWEEN 1 AND 2048)`,
      );
    }
    await queryRunner.query(
      `INSERT INTO "wallet_history_state" ("wallet_account_id", "matched_at", "fingerprint", "due")
       SELECT DISTINCT "wallet_account_id", NULL::timestamptz, '', true FROM "dfx_transaction"
       ON CONFLICT ("wallet_account_id") DO UPDATE SET "due" = true`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const column of COLUMNS) {
      await queryRunner.query(`ALTER TABLE "dfx_transaction" DROP COLUMN IF EXISTS "${column}"`);
    }
  }
}
