import { REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS, REQUESTED_ADDRESSES_WINDOW_DAYS } from '../../bitcoin/bitcoin-limits';
import { requestExpired } from '../../bitcoin/chain/address-request';
import {
  PORTFOLIO_CURRENCIES,
  PORTFOLIO_PERIODS,
  PortfolioCurrency,
  PortfolioPeriod,
  walletPartsSql,
} from '../../portfolio/portfolio-model';
import type { PricePoint } from '../../prices/price-history';
import type { Queryable } from '../database';
import type { TransactionalDb } from '../prices/price-writer';
import type { ComputedPortfolio, CurrencyValues, PortfolioPrices } from './portfolio-series';
import { quoteKey, seriesKey } from './portfolio-series';

/** The keys of an account's inputs: its wallets (`wallets_key`, see `walletPartsSql`) and everything else it reads. */
export type AccountKeys = { walletsKey: string; inputsKey: string };

export type StoredAccount = { inputsKey: string; checkedAt: Date };

/** The prices with the time each was written, so a new price changes the key of the global inputs. */
export type StoredPrices = PortfolioPrices & { versions: string[] };

/**
 * SQL: per account (`filter` selects them: `IS NOT NULL` for all, `= $3` for one) the md5 of its wallets and the md5
 * of every row the portfolio of the account is computed from, besides the prices and tips, which the job reads for all
 * accounts at once: its descriptors and how far they are scanned, the synced state and balances of their addresses
 * (and whether another account owns one), and its requests with the synced state and balances of their addresses and
 * whether they expired. A transaction of an address changes the address's sync time, so it changes the key as well.
 * `$1` and `$2` are the windows of `requestExpired`.
 */
const accountKeysSql = (filter: string) => `
  WITH "parts" AS (
    SELECT p."account", true AS "member", p."part" FROM (${walletPartsSql(filter)}) p
    UNION ALL
    SELECT d."wallet_account_id", false, concat_ws(',', 's', d."id", extract(epoch FROM d."scanned_at"))
    FROM "btc_wallet_descriptor" d WHERE d."wallet_account_id" ${filter}
    UNION ALL
    SELECT d."wallet_account_id", false, concat_ws(',', 'w', w."blockchain", w."address", w."status",
      extract(epoch FROM w."synced_at"), w."confirmed_balance", w."unconfirmed_balance",
      EXISTS (SELECT 1 FROM "btc_address_owner" o WHERE o."blockchain" = w."blockchain"
              AND o."address" = w."address" AND o."wallet_account_id" <> d."wallet_account_id"))
    FROM "btc_wallet_descriptor" d JOIN "btc_watched_address" w ON w."descriptor_id" = d."id"
    WHERE d."wallet_account_id" ${filter}
    UNION ALL
    SELECT r."wallet_account_id", false, concat_ws(',', 'q', r."blockchain", r."address", w."status",
      extract(epoch FROM w."synced_at"), w."confirmed_balance", w."unconfirmed_balance",
      ${requestExpired('r', '$1', '$2')})
    FROM "btc_address_request" r
    LEFT JOIN "btc_watched_address" w ON w."blockchain" = r."blockchain" AND w."address" = r."address"
    WHERE r."wallet_account_id" ${filter}
  )
  SELECT "account" AS "wallet_account_id",
    md5(coalesce(string_agg("part", '|' ORDER BY "part") FILTER (WHERE "member"), '')) AS "wallets_key",
    md5(string_agg("part", '|' ORDER BY "part")) AS "inputs_key"
  FROM "parts" GROUP BY "account"`;

const WINDOWS = [REQUESTED_ADDRESSES_WINDOW_DAYS, REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS];

const toKeys = (row: KeysRow): AccountKeys => ({
  walletsKey: row.wallets_key,
  inputsKey: row.inputs_key,
});

type PricePointRow = {
  asset: string;
  currency: PortfolioCurrency;
  resolution: PortfolioPeriod;
  time: string;
  price: number;
};

type KeysRow = { wallets_key: string; inputs_key: string };

/** One stored point, keyed by holding (`asset|source`, or `` for the total), period, and time. */
type StoredPoint = { balance: string | null; values: CurrencyValues };

const pointKey = (holding: string, period: string, time: number) => `${holding}|${period}|${time}`;

const sameValues = (a: CurrencyValues, b: CurrencyValues) =>
  PORTFOLIO_CURRENCIES.every((currency) => a[currency] === b[currency]);

const valueOrNull = (value: unknown): number | null => (value === null ? null : Number(value));

