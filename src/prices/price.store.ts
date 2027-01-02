import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable, inSnapshot } from '../database/read-snapshot';
import { PRICE_ASSET, PriceCurrency, PricePeriod } from './price-periods';

export type PriceQuoteRow = {
  currency: string;
  price: number;
  sourceTime: Date;
  syncedAt: Date;
  /**
   * An invented price of the price simulator (docs/sync-service.md, "Price simulator"): it never decides or values an
   * amount of real bitcoin.
   */
  simulated: boolean;
};

export type PriceSeriesRows = {
  /** Oldest first, Unix seconds. */
  points: { time: number; price: number }[];
  /**
   * Write time of the newest point of the series: its `synced_at`, set by the current price when it writes the point,
   * and for a point filled from the source its own time. A fill of an older hole does not make a series fresh whose
   * newest point is old, and a filled end is never fresher than its price.
   */
  syncedAt: Date;
  /** Set when the price simulator invented points of the series: all of them, or some beside real ones. */
  simulated?: 'all' | 'some';
};

/** Where the price of an asset comes from, a row of `price_source` (docs/asset-prices.md). */
export type PriceSourceRow = {
  /** The key of its rows in the price tables; null, like `source`, for an asset without a price source. */
  priceAsset: string | null;
  source: 'market' | 'contract' | null;
  /** The asset a contract's answer is counted in. */
  quoteAsset: string | null;
  /** A test coin, which shows the price of the real one. */
  testValue: boolean;
};

/**
 * The newest answer of a price contract, as an exact decimal in its quote asset; `price` is null while the contract
 * was read and has no price (no equity, or no shares).
 */
export type ContractQuoteRow = { price: string | null; sourceTime: Date; simulated: boolean };

/** The stored rows the answer of the current price of one asset rests on. */
export type PriceRows = { listed: PriceSourceRow; quotes: PriceQuoteRow[]; contract: ContractQuoteRow | null };

/** SQL of a time as whole milliseconds since 1970, which JSON carries exactly; the driver reads a time the same way. */
const MS = (column: string) => `floor(extract(epoch FROM ${column}) * 1000)::bigint`;

/**
 * SQL of the row of `price_source` (`s`) of the asset `$1`, at most one row and none for an asset that is neither in the
 * registry nor listed for prices. An asset of the registry (`wallet_asset_identity`, `i`) has the row its `price_asset`
 * names, and a row without a source when that is null; any other asset has the row under its own key.
 */
const LISTED_FROM = `FROM (SELECT $1::text AS "asset") AS k
       LEFT JOIN "wallet_asset_identity" AS i ON i."id" = k."asset"
       LEFT JOIN "price_source" AS s ON s."asset" = CASE WHEN i."id" IS NULL THEN k."asset" ELSE i."price_asset" END
       WHERE i."id" IS NOT NULL OR s."asset" IS NOT NULL`;

/** SQL of whether the asset of `LISTED_FROM` is a test coin: the registry says so for its assets. */
const LISTED_TEST_VALUE = `coalesce(i."testnet", s."test_value") AS "test_value"`;

/**
 * Reads the prices that the sync service keeps in `price_quote` and `price_point` (docs/sync-migration-plan.md, step
 * 4) and `price_contract_quote`, the list of the priced assets, `price_source`, and the source each asset of the
 * registry names there (`wallet_asset_identity.price_asset`). The endpoints only read these
 * tables; the database role `wallet_api` may not write them. Built on the DataSource, or on the query runner of a read
 * snapshot (`readSnapshot`, used by `balance-history`). `priceAsset` is the key of the price tables, Bitcoin's without
 * one.
 */
