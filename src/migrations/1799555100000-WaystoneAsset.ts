import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * States the asset of the coin of the Waystone test network in the central registry (README.md, "Assets"). Waystone is a
 * Bitcoin regtest chain of its own, and its coin is a test Bitcoin without value: it is `test:BTC`, as on the other
 * Bitcoin test networks, so it never adds to real money.
 *
 * The table requires a family, so the row has `bitcoin`, although Waystone belongs to no wallet family in
 * `src/config/wallet-networks.ts`. Where the network is effective, only `testnet` = true keeps the entry out of
 * `GET /v1/wallet/assets`: of the test networks that route returns those the Bitcoin routes answer
 * (`bitcoinBlockchainsOf`), and Waystone is none of them. Send and receive are false: Waystone has routes of its own.
 */
export class WaystoneAsset1799555100000 implements MigrationInterface {
  name = 'WaystoneAsset1799555100000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`INSERT INTO "wallet_network" ("id", "name", "family", "testnet", "sort_order")
      VALUES ('Waystone', 'Waystone', 'bitcoin', true, 35)`);
    await queryRunner.query(`INSERT INTO "wallet_asset"
      ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order",
       "asset")
      VALUES ('Waystone:BTC', 'Waystone', 'BTC', 'Bitcoin', 8, 'native', NULL, false, false, 35, 'test:BTC')`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "wallet_asset" WHERE "network_id" = 'Waystone'`);
    await queryRunner.query(`DELETE FROM "wallet_network" WHERE "id" = 'Waystone'`);
  }
}