const valuesOf = (row: Record<string, unknown>): CurrencyValues => ({
  chf: valueOrNull(row.value_chf),
  eur: valueOrNull(row.value_eur),
  usd: valueOrNull(row.value_usd),
});

/**
 * The reads and writes of the portfolio job (`portfolio_*`). Only the sync service writes these tables; wallet-api
 * reads them.
 */
export class PortfolioStore {
  constructor(private readonly db: TransactionalDb) {}

  /** The current prices and the price series of every asset, currency, and period, with the time each was written. */
  async prices(): Promise<StoredPrices> {
    const quotes = await this.db.query<{ asset: string; currency: PortfolioCurrency; price: number; synced_at: Date }>(
      `SELECT "asset", "currency", "price", "synced_at" FROM "price_quote" ORDER BY "asset", "currency"`,
    );
    const points = await this.db.query<PricePointRow>(
      `SELECT "asset", "currency", "resolution", extract(epoch FROM "time")::bigint AS "time", "price"
       FROM "price_point" ORDER BY "asset", "currency", "resolution", "time"`,
    );
    const versions = await this.db.query<{ key: string; synced: string }>(
      `SELECT concat_ws(':', "asset", "currency", "resolution") AS "key",
         concat_ws(',', count(*), extract(epoch FROM min("synced_at")), extract(epoch FROM max("synced_at"))) AS "synced"
       FROM "price_point" GROUP BY "asset", "currency", "resolution" ORDER BY 1`,
    );
    const series = new Map<string, PricePoint[]>();
    for (const row of points) {
      const key = seriesKey(row.asset, row.currency, row.resolution);
      const list = series.get(key) ?? [];
      list.push({ time: Number(row.time), price: Number(row.price) });
      series.set(key, list);
    }
    return {
      quotes: new Map(quotes.map((row) => [quoteKey(row.asset, row.currency), Number(row.price)])),
      series,
      versions: [
        ...quotes.map((row) => `quote:${row.asset}:${row.currency}:${new Date(row.synced_at).getTime()}`),
        ...versions.map((row) => `series:${row.key}:${row.synced}`),
      ],
    };
  }

  /** The keys of every account that has a wallet. */
  async accountKeys(): Promise<Map<string, AccountKeys>> {
    const rows = await this.db.query<KeysRow & { wallet_account_id: string }>(accountKeysSql('IS NOT NULL'), WINDOWS);
    return new Map(rows.map((row) => [row.wallet_account_id, toKeys(row)]));
  }

  /** The keys of one account, inside the transaction `db`; undefined when it has no wallet any more. */
  async accountKeysOf(db: Queryable, walletAccountId: string): Promise<AccountKeys | undefined> {
    const params = [...WINDOWS, walletAccountId];
    const [row] = await db.query<KeysRow>(accountKeysSql('= $3'), params);
    return row ? toKeys(row) : undefined;
  }

  /** The accounts the job computed, with the key of their inputs and the time it last found them current. */
  async storedAccounts(): Promise<Map<string, StoredAccount>> {
    const rows = await this.db.query<{ wallet_account_id: string; inputs_key: string; checked_at: Date }>(
      `SELECT "wallet_account_id", "inputs_key", "checked_at" FROM "portfolio_account"`,
    );
    const accounts = new Map<string, StoredAccount>();
    for (const row of rows) {
      accounts.set(row.wallet_account_id, { inputsKey: row.inputs_key, checkedAt: new Date(row.checked_at) });
    }
    return accounts;
  }

  /** Marks the accounts as found current at `now` (Unix milliseconds). */
  async touch(walletAccountIds: readonly string[], now: number): Promise<void> {
    if (walletAccountIds.length === 0) {
      return;
    }
    await this.db.query(
      `UPDATE "portfolio_account" SET "checked_at" = to_timestamp($2::double precision / 1000)
       WHERE "wallet_account_id" = ANY($1::uuid[])`,
      [walletAccountIds, now],
    );
  }

  /** Deletes the portfolio of accounts without any wallet (their holdings and points go with it). */
  async remove(db: Queryable, walletAccountIds: readonly string[]): Promise<void> {
    if (walletAccountIds.length === 0) {
      return;
    }
    await db.query(`DELETE FROM "portfolio_account" WHERE "wallet_account_id" = ANY($1::uuid[])`, [walletAccountIds]);
  }