@Injectable()
export class PriceStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /**
   * The price source of an asset, or null when the asset is neither in the registry nor listed for prices. An asset of
   * the registry (`wallet_asset_identity`) has the source its `price_asset` names, none when that is null; any other
   * asset has the row of `price_source` under its own key.
   */
  async source(asset: string): Promise<PriceSourceRow | null> {
    const [row]: {
      price_asset: string | null;
      source: PriceSourceRow['source'];
      quote_asset: string | null;
      test_value: boolean;
    }[] = await this.dataSource.query(
      `SELECT s."price_asset", s."source", s."quote_asset", ${LISTED_TEST_VALUE} ${LISTED_FROM}`,
      [asset],
    );
    return row
      ? { priceAsset: row.price_asset, source: row.source, quoteAsset: row.quote_asset, testValue: row.test_value }
      : null;
  }

  /**
   * Everything the answer of the current price of `asset` rests on, or null when the asset is not listed: how it is
   * listed (as `source` reads it, the registry first), its prices, and the newest answer of its price contract. One
   * statement reads them, so they are of one
   * committed state: the sync service stores the answer of a contract and the prices derived from it in one
   * transaction, and a read of the two by two statements could show the prices of one answer beside another answer.
   */
  async current(asset: string): Promise<PriceRows | null> {
    type Quote = { currency: string; price: number; sourceMs: number; syncedMs: number; simulated: boolean };
    const [row]: {
      price_asset: string | null;
      source: PriceSourceRow['source'];
      quote_asset: string | null;
      test_value: boolean;
      quotes: Quote[];
      contract: { price: string | null; sourceMs: number; simulated: boolean } | null;
    }[] = await this.dataSource.query(
      `SELECT s."price_asset", s."source", s."quote_asset", ${LISTED_TEST_VALUE},
         (SELECT coalesce(json_agg(json_build_object('currency', q."currency", 'price', q."price",
              'sourceMs', ${MS('q."source_time"')}, 'syncedMs', ${MS('q."synced_at"')}, 'simulated', q."simulated")
              ORDER BY q."currency"), '[]'::json)
            FROM "price_quote" AS q WHERE q."asset" = s."price_asset") AS "quotes",
         (SELECT json_build_object('price', c."price"::text, 'sourceMs', ${MS('c."source_time"')},
              'simulated', c."simulated")
            FROM "price_contract_quote" AS c WHERE c."price_asset" = s."price_asset") AS "contract"
       ${LISTED_FROM}`,
      [asset],
    );
    if (!row) {
      return null;
    }
    const { contract } = row;
    return {
      listed: {
        priceAsset: row.price_asset,
        source: row.source,
        quoteAsset: row.quote_asset,
        testValue: row.test_value,
      },
      quotes: row.quotes.map((quote) => ({
        currency: quote.currency,
        price: Number(quote.price),
        sourceTime: new Date(Number(quote.sourceMs)),
        syncedAt: new Date(Number(quote.syncedMs)),
        simulated: quote.simulated,
      })),
      contract: contract && {
        price: contract.price,
        sourceTime: new Date(Number(contract.sourceMs)),
        simulated: contract.simulated,
      },
    };
  }

  /**
   * `read` with a store whose reads all see one committed state (`inSnapshot`): for an answer that rests on more than
   * one statement.
   */
  snapshot<T>(read: (store: PriceStore) => Promise<T>): Promise<T> {
    return inSnapshot(this.dataSource, (db) => read(new PriceStore(db)));
  }

  async quotes(priceAsset: string = PRICE_ASSET): Promise<PriceQuoteRow[]> {
    const rows: { currency: string; price: number; source_time: Date; synced_at: Date; simulated: boolean }[] =
      await this.dataSource.query(
        `SELECT "currency", "price", "source_time", "synced_at", "simulated" FROM "price_quote"
         WHERE "asset" = $1 ORDER BY "currency"`,
        [priceAsset],
      );
    return rows.map((row) => ({
      currency: row.currency,
      price: Number(row.price),
      sourceTime: new Date(row.source_time),
      syncedAt: new Date(row.synced_at),
      simulated: row.simulated,
    }));
  }

  /** The stored series of (currency, period), or null while the sync service has not written it. */
  async series(
    currency: PriceCurrency,
    period: PricePeriod,
    priceAsset: string = PRICE_ASSET,
  ): Promise<PriceSeriesRows | null> {
    const rows: { time: string | number; price: number; synced_at: Date; simulated: boolean }[] =
      await this.dataSource.query(
        `SELECT extract(epoch FROM "time")::bigint AS "time", "price", "synced_at", "simulated" FROM "price_point"
         WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3 ORDER BY "time"`,
        [priceAsset, currency, period],
      );
    if (rows.length === 0) {
      return null;
    }
    const simulated = rows.filter((row) => row.simulated).length;
    return {
      points: rows.map((row) => ({ time: Number(row.time), price: Number(row.price) })),
      syncedAt: new Date(rows[rows.length - 1].synced_at),
      ...(simulated > 0 ? { simulated: simulated === rows.length ? 'all' : 'some' } : {}),
    };
  }
}
