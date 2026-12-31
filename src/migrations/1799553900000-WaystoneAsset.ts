import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * States the asset of the coin of the Waystone test network in the central registry (README.md, "Assets"). Waystone is a
 * Bitcoin regtest chain of its own, and its coin is a test Bitcoin without value: it is `test:BTC`, as on the other
 * Bitcoin test networks, so it never adds to real money.
 *
 * `GET /v1/wallet/assets` does not return the entry, because the Bitcoin routes do not answer this network
 * (`bitcoinBlockchainsOf`). Send and receive are false: Waystone has routes of its own.
 */
export class WaystoneAsset1799553900000 implements MigrationInterface {
  name = 'WaystoneAsset1799553900000';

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
