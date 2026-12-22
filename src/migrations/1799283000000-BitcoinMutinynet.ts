import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds Mutinynet (`BitcoinMutinynet`, a custom signet, https://mutinynet.com) to the central registry of networks and
 * assets (migration `1798741200000-AssetRegistry`, README.md "Assets"): the test network of the wallet's testnet mode,
 * with BTC to send and receive, right after Bitcoin mainnet. `GET /v1/wallet/assets` returns it where the Bitcoin routes
 * answer it (src/bitcoin/chain/chain-networks.ts, `bitcoinBlockchainsOf`). The grants of the registry stay as they are:
 * the role `wallet_api` only reads it.
 */
export class BitcoinMutinynet1799283000000 implements MigrationInterface {
  name = 'BitcoinMutinynet1799283000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`INSERT INTO "wallet_network" ("id", "name", "family", "testnet", "sort_order")
      VALUES ('BitcoinMutinynet', 'Bitcoin Mutinynet', 'bitcoin', true, 15)`);
    await queryRunner.query(`INSERT INTO "wallet_asset"
      ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order")
      VALUES ('BitcoinMutinynet:BTC', 'BitcoinMutinynet', 'BTC', 'Bitcoin', 8, 'native', NULL, true, true, 15)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "wallet_asset" WHERE "network_id" = 'BitcoinMutinynet'`);
    await queryRunner.query(`DELETE FROM "wallet_network" WHERE "id" = 'BitcoinMutinynet'`);
  }
}
