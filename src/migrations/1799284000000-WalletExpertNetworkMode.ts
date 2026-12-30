import { MigrationInterface, QueryRunner } from 'typeorm';

/** The network modes of the wallet; the first is the one an account without a stored setting has. */
export const WALLET_NETWORK_MODES = ['mainnet', 'testnet'] as const;

/** The check that keeps the testnet mode to the expert mode: a row is in the expert mode, or in the mainnet mode. */
export const NETWORK_MODE_NEEDS_EXPERT_MODE = 'CHK_wallet_account_setting_network_mode_expert';

/**
 * The expert mode and the network mode of a wallet account (feature `walletSettings`, README.md "Wallet settings"),
 * beside its display currency in `wallet_account_setting` (migration `1799170000000-WalletSettingsNames`):
 *
 * - `expert_mode`: whether the account shows the expert functions of the wallet; `false` for every row that exists.
 * - `network_mode`: `mainnet` or `testnet` (the test network of the hosted environments, src/bitcoin/chain/
 *   chain-networks.ts); `mainnet` for every row that exists.
 * - `NETWORK_MODE_NEEDS_EXPERT_MODE`: `testnet` only in the expert mode, so no write, also not two concurrent writes of
 *   different fields, can leave an account in the testnet mode without the expert mode.
 * - `currency` gets the default `CHF`, the currency of an account without a row, so a first write of the expert or the
 *   network mode alone stores the default currency.
 *
 * The grants of the table stay as they are: the endpoints read, insert, and update whole rows, the sync service reads
 * nothing.
 */
export class WalletExpertNetworkMode1799284000000 implements MigrationInterface {
  name = 'WalletExpertNetworkMode1799284000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const modes = WALLET_NETWORK_MODES.map((mode) => `'${mode}'`).join(', ');
    await queryRunner.query(`ALTER TABLE "wallet_account_setting"
      ALTER COLUMN "currency" SET DEFAULT 'CHF',
      ADD COLUMN "expert_mode" boolean NOT NULL DEFAULT false,
      ADD COLUMN "network_mode" varchar NOT NULL DEFAULT 'mainnet'
        CONSTRAINT "CHK_wallet_account_setting_network_mode" CHECK ("network_mode" IN (${modes})),
      ADD CONSTRAINT "${NETWORK_MODE_NEEDS_EXPERT_MODE}" CHECK ("expert_mode" OR "network_mode" = 'mainnet')`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Dropping the columns drops their checks; the expert and network modes are lost, so every account is back in the
    // mainnet mode without the expert mode.
    await queryRunner.query(`ALTER TABLE "wallet_account_setting"
      DROP CONSTRAINT IF EXISTS "${NETWORK_MODE_NEEDS_EXPERT_MODE}",
      DROP COLUMN IF EXISTS "network_mode",
      DROP COLUMN IF EXISTS "expert_mode",
      ALTER COLUMN "currency" DROP DEFAULT`);
  }
}
