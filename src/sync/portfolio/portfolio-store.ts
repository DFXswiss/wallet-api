import { REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS, REQUESTED_ADDRESSES_WINDOW_DAYS } from '../../bitcoin/bitcoin-limits';
import { requestLapsed } from '../../bitcoin/chain/address-request';
import { FIAT_CURRENCIES, FIAT_STALE_AFTER_MS, fiatPriceAsset } from '../../fiat/fiat-model';
import { FIAT_KNOWN_SINCE_SQL } from '../dfx/fiat-portfolio-source';
import { sparkKeyPartsSql } from '../spark/spark-portfolio-source';
import { waystoneKeyPartsSql } from '../waystone/waystone-portfolio-source';
import {
  COUNTED_HOLDING_SQL,
  PORTFOLIO_CURRENCIES,
  PORTFOLIO_PERIODS,
  PortfolioCurrency,
  PortfolioPeriod,
  PortfolioState,
  PortfolioWallets,
  walletPartsSql,
} from '../../portfolio/portfolio-model';
import type { PricePoint } from '../../prices/price-history';
import { PRICE_ASSET } from '../../prices/price-periods';
import type { Queryable } from '../database';
import type { TransactionalDb } from '../prices/price-writer';
import type { ComputedPortfolio, CurrencyValues, PortfolioPrices } from './portfolio-series';
import { quoteKey, seriesKey } from './portfolio-series';

/** The keys of an account's inputs: its wallets (`wallets_key`, see `walletPartsSql`) and everything else it reads. */
export type AccountKeys = { walletsKey: string; inputsKey: string };

export type StoredAccount = { inputsKey: string; checkedAt: Date };

/** One current price as stored in `price_quote`. */
export type QuoteRow = { asset: string; currency: PortfolioCurrency; price: number };

/** The prices, with the current ones also as rows for `revalue`. */
export type StoredPrices = PortfolioPrices & { quoteRows: QuoteRow[] };

/**
 * SQL: per account (`filter` selects them: `IS NOT NULL` for all, `= $3` for one) the md5 of its wallets and the md5
 * of every row the portfolio of the account is computed from, besides the prices and tips, which the job reads for all
 * accounts at once: its descriptors and how far they are scanned, the synced state and balances of their addresses
 * (and whether another account owns one), and its requests with the synced state and balances of their addresses and
 * whether they lapsed (`requestLapsed`). A transaction of an address changes the address's sync time, so it changes the
 * key as well. `$1` and `$2` are the windows of `requestExpired`.
 *
 * With `fiat` (the fiat balances are part of the portfolio), the `active` DFX link is a wallet (`walletPartsSql`), and
 * the key also holds what `fiatHoldings` reads of it: each balance (`available`, `reserved`, and since when it is
 * known, `FIAT_KNOWN_SINCE_SQL`), each movement, and whether the fiat balances were synced within
 * `FIAT_STALE_AFTER_MS` before `now` (`nowParam`, Unix milliseconds). Neither the time of each fiat sync nor the source
 * time of each answer, so a sync that changes nothing makes no account due, but one that turns the balances stale (or
 * current again) does. With `spark` and `waystone` it holds what their sources read (`sparkKeyPartsSql`,
 * `waystoneKeyPartsSql`, whose time is `waystoneAt`).
 */
const accountKeysSql = (filter: string, wallets: PortfolioWallets, nowParam: string, waystoneAt: string) => `
  WITH "parts" AS (
    SELECT p."account", true AS "member", p."part" FROM (${walletPartsSql(filter, wallets)}) p${
      wallets.spark
        ? `
    UNION ALL${sparkKeyPartsSql(filter)}`
        : ''
    }${
      wallets.waystone
        ? `
    UNION ALL${waystoneKeyPartsSql(filter, waystoneAt)}`
        : ''
    }${
      wallets.fiat
        ? `
    UNION ALL
    SELECT b."wallet_account_id", false, concat_ws(',', 'fb', b."currency", b."available", b."reserved",
      floor(extract(epoch FROM ${FIAT_KNOWN_SINCE_SQL('b', 'l."linked_at"')})))
    FROM "fiat_balance" b JOIN "dfx_link" l ON l."wallet_account_id" = b."wallet_account_id" AND l."state" = 'active'
    WHERE b."wallet_account_id" ${filter}
    UNION ALL
    SELECT m."wallet_account_id", false, concat_ws(',', 'fm', m."id", m."currency", m."available_delta",
      m."reserved_delta", extract(epoch FROM m."created"))
    FROM "fiat_balance_movement" m
    JOIN "dfx_link" l ON l."wallet_account_id" = m."wallet_account_id" AND l."state" = 'active'
    WHERE m."wallet_account_id" ${filter}
    UNION ALL
    SELECT s."wallet_account_id", false, concat_ws(',', 'fs', s."synced_at" IS NOT NULL
      AND extract(epoch FROM s."synced_at") * 1000 >= ${nowParam}::double precision - ${FIAT_STALE_AFTER_MS})
    FROM "fiat_sync_state" s JOIN "dfx_link" l ON l."wallet_account_id" = s."wallet_account_id" AND l."state" = 'active'
    WHERE s."wallet_account_id" ${filter}`
        : ''
    }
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
      ${requestLapsed('r', '$1', '$2')})
    FROM "btc_address_request" r
    LEFT JOIN "btc_watched_address" w ON w."blockchain" = r."blockchain" AND w."address" = r."address"
    WHERE r."wallet_account_id" ${filter}
  )
  SELECT "account" AS "wallet_account_id",
    md5(coalesce(string_agg("part", '|' ORDER BY "part") FILTER (WHERE "member"), '')) AS "wallets_key",
    md5(string_agg("part", '|' ORDER BY "part")) AS "inputs_key"
  FROM "parts" GROUP BY "account"`;

