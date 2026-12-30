import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../database/read-snapshot';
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

/** The newest answer of a price contract, as an exact decimal in its quote asset. */
export type ContractQuoteRow = { price: string; sourceTime: Date; simulated: boolean };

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
      `SELECT s."price_asset", s."source", s."quote_asset", coalesce(i."testnet", s."test_value") AS "test_value"
       FROM (SELECT $1::text AS "asset") k
       LEFT JOIN "wallet_asset_identity" i ON i."id" = k."asset"
       LEFT JOIN "price_source" s ON s."asset" = CASE WHEN i."id" IS NULL THEN k."asset" ELSE i."price_asset" END
       WHERE i."id" IS NOT NULL OR s."asset" IS NOT NULL`,
      [asset],
    );
    return row
      ? { priceAsset: row.price_asset, source: row.source, quoteAsset: row.quote_asset, testValue: row.test_value }
      : null;
  }

  /** The newest answer of the price contract of `priceAsset`, or null while none is stored. */
  async contractQuote(priceAsset: string): Promise<ContractQuoteRow | null> {
    const [row]: { price: string; source_time: Date; simulated: boolean }[] = await this.dataSource.query(
      `SELECT "price"::text AS "price", "source_time", "simulated" FROM "price_contract_quote" WHERE "price_asset" = $1`,
      [priceAsset],
    );
    return row ? { price: row.price, sourceTime: new Date(row.source_time), simulated: row.simulated } : null;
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
    const rows: { time: string | number; price: number; synced_at: Date }[] = await this.dataSource.query(
      `SELECT extract(epoch FROM "time")::bigint AS "time", "price", "synced_at" FROM "price_point"
       WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3 ORDER BY "time"`,
      [priceAsset, currency, period],
    );
    if (rows.length === 0) {
      return null;
    }
    return {
      points: rows.map((row) => ({ time: Number(row.time), price: Number(row.price) })),
      syncedAt: new Date(rows[rows.length - 1].synced_at),
    };
  }
}