  /**
   * Stores the computed portfolio of one account inside the transaction `db`: the account row with its totals and
   * keys, its holdings, and only the points that changed. Points that are gone (a holding left, or a time that fell out
   * of its period) are deleted, and a point is written only where its balance or a value differs, so a late
   * transaction rewrites the points from its block time on and a new price only the points it moves.
   */
  async save(
    db: Queryable,
    walletAccountId: string,
    portfolio: ComputedPortfolio,
    keys: AccountKeys,
    now: number,
  ): Promise<void> {
    const at = now / 1000;
    await db.query(
      `INSERT INTO "portfolio_account" ("wallet_account_id", "wallets_key", "inputs_key", "computed_at", "checked_at",
         "total_chf", "total_eur", "total_usd")
       VALUES ($1, $2, $3, to_timestamp($4), to_timestamp($4), $5, $6, $7)
       ON CONFLICT ("wallet_account_id") DO UPDATE SET "wallets_key" = EXCLUDED."wallets_key",
         "inputs_key" = EXCLUDED."inputs_key", "computed_at" = EXCLUDED."computed_at",
         "checked_at" = EXCLUDED."checked_at", "total_chf" = EXCLUDED."total_chf",
         "total_eur" = EXCLUDED."total_eur", "total_usd" = EXCLUDED."total_usd"`,
      [walletAccountId, keys.walletsKey, keys.inputsKey, at, ...PORTFOLIO_CURRENCIES.map((c) => portfolio.totals[c])],
    );

    const holdings = portfolio.holdings;
    await db.query(
      `DELETE FROM "portfolio_holding" h WHERE h."wallet_account_id" = $1
         AND NOT EXISTS (SELECT 1 FROM unnest($2::text[], $3::text[]) AS k("asset_id", "source")
                         WHERE k."asset_id" = h."asset_id" AND k."source" = h."source")`,
      [walletAccountId, holdings.map((h) => h.assetId), holdings.map((h) => h.source)],
    );
    await db.query(
      `INSERT INTO "portfolio_holding" ("wallet_account_id", "asset_id", "source", "state", "balance", "test_value",
         "value_chf", "value_eur", "value_usd")
       SELECT $1, h."asset_id", h."source", h."state", h."balance"::numeric, h."test_value", h."chf", h."eur", h."usd"
       FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::boolean[], $7::float8[], $8::float8[],
         $9::float8[]) AS h("asset_id", "source", "state", "balance", "test_value", "chf", "eur", "usd")
       ON CONFLICT ("wallet_account_id", "asset_id", "source") DO UPDATE SET "state" = EXCLUDED."state",
         "balance" = EXCLUDED."balance", "test_value" = EXCLUDED."test_value", "value_chf" = EXCLUDED."value_chf",
         "value_eur" = EXCLUDED."value_eur", "value_usd" = EXCLUDED."value_usd"`,
      [
        walletAccountId,
        holdings.map((h) => h.assetId),
        holdings.map((h) => h.source),
        holdings.map((h) => h.state),
        holdings.map((h) => (h.balance === null ? null : h.balance.toString())),
        holdings.map((h) => h.testValue),
        ...PORTFOLIO_CURRENCIES.map((currency) => holdings.map((h) => h.values[currency])),
      ],
    );

    await this.savePoints(db, walletAccountId, portfolio);
  }