/** The keys of the price tables that the holdings use as `priceAsset`: Bitcoin, also on Spark, and the fiat balances. */
export const HOLDING_PRICE_ASSETS: readonly string[] = [PRICE_ASSET, ...FIAT_CURRENCIES.map(fiatPriceAsset)];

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
  /** `wallets`: which wallets are part of the portfolio besides those of the Bitcoin chain (`accountKeysSql`). */
  constructor(
    private readonly db: TransactionalDb,
    private readonly wallets: PortfolioWallets,
  ) {}

  /**
   * The current prices and the price series of the assets a holding is valued with (`HOLDING_PRICE_ASSETS`), per
   * currency and period; the prices of other assets change no portfolio, so they make no account due. When a price was
   * written does not matter: the job keys on the prices themselves, so a write of the price jobs that changes no price
   * the stored points depend on makes no account due.
   */
  async prices(): Promise<StoredPrices> {
    const quotes = await this.db.query<QuoteRow>(
      `SELECT "asset", "currency", "price" FROM "price_quote" WHERE "asset" = ANY($1::text[])
       ORDER BY "asset", "currency"`,
      [HOLDING_PRICE_ASSETS],
    );
    const points = await this.db.query<PricePointRow>(
      `SELECT "asset", "currency", "resolution", extract(epoch FROM "time")::bigint AS "time", "price"
       FROM "price_point" WHERE "asset" = ANY($1::text[]) ORDER BY "asset", "currency", "resolution", "time"`,
      [HOLDING_PRICE_ASSETS],
    );
    const series = new Map<string, PricePoint[]>();
    for (const row of points) {
      const key = seriesKey(row.asset, row.currency, row.resolution);
      const list = series.get(key) ?? [];
      list.push({ time: Number(row.time), price: Number(row.price) });
      series.set(key, list);
    }
    const quoteRows = quotes.map((row) => ({ ...row, price: Number(row.price) }));
    return {
      quotes: new Map(quoteRows.map((row) => [quoteKey(row.asset, row.currency), row.price])),
      series,
      quoteRows,
    };
  }

  /**
   * Revalues, for every account at once and in one transaction, what depends on the current prices alone: the value
   * of each holding (its balance at the price of its `price_asset`, null without a price or balance), the totals (of
   * the holdings each counts, `COUNTED_HOLDING_SQL`: never real money and test coins together), and
   * the current points (those at `computed_at`) of the holdings and of the totals. The arithmetic is that of
   * `fiatValue` and `roundCents` in double precision, so the values equal those a computation stores. Only rows whose
   * values change are written; every other point stays as it is.
   */
  async revalue(quotes: readonly QuoteRow[]): Promise<void> {
    const value = (currency: PortfolioCurrency) =>
      `floor(h."balance"::float8 / power(10::float8, h."decimals"::float8)
         * (SELECT q."price" FROM "q" WHERE q."asset" = h."price_asset" AND q."currency" = '${currency}')
         * 100 + 0.5) / 100 AS "${currency}"`;
    const total = (currency: PortfolioCurrency) =>
      `CASE WHEN bool_or(h."value_${currency}" IS NULL) THEN NULL
         ELSE floor(sum(h."value_${currency}" ORDER BY h."asset_id", h."source") * 100 + 0.5) / 100 END AS "${currency}"`;
    // `"<target>_<currency>" = <alias>."<prefix><currency>"` per currency, and the row of `<alias>."<prefix><currency>"`.
    const assign = (target: string, alias: string, prefix: string) =>
      PORTFOLIO_CURRENCIES.map((currency) => `"${target}_${currency}" = ${alias}."${prefix}${currency}"`).join(', ');
    const row = (alias: string, prefix: string) =>
      `(${PORTFOLIO_CURRENCIES.map((currency) => `${alias}."${prefix}${currency}"`).join(', ')})`;
    await this.db.transaction(async (tx) => {
      await tx.query(
        `WITH "q" AS (SELECT * FROM unnest($1::text[], $2::text[], $3::float8[]) AS q("asset", "currency", "price")),
         "v" AS (SELECT h."wallet_account_id", h."asset_id", h."source", ${PORTFOLIO_CURRENCIES.map(value).join(', ')}
                 FROM "portfolio_holding" h)
         UPDATE "portfolio_holding" h SET ${assign('value', 'v', '')}
         FROM "v" WHERE h."wallet_account_id" = v."wallet_account_id" AND h."asset_id" = v."asset_id"
           AND h."source" = v."source" AND ${row('h', 'value_')} IS DISTINCT FROM ${row('v', '')}`,
        [quotes.map((quote) => quote.asset), quotes.map((quote) => quote.currency), quotes.map((quote) => quote.price)],
      );
      await tx.query(
        `UPDATE "portfolio_account" a SET ${assign('total', 't', '')}
         FROM (SELECT h."wallet_account_id", ${PORTFOLIO_CURRENCIES.map(total).join(', ')}
               FROM "portfolio_holding" h WHERE ${COUNTED_HOLDING_SQL} GROUP BY h."wallet_account_id") t
         WHERE a."wallet_account_id" = t."wallet_account_id" AND ${row('a', 'total_')} IS DISTINCT FROM ${row('t', '')}`,
      );
      await tx.query(
        `UPDATE "portfolio_point" p SET ${assign('value', 'h', 'value_')}
         FROM "portfolio_holding" h JOIN "portfolio_account" a ON a."wallet_account_id" = h."wallet_account_id"
         WHERE p."wallet_account_id" = h."wallet_account_id" AND p."asset_id" = h."asset_id"
           AND p."source" = h."source" AND p."time" = a."computed_at"
           AND ${row('p', 'value_')} IS DISTINCT FROM ${row('h', 'value_')}`,
      );
      await tx.query(
        `UPDATE "portfolio_total_point" p SET ${assign('value', 'a', 'total_')}
         FROM "portfolio_account" a
         WHERE p."wallet_account_id" = a."wallet_account_id" AND p."time" = a."computed_at"
           AND ${row('p', 'value_')} IS DISTINCT FROM ${row('a', 'total_')}`,
      );
    });
  }

  /**
   * The stored state of each holding of the account (key `asset_id|source`) that was computed with the wallets
   * `walletsKey`, inside the transaction `db`; empty when the stored portfolio has other wallets or there is none.
   */
  async holdingStates(
    db: Queryable,
    walletAccountId: string,
    walletsKey: string,
  ): Promise<Map<string, PortfolioState>> {
    const rows = await db.query<{ asset_id: string; source: string; state: PortfolioState }>(
      `SELECT h."asset_id", h."source", h."state" FROM "portfolio_holding" h
       JOIN "portfolio_account" a ON a."wallet_account_id" = h."wallet_account_id"
       WHERE h."wallet_account_id" = $1 AND a."wallets_key" = $2`,
      [walletAccountId, walletsKey],
    );
    return new Map(rows.map((row) => [`${row.asset_id}|${row.source}`, row.state]));
  }

  /**
   * Keeps the stored portfolio of an account while holdings it computed before sync again (a reorg, or an address
   * back to `pending` or `error`): every balance, value, and point stays as it is, and every `synced` holding of the
   * account is marked `stale`, because none of them is computed again until then (also a holding on another blockchain
   * whose balance may have moved); a holding still in its initial synchronization stays `syncing` with its balance
   * null. Only the key of the inputs and `checked_at` move. Nothing is deleted, nothing becomes 0 or null. Once the
   * addresses are synced again their key changes and the account is computed again, from the first changed point on.
   */
  async keepResyncing(db: Queryable, walletAccountId: string, inputsKey: string, now: number): Promise<void> {
    await db.query(
      `UPDATE "portfolio_holding" SET "state" = 'stale' WHERE "wallet_account_id" = $1 AND "state" = 'synced'`,
      [walletAccountId],
    );
    await db.query(
      `UPDATE "portfolio_account" SET "inputs_key" = $2, "checked_at" = to_timestamp($3::double precision / 1000)
       WHERE "wallet_account_id" = $1`,
      [walletAccountId, inputsKey, now],
    );
  }

  /** The keys of every account that has a wallet, read by `db`; `now` and `waystoneAt` as in `accountKeysOf`. */
  async accountKeys(db: Queryable, now: number, waystoneAt?: string): Promise<Map<string, AccountKeys>> {
    const params: unknown[] = [...WINDOWS];
    const nowParam = `$${this.wallets.fiat ? params.push(now) : 0}`;
    const atParam = `$${this.wallets.waystone ? params.push(waystoneAt) : 0}::timestamptz`;
    const rows = await db.query<KeysRow & { wallet_account_id: string }>(
      accountKeysSql('IS NOT NULL', this.wallets, nowParam, atParam),
      params,
    );
    return new Map(rows.map((row) => [row.wallet_account_id, toKeys(row)]));
  }

  /**
   * The keys of one account at `now` (Unix milliseconds), inside the transaction `db`; undefined when it has no wallet
   * any more. `waystoneAt` is the time its Waystone holding is read for as well (`waystoneTime`), undefined while Waystone
   * is no part of the portfolio.
   */
  async accountKeysOf(
    db: Queryable,
    walletAccountId: string,
    now: number,
    waystoneAt?: string,
  ): Promise<AccountKeys | undefined> {
    const params: unknown[] = [...WINDOWS, walletAccountId];
    const nowParam = `$${this.wallets.fiat ? params.push(now) : 0}`;
    const atParam = `$${this.wallets.waystone ? params.push(waystoneAt) : 0}::timestamptz`;
    const [row] = await db.query<KeysRow>(accountKeysSql('= $3', this.wallets, nowParam, atParam), params);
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
   * transaction rewrites the points from its block time on and a new price series only the points it moves.
   * `computed_at` is `time`, the time of the current points (Unix seconds), so `revalue` finds them; `checked_at` is
   * `now` and `synced_at` is `syncedAt`, the time up to which the computed values are known current (both Unix
   * milliseconds; `syncedAt` is `now` unless a chain tip is behind or the fiat balances are stale).
   */
  async save(
    db: Queryable,
    walletAccountId: string,
    portfolio: ComputedPortfolio,
    keys: AccountKeys,
    times: { time: number; now: number; syncedAt: number },
  ): Promise<void> {
    await db.query(
      `INSERT INTO "portfolio_account" ("wallet_account_id", "wallets_key", "inputs_key", "computed_at", "checked_at",
         "synced_at", "total_chf", "total_eur", "total_usd")
       VALUES ($1, $2, $3, to_timestamp($4), to_timestamp($5::double precision / 1000),
         to_timestamp($6::double precision / 1000), $7, $8, $9)
       ON CONFLICT ("wallet_account_id") DO UPDATE SET "wallets_key" = EXCLUDED."wallets_key",
         "inputs_key" = EXCLUDED."inputs_key", "computed_at" = EXCLUDED."computed_at",
         "checked_at" = EXCLUDED."checked_at", "synced_at" = EXCLUDED."synced_at", "total_chf" = EXCLUDED."total_chf",
         "total_eur" = EXCLUDED."total_eur", "total_usd" = EXCLUDED."total_usd"`,
      [
        walletAccountId,
        keys.walletsKey,
        keys.inputsKey,
        times.time,
        times.now,
        times.syncedAt,
        ...PORTFOLIO_CURRENCIES.map((c) => portfolio.totals[c]),
      ],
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
         "value_chf", "value_eur", "value_usd", "decimals", "price_asset")
       SELECT $1, h."asset_id", h."source", h."state", h."balance"::numeric, h."test_value", h."chf", h."eur", h."usd",
         h."decimals", h."price_asset"
       FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::boolean[], $7::float8[], $8::float8[],
         $9::float8[], $10::smallint[], $11::text[])
         AS h("asset_id", "source", "state", "balance", "test_value", "chf", "eur", "usd", "decimals", "price_asset")
       ON CONFLICT ("wallet_account_id", "asset_id", "source") DO UPDATE SET "state" = EXCLUDED."state",
         "balance" = EXCLUDED."balance", "test_value" = EXCLUDED."test_value", "value_chf" = EXCLUDED."value_chf",
         "value_eur" = EXCLUDED."value_eur", "value_usd" = EXCLUDED."value_usd", "decimals" = EXCLUDED."decimals",
         "price_asset" = EXCLUDED."price_asset"`,
      [
        walletAccountId,
        holdings.map((h) => h.assetId),
        holdings.map((h) => h.source),
        holdings.map((h) => h.state),
        holdings.map((h) => (h.balance === null ? null : h.balance.toString())),
        holdings.map((h) => h.testValue),
        ...PORTFOLIO_CURRENCIES.map((currency) => holdings.map((h) => h.values[currency])),
        holdings.map((h) => h.decimals),
        holdings.map((h) => h.priceAsset),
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
