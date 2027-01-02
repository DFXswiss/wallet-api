import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { ASSETS_SYNCED, LIVE_EVENTS_CHANNEL, SYNCED_ASSETS_MAX } from '../live-events/live-events.channel';

/**
 * Asset, id at the market data provider (CoinGecko), base price of the price simulator in USD. An asset is stored in
 * the price tables under its own key; `BTC` is not in the list, its rows have always had the key `btc`.
 */
const MARKET: readonly [asset: string, marketId: string, simulatedUsd: number][] = [
  // Coins.
  ['ETH', 'ethereum', 3000],
  ['BNB', 'binancecoin', 800],
  ['POL', 'polygon-ecosystem-token', 0.2],
  // Stablecoins and gold.
  ['USDC', 'usd-coin', 1],
  ['USDC.e', 'bridged-usdc-polygon-pos-bridge', 1],
  ['USDbC', 'bridged-usd-coin-base', 1],
  ['USDT', 'tether', 1],
  ['EURC', 'euro-coin', 1.17],
  ['EURS', 'stasis-eurs', 1.17],
  ['ZCHF', 'frankencoin', 1.25],
  ['XAUt', 'tether-gold', 4000],
  // Wrapped Bitcoin, each an asset of its own.
  ['WBTC', 'wrapped-bitcoin', 88_000],
  ['BTCB', 'binance-bitcoin', 88_000],
  ['BBTC', 'binance-wrapped-btc', 88_000],
  ['kBTC', 'kraken-wrapped-btc', 88_000],
  // Tokens.
  ['1INCH', '1inch', 0.2],
  ['AAVE', 'aave', 200],
  ['APE', 'apecoin', 0.4],
  ['ARB', 'arbitrum', 0.3],
  ['AXS', 'axie-infinity', 1.5],
  ['BAT', 'basic-attention-token', 0.2],
  ['CHZ', 'chiliz', 0.04],
  ['COMP', 'compound-governance-token', 40],
  ['CRV', 'curve-dao-token', 0.5],
  ['GMX', 'gmx', 10],
  ['GRT', 'the-graph', 0.06],
  ['LINK', 'chainlink', 15],
  ['MANA', 'decentraland', 0.2],
  ['MKR', 'maker', 1500],
  ['ONDO', 'ondo-finance', 0.7],
  ['QNT', 'quant-network', 90],
  ['RPL', 'rocket-pool', 4],
  ['SAND', 'the-sandbox', 0.2],
  ['SNX', 'havven', 0.7],
  ['SUSHI', 'sushi', 0.5],
  ['UNI', 'uniswap', 7],
];

/**
 * Asset, stored key, address of `price()` on Ethereum, the asset the answer is counted in, base price of the price
 * simulator in USD. `WFPS` and `DEPS` wrap their share one to one, so they have its price. Whether a contract has a
 * price at all is asked of its stored equity and shares (`ContractPriceStore`), not of a value of the answer: without
 * them `price()` answers a constant, and the same value can be a real price.
 */
const CONTRACT: readonly [
  asset: string,
  priceAsset: string,
  address: string,
  quoteAsset: string,
  simulatedUsd: number,
][] = [
  ['FPS', 'FPS', '0x1bA26788dfDe592fec8bcB0Eaff472a42BE341B2', 'ZCHF', 1600],
  ['WFPS', 'FPS', '0x1bA26788dfDe592fec8bcB0Eaff472a42BE341B2', 'ZCHF', 1600],
  ['nDEPS', 'nDEPS', '0xc71104001A3CCDA1BEf1177d765831Bd1bfE8eE6', 'dEURO', 0.002],
  ['DEPS', 'nDEPS', '0xc71104001A3CCDA1BEf1177d765831Bd1bfE8eE6', 'dEURO', 0.002],
];

/**
 * Assets without a price source. `dEURO`: the provider has no history of it, and its last price is months old. `DGC` and
 * `DSC`: the provider has other coins under these symbols, and none for the contracts DFX lists.
 */
const WITHOUT_SOURCE: readonly string[] = ['dEURO', 'DGC', 'DSC'];

/**
 * The tables whose `price` is a `double precision`, which holds `Infinity` and `NaN` as well: their check `price > 0`
 * lets both pass. Each gets a second check, `price < 'Infinity'`, which refuses both (`NaN` sorts above every number).
 */
