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
 * a native coin has none, a network has at most one native coin, and a contract is listed at most once per network
 * (compared without case).
 *
 * `updated_at` of a row follows every update of it (row trigger). `wallet_registry_state` holds one row whose
 * `changed_at` moves forward with every insert, update, delete, or truncate of either table (statement trigger), so the
 * route can say when the registry last changed, removals included; that row can be neither deleted nor truncated. The
 * trigger functions are created with `CREATE OR REPLACE`, because a database wiped by dropping its tables (TypeORM's
 * `dropDatabase()`, as the architecture test does) keeps its functions.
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
      CONSTRAINT "wallet_asset_contract_only_for_tokens" CHECK (("type" = 'token') = ("contract_address" IS NOT NULL))
    )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "wallet_asset_one_native_per_network" ON "wallet_asset" ("network_id") WHERE "type" = 'native'`,
    );
    // EVM addresses are case-insensitive: the checksummed and the lowercase form of a contract are one contract.
    await queryRunner.query(
      `CREATE UNIQUE INDEX "wallet_asset_contract_unique" ON "wallet_asset" ("network_id", lower("contract_address"))`,
    );
    await queryRunner.query(`CREATE TABLE "wallet_registry_state" (
      "id" boolean PRIMARY KEY DEFAULT true CHECK ("id"),
      "changed_at" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`INSERT INTO "wallet_registry_state" DEFAULT VALUES`);
    // The route reads this row; it can be neither deleted nor truncated, so it always exists.
    await queryRunner.query(`CREATE OR REPLACE FUNCTION "wallet_registry_keep"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'wallet_registry_state keeps its one row';
      END
    $$`);
    await queryRunner.query(
      `CREATE TRIGGER "wallet_registry_state_keep" BEFORE DELETE OR TRUNCATE ON "wallet_registry_state"
       FOR EACH STATEMENT EXECUTE FUNCTION "wallet_registry_keep"()`,
    );
    await queryRunner.query(`CREATE OR REPLACE FUNCTION "wallet_registry_touch"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW."updated_at" := now();
        RETURN NEW;
      END
    $$`);
    // Every insert, update, delete, or truncate of the registry moves `changed_at` forward, also when the clock does
    // not, by at least one millisecond: the route answers it in milliseconds (ISO), so a smaller step would not show.
    await queryRunner.query(`CREATE OR REPLACE FUNCTION "wallet_registry_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE "wallet_registry_state"
        SET "changed_at" = date_trunc('milliseconds', greatest(now(), "changed_at" + interval '1 millisecond'));
        RETURN NULL;
      END
    $$`);
    for (const table of ['wallet_network', 'wallet_asset']) {
      await queryRunner.query(
        `CREATE TRIGGER "${table}_touch" BEFORE UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION "wallet_registry_touch"()`,
      );
      await queryRunner.query(
        `CREATE TRIGGER "${table}_changed" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${table}"
         FOR EACH STATEMENT EXECUTE FUNCTION "wallet_registry_changed"()`,
      );
    }
    for (const table of ['wallet_network', 'wallet_asset', 'wallet_registry_state']) {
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
    await queryRunner.query(`DROP TABLE IF EXISTS "wallet_registry_state"`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "wallet_registry_keep"()`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "wallet_registry_changed"()`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "wallet_registry_touch"()`);
  }
}
