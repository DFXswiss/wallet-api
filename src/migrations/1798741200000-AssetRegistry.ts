import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The central registry of the networks and assets the passkey wallet supports (README.md, "Assets"). It is binding: the
 * app shows exactly what `GET /v1/wallet/assets` returns, and there is no way to add an asset at run time. Only a
 * reviewed migration of this repository changes these tables; there is no route that writes them and no sync fills
 * them, so the role `wallet_api` may only read them and `wallet_sync` gets no right at all.
 *
 * `wallet_network`: one row per network, with the wallet family it belongs to (`bitcoin`, `spark`, `evm`, as in
 * src/config/wallet-families.ts) and whether it is a test network.
 *
 * `wallet_asset`: one row per asset of a network, its native coin or a token. The id is the stable text key
 * `<network id>:<symbol>` (for example `Bitcoin:BTC`) that other tables store as text. A token has a contract address,
 * a native coin has none, and a network has at most one native coin.
 *
 * `updated_at` follows every update (trigger), so the route can say when the registry last changed.
 *
 * Seed: what the service supports today, Bitcoin on Bitcoin, BitcoinTestnet4 and BitcoinRegtest (send and receive),
 * and the native coins of the families that exist but are switched off (Ethereum for `evm`, Spark for `spark`), stored
 * without send and receive: they are not returned while their family is off, and switching a family on does not offer
 * an action the service cannot carry out yet.
 */
export class AssetRegistry1798741200000 implements MigrationInterface {
  name = 'AssetRegistry1798741200000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(`CREATE TABLE "wallet_network" (
      "id" text PRIMARY KEY CHECK ("id" ~ '^[A-Z][A-Za-z0-9]{0,63}$'),
      "name" text NOT NULL CHECK (length("name") BETWEEN 1 AND 64),
      "family" text NOT NULL CHECK ("family" IN ('bitcoin', 'spark', 'evm')),
      "testnet" boolean NOT NULL,
      "sort_order" integer NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE TABLE "wallet_asset" (
      "id" text PRIMARY KEY,
      "network_id" text NOT NULL REFERENCES "wallet_network" ("id"),
      "symbol" text NOT NULL CHECK ("symbol" ~ '^[A-Za-z0-9][A-Za-z0-9.]{0,15}$'),
      "name" text NOT NULL CHECK (length("name") BETWEEN 1 AND 64),
      "decimals" smallint NOT NULL CHECK ("decimals" BETWEEN 0 AND 36),
      "type" text NOT NULL CHECK ("type" IN ('native', 'token')),
      "contract_address" text CHECK (length("contract_address") BETWEEN 1 AND 128),
      "send" boolean NOT NULL,
      "receive" boolean NOT NULL,
      "sort_order" integer NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "wallet_asset_id_is_network_and_symbol" CHECK ("id" = "network_id" || ':' || "symbol"),
      CONSTRAINT "wallet_asset_contract_only_for_tokens" CHECK (("type" = 'token') = ("contract_address" IS NOT NULL)),
      CONSTRAINT "wallet_asset_contract_unique" UNIQUE ("network_id", "contract_address")
    )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "wallet_asset_one_native_per_network" ON "wallet_asset" ("network_id") WHERE "type" = 'native'`,
    );
    await queryRunner.query(`CREATE FUNCTION "wallet_registry_touch"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW."updated_at" := now();
        RETURN NEW;
      END
    $$`);
    for (const table of ['wallet_network', 'wallet_asset']) {
      await queryRunner.query(
        `CREATE TRIGGER "${table}_touch" BEFORE UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION "wallet_registry_touch"()`,
      );
      await queryRunner.query(`GRANT SELECT ON "${table}" TO "${API_ROLE}"`);
    }

    await queryRunner.query(`INSERT INTO "wallet_network" ("id", "name", "family", "testnet", "sort_order") VALUES
      ('Bitcoin', 'Bitcoin', 'bitcoin', false, 10),
      ('BitcoinTestnet4', 'Bitcoin Testnet4', 'bitcoin', true, 20),
      ('BitcoinRegtest', 'Bitcoin Regtest', 'bitcoin', true, 30),
      ('Ethereum', 'Ethereum', 'evm', false, 40),
      ('Spark', 'Spark', 'spark', false, 50)`);
    await queryRunner.query(`INSERT INTO "wallet_asset"
      ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order")
      VALUES
      ('Bitcoin:BTC', 'Bitcoin', 'BTC', 'Bitcoin', 8, 'native', NULL, true, true, 10),
      ('BitcoinTestnet4:BTC', 'BitcoinTestnet4', 'BTC', 'Bitcoin', 8, 'native', NULL, true, true, 20),
      ('BitcoinRegtest:BTC', 'BitcoinRegtest', 'BTC', 'Bitcoin', 8, 'native', NULL, true, true, 30),
      ('Ethereum:ETH', 'Ethereum', 'ETH', 'Ether', 18, 'native', NULL, false, false, 40),
      ('Spark:BTC', 'Spark', 'BTC', 'Bitcoin', 8, 'native', NULL, false, false, 50)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "wallet_asset"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "wallet_network"`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "wallet_registry_touch"()`);
  }
}