const FINITE_PRICE_TABLES = ['price_quote', 'price_point', 'price_tick'] as const;
const finitePriceCheck = (table: string): string => `CHK_${table}_price_finite`;

/**
 * The statement triggers that tell the open app of a stored price (docs/asset-prices.md, "Live event"): the change they
 * name is the route whose answer changed. Postgres allows a transition table on one event per trigger only.
 */
export const ASSET_EVENT_TRIGGERS = [
  { table: 'price_quote', of: 'price', change: 'price', rows: 'asset_event_rows' },
  { table: 'price_point', of: 'history', change: 'history', rows: 'asset_event_rows' },
  { table: 'price_contract_quote', of: 'contract', change: 'price', rows: 'asset_event_contract_rows' },
].flatMap(({ table, of, change, rows }) => [
  {
    table,
    change,
    name: `asset_event_${of}_insert`,
    on: 'INSERT ON',
    referencing: 'NEW TABLE AS "event_rows"',
    fn: rows,
  },
  {
    table,
    change,
    name: `asset_event_${of}_delete`,
    on: 'DELETE ON',
    referencing: 'OLD TABLE AS "event_rows"',
    fn: rows,
  },
  {
    table,
    change,
    name: `asset_event_${of}_update`,
    on: 'UPDATE ON',
    referencing: 'OLD TABLE AS "event_old" NEW TABLE AS "event_new"',
    fn: `asset_event_${of}_updated`,
  },
]);

export const ASSET_EVENT_FUNCTIONS = [
  'asset_event_rows',
  'asset_event_contract_rows',
  'asset_event_price_updated',
  'asset_event_history_updated',
  'asset_event_contract_updated',
];

/**
 * A trigger function that sends `asset:<change>:<asset key>` for every listed asset whose price has one of the keys
 * `priceAssets` selects. A price can have several assets (`BTC` and `test:BTC`), and `eur` and `chf` have none.
 */
const eventFunction = (name: string, priceAssets: string, also = '') => `CREATE FUNCTION "${name}"() RETURNS trigger
  LANGUAGE plpgsql AS $$
  BEGIN
    PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', 'asset:' || TG_ARGV[0] || ':' || s."asset")
    FROM "price_source" s WHERE s."price_asset" IN (${priceAssets});
    ${also}
    RETURN NULL;
  END
$$`;

/**
 * The function of an update. It names the assets of a changed answer, one of the columns `shown`. The sync service also
 * writes a price it already has again, every 30 s, which moves the column `time` alone and changes no answer, unless the
 * price has turned `stale` before this write is committed. When that is, nothing here can know. So a moved `time` sends
 * `ASSETS_SYNCED` with the keys of its assets, at most `SYNCED_ASSETS_MAX` in one notification, which goes to no app:
 * Postgres hands it out after the commit, and wallet-api then compares the answers with those it told of last
 * (`AssetStateWatch`).
 */
const updatedFunction = (name: string, key: readonly string[], shown: readonly string[], time: string) => {
  const both = `FROM "event_new" n
    JOIN "event_old" o ON ${key.map((column) => `o."${column}" = n."${column}"`).join(' AND ')}`;
  return eventFunction(
    name,
    `SELECT n."${key[0]}" ${both}
     WHERE ${shown.map((column) => `o."${column}" IS DISTINCT FROM n."${column}"`).join(' OR ')}`,
    `PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', '${ASSETS_SYNCED}' || string_agg(p."asset", ',' ORDER BY p."asset"))
    FROM (
      SELECT s."asset", (row_number() OVER (ORDER BY s."asset") - 1) / ${SYNCED_ASSETS_MAX} AS "part"
      FROM "price_source" s WHERE s."price_asset" IN (
        SELECT n."${key[0]}" ${both}
        WHERE o."${time}" IS DISTINCT FROM n."${time}")
    ) p GROUP BY p."part";`,
  );
};