  private async savePoints(db: Queryable, walletAccountId: string, portfolio: ComputedPortfolio): Promise<void> {
    const stored = new Map<string, StoredPoint>();
    const holdingRows = await db.query<Record<string, unknown>>(
      `SELECT "asset_id", "source", "resolution", extract(epoch FROM "time")::bigint AS "time", "balance"::text AS "balance",
         "value_chf", "value_eur", "value_usd"
       FROM "portfolio_point" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    for (const row of holdingRows) {
      stored.set(pointKey(`${row.asset_id}|${row.source}`, row.resolution as string, Number(row.time)), {
        balance: row.balance as string,
        values: valuesOf(row),
      });
    }
    const totalRows = await db.query<Record<string, unknown>>(
      `SELECT "resolution", extract(epoch FROM "time")::bigint AS "time", "value_chf", "value_eur", "value_usd"
       FROM "portfolio_total_point" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    for (const row of totalRows) {
      stored.set(pointKey('', row.resolution as string, Number(row.time)), { balance: null, values: valuesOf(row) });
    }

    type Row = { holding: string; assetId: string; source: string; period: string; time: number } & StoredPoint;
    const wanted: Row[] = [];
    for (const holding of portfolio.holdings) {
      for (const period of PORTFOLIO_PERIODS) {
        for (const point of holding.points[period]) {
          wanted.push({
            holding: `${holding.assetId}|${holding.source}`,
            assetId: holding.assetId,
            source: holding.source,
            period,
            time: point.time,
            balance: point.balance.toString(),
            values: point.values,
          });
        }
      }
    }
    for (const period of PORTFOLIO_PERIODS) {
      for (const point of portfolio.totalPoints[period]) {
        wanted.push({
          holding: '',
          assetId: '',
          source: '',
          period,
          time: point.time,
          balance: null,
          values: point.values,
        });
      }
    }

    const keep = new Set(wanted.map((row) => pointKey(row.holding, row.period, row.time)));
    const gone = [...stored.keys()].filter((key) => !keep.has(key)).map((key) => key.split('|'));
    const goneHoldingPoints = gone.filter((parts) => parts.length === 4);
    const goneTotalPoints = gone.filter((parts) => parts.length === 3);
    if (goneHoldingPoints.length > 0) {
      await db.query(
        `DELETE FROM "portfolio_point" p USING unnest($2::text[], $3::text[], $4::text[], $5::bigint[])
           AS g("asset_id", "source", "resolution", "time")
         WHERE p."wallet_account_id" = $1 AND p."asset_id" = g."asset_id" AND p."source" = g."source"
           AND p."resolution" = g."resolution" AND p."time" = to_timestamp(g."time")`,
        [walletAccountId, ...[0, 1, 2, 3].map((index) => goneHoldingPoints.map((parts) => parts[index]))],
      );
    }
    if (goneTotalPoints.length > 0) {
      await db.query(
        `DELETE FROM "portfolio_total_point" p USING unnest($2::text[], $3::bigint[]) AS g("resolution", "time")
         WHERE p."wallet_account_id" = $1 AND p."resolution" = g."resolution" AND p."time" = to_timestamp(g."time")`,
        [walletAccountId, goneTotalPoints.map((parts) => parts[1]), goneTotalPoints.map((parts) => parts[2])],
      );
    }

    const changed = wanted.filter((row) => {
      const before = stored.get(pointKey(row.holding, row.period, row.time));
      return !before || before.balance !== row.balance || !sameValues(before.values, row.values);
    });
    const holdingPoints = changed.filter((row) => row.holding !== '');
    const totalPoints = changed.filter((row) => row.holding === '');
    const values = (rows: Row[]) => PORTFOLIO_CURRENCIES.map((currency) => rows.map((row) => row.values[currency]));
    if (holdingPoints.length > 0) {
      await db.query(
        `INSERT INTO "portfolio_point" ("wallet_account_id", "asset_id", "source", "resolution", "time", "balance",
           "value_chf", "value_eur", "value_usd")
         SELECT $1, p."asset_id", p."source", p."resolution", to_timestamp(p."time"), p."balance"::numeric,
           p."chf", p."eur", p."usd"
         FROM unnest($2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[], $7::float8[], $8::float8[],
           $9::float8[]) AS p("asset_id", "source", "resolution", "time", "balance", "chf", "eur", "usd")
         ON CONFLICT ("wallet_account_id", "asset_id", "source", "resolution", "time") DO UPDATE SET
           "balance" = EXCLUDED."balance", "value_chf" = EXCLUDED."value_chf", "value_eur" = EXCLUDED."value_eur",
           "value_usd" = EXCLUDED."value_usd"`,
        [
          walletAccountId,
          holdingPoints.map((row) => row.assetId),
          holdingPoints.map((row) => row.source),
          holdingPoints.map((row) => row.period),
          holdingPoints.map((row) => row.time),
          holdingPoints.map((row) => row.balance),
          ...values(holdingPoints),
        ],
      );
    }
    if (totalPoints.length > 0) {
      await db.query(
        `INSERT INTO "portfolio_total_point" ("wallet_account_id", "resolution", "time", "value_chf", "value_eur",
           "value_usd")
         SELECT $1, p."resolution", to_timestamp(p."time"), p."chf", p."eur", p."usd"
         FROM unnest($2::text[], $3::bigint[], $4::float8[], $5::float8[], $6::float8[])
           AS p("resolution", "time", "chf", "eur", "usd")
         ON CONFLICT ("wallet_account_id", "resolution", "time") DO UPDATE SET "value_chf" = EXCLUDED."value_chf",
           "value_eur" = EXCLUDED."value_eur", "value_usd" = EXCLUDED."value_usd"`,
        [
          walletAccountId,
          totalPoints.map((row) => row.period),
          totalPoints.map((row) => row.time),
          ...values(totalPoints),
        ],
      );
    }
  }
}
