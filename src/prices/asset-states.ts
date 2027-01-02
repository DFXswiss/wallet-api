import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable, inSnapshot } from '../database/read-snapshot';
import { historyBasis, priceAnswer, syncLimitOf, wholePeriodFrom } from './asset-price.service';
import {
  PERIOD_FRESH_MS,
  PRICE_ASSET,
  PRICE_CURRENCIES,
  PRICE_PERIODS,
  PricePeriod,
  SOURCE_FRESH_MS,
  SOURCE_OUTDATED_MS,
} from './price-periods';
import type { ContractQuoteRow, PriceQuoteRow, PriceSourceRow } from './price.store';

/** What decides the state of one stored series: its ends, and the write time of its newest point. */
export type SeriesEnds = {
  currency: string;
  period: PricePeriod;
  /** Times of the oldest and the newest point, Unix seconds. */
  oldest: number;
  newest: number;
  syncedAt: Date;
  /** As in `PriceSeriesRows`. */
  simulated?: 'all' | 'some';
};

/** The stored rows that the answers of one asset rest on. */
export type AssetRows = {
  asset: string;
  listed: PriceSourceRow;
  quotes: readonly PriceQuoteRow[];
  contract: ContractQuoteRow | null;
  series: readonly SeriesEnds[];
};

/** The assets whose answer of the price route, or of the history route in one currency and period, differs. */
export type StateChanges = { price: string[]; history: string[] };

/** A series with what its answer rests on. */
const withBasis = ({ quotes, series }: AssetRows) =>
  series.map((ends) => {
    const quote = quotes.find((row) => row.currency === ends.currency);
    return { ...ends, ...historyBasis(ends, quote) };
  });

/**
 * The instants, in ms, at which time alone may change an answer of the asset: each is the first ms of the new answer.
 * They follow from the limits of `price-periods.ts` and the stored times.
 */
function instants(rows: AssetRows): number[] {
  const price = rows.quotes.flatMap(({ syncedAt, sourceTime }) => [
    syncedAt.getTime() + syncLimitOf(rows.listed.source) + 1,
    sourceTime.getTime() + SOURCE_FRESH_MS + 1,
    sourceTime.getTime() + SOURCE_OUTDATED_MS + 1,
  ]);
  const contract = rows.contract ? [rows.contract.sourceTime.getTime() + SOURCE_OUTDATED_MS + 1] : [];
  const history = withBasis(rows).flatMap(({ syncedAt, sourceTime, period, oldest }) => [
    syncedAt.getTime() + PERIOD_FRESH_MS[period] + 1,
    sourceTime.getTime() + SOURCE_FRESH_MS + 1,
    wholePeriodFrom(oldest, period) * 1000,
  ]);
  return [...price, ...contract, ...history];
}

/** The first instant after `now` at which time alone may change an answer; Infinity when there is none. */
export const nextInstant = (assets: readonly AssetRows[], now: number): number =>
  assets.flatMap(instants).reduce((next, at) => (at > now && at < next ? at : next), Infinity);

/**
 * What of each answer depends on the time: of the price of an asset, and of each stored series of it. A price itself is
 * no part of it, because the write that changes it is told of by the database.
 */
export type AnswerStates = ReadonlyMap<string, { asset: string; change: keyof StateChanges; state: string }>;

export function answerStates(assets: readonly AssetRows[], at: number): AnswerStates {
  const states = new Map<string, { asset: string; change: keyof StateChanges; state: string }>();
  for (const rows of assets) {
    const { asset, listed, quotes, contract } = rows;
    const { state, reason, chf, eur, usd, contractPrice } = priceAnswer(asset, listed, quotes, contract, at);
    const known = [chf, eur, usd, contractPrice].map((price) => price !== null);
    states.set(asset, { asset, change: 'price', state: JSON.stringify([state, reason, known]) });
    for (const { currency, syncedAt, sourceTime, period, oldest, newest, hasChange } of withBasis(rows)) {
      const isStale = at - syncedAt.getTime() > PERIOD_FRESH_MS[period] || at - sourceTime.getTime() > SOURCE_FRESH_MS;
      const isWhole = hasChange && oldest < newest && Math.floor(at / 1000) >= wholePeriodFrom(oldest, period);
      const series = { asset, change: 'history', state: JSON.stringify([isStale, isWhole]) } as const;
      states.set(`${asset}/${currency}/${period}`, series);
    }
  }
  return states;
}

/**
 * The assets with another state in `now` than in `before`. A series that is in one of them only was stored or dropped
 * in between, which the database told of.
 */
export function changedStates(before: AnswerStates, now: AnswerStates): StateChanges {
  const changes = { price: new Set<string>(), history: new Set<string>() };
  for (const [key, { asset, change, state }] of now) {
    const former = before.get(key);
    if (former && former.state !== state) {
      changes[change].add(asset);
    }
  }
  return { price: [...changes.price], history: [...changes.history] };
}