/**
 * Where the price of each asset comes from (docs/asset-prices.md). `price_source` has one row per asset that is listed
 * for prices and is written by migrations only. `price_contract_quote` holds the newest answer of each price contract;
 * its `price` is null while the contract was read and has no price (no equity, or no shares).
 * `price_request_day` counts the history requests of each UTC day, and holds the times of those of the last minute, for
 * the budget of the sync service. `price_source_request` has one row per URL of the price source, named by the SHA-256
 * of the URL: when a request to it was last begun and not yet ended (`asked_at`) and when one was last answered
 * (`answered_at`). Every job and every instance of the sync service notes its requests there, so each can tell whether
 * an answer of a URL would come from the cache of the price proxy. Only the sync service reads and writes it.
 *
 * A price is a positive finite number: `price_quote`, `price_point` and `price_tick` get a check that refuses `Infinity`
 * and `NaN` (`FINITE_PRICE_TABLES`), and `price_contract_quote` has it from the start.
 *
 * `price_point.simulated` marks a point that the price simulator invented, as `price_quote.simulated` marks a current
 * price; the grants of `price_point` cover it. The points stored before are real where the current price of Bitcoin is,
 * so on every environment with a price source, and simulated where that is. The rows of the assets `eur` and `chf`,
 * which are derived from Bitcoin, are never marked.
 *
 * `price_point.simulated` is the last column added here: the sync service, which can start before this migration has
 * run, takes it as the sign that all of it has (`PriceSchema`).
 *
 * The triggers `asset_event_*` on `price_quote`, `price_point` and `price_contract_quote` send a notification on the
 * channel of the live events in the transaction that stores a price, one per asset and change; Postgres folds equal ones
 * of a transaction into one. Triggers, as in `1799210000000-LiveAccountEvents`, so no writer can forget one. They run with the rights of the writer.
 *
 * `down` also drops the current prices, the ticks and the series of every asset but Bitcoin (and the fiat currencies,
 * which are derived from it): the code before this migration keeps none of them.
 */
