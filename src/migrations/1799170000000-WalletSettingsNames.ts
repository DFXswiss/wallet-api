import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/** The display currencies of the wallet; the first is the one an account without a stored setting has. */
export const WALLET_CURRENCIES = ['CHF', 'EUR', 'USD'] as const;
/** The longest name of a watch-only wallet, in characters. */
export const MAX_WALLET_NAME_LENGTH = 64;

/**
 * The wallet data the device no longer keeps (owner decision of 2026-12-12: the device stores no wallet data), stored
 * here instead:
 *
 * - `wallet_account_setting`: the settings of a wallet account (feature `walletSettings`, README.md "Wallet
 *   settings"), today its display currency. One row per account, written on the first change; an account without a row
 *   has the default `CHF`. It goes with its account.
 * - `account_wallet.name`: the name of a watch-only wallet (`address` or `xpub`; feature `walletNames`, README.md
 *   "Wallets"), 1 to 64 characters, null for none. Only these two kinds carry one: the name of an imported seed or a
 *   private key stays inside its ciphertext.
 *
 * Grants: the endpoints read, insert, and update the settings (no delete: the row goes with its account) and update
 * only the name of a wallet (`account_wallet` keeps its other grants: rows are written once and deleted). The sync
 * service reads neither.
 *
 * The file exports no function besides this class: the application loads every export function of a migration file as
 * a migration (the glob of `migrations` in app.module.ts), so the name column step is a static member.
 */
export class WalletSettingsNames1799170000000 implements MigrationInterface {
  name = 'WalletSettingsNames1799170000000';

  /** Adds the name of a watch-only wallet to `account_wallet` with its check and its column grant. */
  static async addWalletNameColumn(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "account_wallet" ADD COLUMN "name" text NULL CONSTRAINT "CHK_account_wallet_name" CHECK (
        "name" IS NULL
        OR ("kind" IN ('xpub', 'address') AND char_length("name") BETWEEN 1 AND ${MAX_WALLET_NAME_LENGTH}))`,
    );
    await queryRunner.query(`GRANT UPDATE ("name") ON "account_wallet" TO "${API_ROLE}"`);
  }

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    const currencies = WALLET_CURRENCIES.map((currency) => `'${currency}'`).join(', ');
    await queryRunner.query(`CREATE TABLE "wallet_account_setting" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "currency" text NOT NULL,
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_wallet_account_setting" PRIMARY KEY ("wallet_account_id"),
      CONSTRAINT "CHK_wallet_account_setting_currency" CHECK ("currency" IN (${currencies}))
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "wallet_account_setting" TO "${API_ROLE}"`);
    await WalletSettingsNames1799170000000.addWalletNameColumn(queryRunner);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Dropping the column drops its check and its column grant. The names and settings are lost: the app shows the
    // default currency and unnamed watch-only wallets again.
    await queryRunner.query(`ALTER TABLE "account_wallet" DROP COLUMN IF EXISTS "name"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "wallet_account_setting"`);
  }
}