/**
 * Reads the rows of every listed asset at once, from the database only: three statements in one read snapshot, whatever
 * the number of accounts. Of a series it reads the two ends by the primary key, and all points only for Bitcoin, the one asset whose
 * series may hold simulated beside real points (docs/asset-prices.md, "Simulator"). The same rows always come in the same
 * order, so two reads can be compared.
 */
@Injectable()
export class AssetStateStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /** In one snapshot: the three statements see one committed state, so the rows of an asset belong together. */
  read(): Promise<AssetRows[]> {
    return inSnapshot(this.dataSource, (db) => this.readWith(db));
  }

  private async readWith(db: Queryable): Promise<AssetRows[]> {
    const listed: {
      asset: string;
      price_asset: string;
      source: PriceSourceRow['source'];
      quote_asset: string | null;
      test_value: boolean;
      contract_price: string | null;
      contract_time: Date | null;
      contract_simulated: boolean;
    }[] = await db.query(
      `SELECT s."asset", s."price_asset", s."source", s."quote_asset", s."test_value",
         c."price"::text AS "contract_price", c."source_time" AS "contract_time", c."simulated" AS "contract_simulated"
       FROM "price_source" AS s LEFT JOIN "price_contract_quote" AS c ON c."price_asset" = s."price_asset"
       WHERE s."price_asset" IS NOT NULL ORDER BY s."asset"`,
    );
    const quotes: {
      asset: string;
      currency: string;
      price: number;
      source_time: Date;
      synced_at: Date;
      simulated: boolean;
    }[] = await db.query(
      `SELECT "asset", "currency", "price", "source_time", "synced_at", "simulated" FROM "price_quote"
       WHERE "asset" IN (SELECT "price_asset" FROM "price_source") ORDER BY "asset", "currency"`,
    );
    const series: {
      asset: string;
      currency: string;
      resolution: PricePeriod;
      oldest: string | number;
      newest: string | number;
      synced_at: Date;
      some_simulated: boolean;
      all_simulated: boolean;
    }[] = await db.query(
      `SELECT k."asset", c."currency", r."resolution", extract(epoch FROM o."time")::bigint AS "oldest",
         extract(epoch FROM n."time")::bigint AS "newest", n."synced_at",
         coalesce(b."some", n."simulated") AS "some_simulated", coalesce(b."all", n."simulated") AS "all_simulated"
       FROM (SELECT DISTINCT "price_asset" AS "asset" FROM "price_source" WHERE "price_asset" IS NOT NULL) AS k
       CROSS JOIN unnest($1::text[]) AS c("currency")
       CROSS JOIN unnest($2::text[]) AS r("resolution")
       CROSS JOIN LATERAL (
         SELECT p."time", p."synced_at", p."simulated" FROM "price_point" AS p
         WHERE p."asset" = k."asset" AND p."currency" = c."currency" AND p."resolution" = r."resolution"
         ORDER BY p."time" DESC LIMIT 1
       ) AS n
       CROSS JOIN LATERAL (
         SELECT p."time" FROM "price_point" AS p
         WHERE p."asset" = k."asset" AND p."currency" = c."currency" AND p."resolution" = r."resolution"
         ORDER BY p."time" LIMIT 1
       ) AS o
       LEFT JOIN (
         SELECT p."asset", p."currency", p."resolution", bool_or(p."simulated") AS "some", bool_and(p."simulated") AS "all"
         FROM "price_point" AS p WHERE p."asset" = $3 GROUP BY p."asset", p."currency", p."resolution"
       ) AS b ON b."asset" = k."asset" AND b."currency" = c."currency" AND b."resolution" = r."resolution"
       ORDER BY k."asset", c."currency", r."resolution"`,
      [PRICE_CURRENCIES, PRICE_PERIODS, PRICE_ASSET],
    );
    return listed.map((row) => ({
      asset: row.asset,
      listed: {
        priceAsset: row.price_asset,
        source: row.source,
        quoteAsset: row.quote_asset,
        testValue: row.test_value,
      },
      quotes: quotes
        .filter((quote) => quote.asset === row.price_asset)
        .map((quote) => ({
          currency: quote.currency,
          price: Number(quote.price),
          sourceTime: new Date(quote.source_time),
          syncedAt: new Date(quote.synced_at),
          simulated: quote.simulated,
        })),
      // A row without a price is a contract that was read and has none; no row, one that was never read.
      contract: !row.contract_time
        ? null
        : {
            price: row.contract_price,
            sourceTime: new Date(row.contract_time),
            simulated: row.contract_simulated,
          },
      series: series
        .filter((ends) => ends.asset === row.price_asset)
        .map((ends) => ({
          currency: ends.currency,
          period: ends.resolution,
          oldest: Number(ends.oldest),
          newest: Number(ends.newest),
          syncedAt: new Date(ends.synced_at),
          ...(ends.some_simulated ? { simulated: ends.all_simulated ? 'all' : 'some' } : {}),
        })),
    }));
  }
}