export class AssetPrice1799535000000 implements MigrationInterface {
  name = 'AssetPrice1799535000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "price_source" (
      "asset" text PRIMARY KEY CHECK ("asset" ~ '^(test:)?[A-Za-z0-9][A-Za-z0-9.]{0,15}$'),
      "test_value" boolean NOT NULL DEFAULT false,
      "price_asset" text CHECK ("price_asset" NOT IN ('eur', 'chf')),
      "source" text,
      "market_id" text CHECK ("market_id" ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
      "contract_network" text,
      "contract_address" text CHECK ("contract_address" ~ '^0x[0-9a-fA-F]{40}$'),
      "contract_decimals" smallint CHECK ("contract_decimals" BETWEEN 0 AND 36),
      "quote_asset" text REFERENCES "price_source" ("asset"),
      "simulated_usd" double precision CHECK ("simulated_usd" > 0 AND "simulated_usd" < 'Infinity'::float8),
      CONSTRAINT "CHK_price_source_columns" CHECK (CASE
        WHEN "source" IS NULL THEN num_nonnulls("price_asset", "market_id", "contract_network", "contract_address",
          "contract_decimals", "quote_asset", "simulated_usd") = 0
        WHEN "source" = 'market' THEN num_nulls("price_asset", "market_id", "simulated_usd") = 0
          AND num_nonnulls("contract_network", "contract_address", "contract_decimals", "quote_asset") = 0
        WHEN "source" = 'contract' THEN "market_id" IS NULL AND num_nulls("price_asset", "contract_network",
          "contract_address", "contract_decimals", "quote_asset", "simulated_usd") = 0
        ELSE false
      END)
    )`);
    await queryRunner.query(`CREATE TABLE "price_contract_quote" (
      "price_asset" text PRIMARY KEY,
      "price" numeric CHECK ("price" > 0 AND "price" < 'Infinity'::numeric),
      "source_time" timestamptz NOT NULL,
      "synced_at" timestamptz NOT NULL,
      "simulated" boolean NOT NULL DEFAULT false
    )`);
    await queryRunner.query(`CREATE TABLE "price_request_day" (
      "day" date PRIMARY KEY,
      "count" integer NOT NULL CHECK ("count" > 0),
      "recent" timestamptz[] NOT NULL DEFAULT '{}'
    )`);
    await queryRunner.query(`CREATE TABLE "price_source_request" (
      "request" text PRIMARY KEY CHECK ("request" ~ '^[0-9a-f]{64}$'),
      "asked_at" timestamptz,
      "answered_at" timestamptz
    )`);
    for (const table of FINITE_PRICE_TABLES) {
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD CONSTRAINT "${finitePriceCheck(table)}" CHECK ("price" < 'Infinity'::float8)`,
      );
    }
    await queryRunner.query(`ALTER TABLE "price_point" ADD COLUMN "simulated" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`UPDATE "price_point" SET "simulated" = true WHERE "asset" = 'btc'
      AND EXISTS (SELECT 1 FROM "price_quote" WHERE "asset" = 'btc' AND "simulated")`);
    await queryRunner.query(`GRANT SELECT ON "price_source" TO "${API_ROLE}", "${SYNC_ROLE}"`);
    await queryRunner.query(`GRANT SELECT ON "price_contract_quote" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "price_contract_quote" TO "${SYNC_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "price_request_day" TO "${SYNC_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "price_source_request" TO "${SYNC_ROLE}"`);
    // Bitcoin's stored prices keep their key `btc`; a test coin shows the price of the real one.
    await queryRunner.query(`INSERT INTO "price_source"
      ("asset", "test_value", "price_asset", "source", "market_id", "simulated_usd") VALUES
      ('BTC', false, 'btc', 'market', 'bitcoin', 88000), ('test:BTC', true, 'btc', 'market', 'bitcoin', 88000)`);
    for (const row of MARKET) {
      await queryRunner.query(
        `INSERT INTO "price_source" ("asset", "price_asset", "source", "market_id", "simulated_usd")
         VALUES ($1::text, $1::text, 'market', $2, $3)`,
        [...row],
      );
    }
    // Before the contracts, which name `dEURO` as a quote asset.
    for (const asset of WITHOUT_SOURCE) {
      await queryRunner.query(`INSERT INTO "price_source" ("asset") VALUES ($1)`, [asset]);
    }
    for (const row of CONTRACT) {
      await queryRunner.query(
        `INSERT INTO "price_source" ("asset", "price_asset", "source", "contract_network", "contract_address",
           "contract_decimals", "quote_asset", "simulated_usd")
         VALUES ($1, $2, 'contract', 'Ethereum', $3, 18, $4, $5)`,
        [...row],
      );
    }
    await queryRunner.query(eventFunction('asset_event_rows', `SELECT "asset" FROM "event_rows"`));
    await queryRunner.query(eventFunction('asset_event_contract_rows', `SELECT "price_asset" FROM "event_rows"`));
    for (const [of, key, shown, time] of [
      ['price', ['asset', 'currency'], ['price', 'source_time', 'simulated'], 'synced_at'],
      ['history', ['asset', 'currency', 'resolution', 'time'], ['price', 'simulated'], 'synced_at'],
      // The time of the block is not in the answer, but the contract's price is left out a day after it.
      ['contract', ['price_asset'], ['price', 'simulated'], 'source_time'],
    ] as const) {
      await queryRunner.query(updatedFunction(`asset_event_${of}_updated`, key, shown, time));
    }
    for (const fn of ASSET_EVENT_FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${fn}"() FROM PUBLIC`);
    }
    for (const { table, change, name, on, referencing, fn } of ASSET_EVENT_TRIGGERS) {
      await queryRunner.query(`CREATE TRIGGER "${name}" AFTER ${on} "${table}" REFERENCING ${referencing}
        FOR EACH STATEMENT EXECUTE FUNCTION "${fn}"('${change}')`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const { table, name } of ASSET_EVENT_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${name}" ON "${table}"`);
    }
    for (const fn of ASSET_EVENT_FUNCTIONS) {
      await queryRunner.query(`DROP FUNCTION "${fn}"()`);
    }
    for (const table of ['price_quote', 'price_tick', 'price_point']) {
      await queryRunner.query(`DELETE FROM "${table}" WHERE "asset" IN (
        SELECT "price_asset" FROM "price_source" WHERE "price_asset" <> 'btc')`);
    }
    await queryRunner.query(`ALTER TABLE "price_point" DROP COLUMN "simulated"`);
    for (const table of FINITE_PRICE_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP CONSTRAINT "${finitePriceCheck(table)}"`);
    }
    await queryRunner.query(`DROP TABLE "price_source_request"`);
    await queryRunner.query(`DROP TABLE "price_request_day"`);
    await queryRunner.query(`DROP TABLE "price_contract_quote"`);
    await queryRunner.query(`DROP TABLE "price_source"`);
  }
}
