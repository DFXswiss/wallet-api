import type { Queryable } from '../database/read-snapshot';
import { PRICE_ASSET, PRICE_PERIODS, PriceCurrency, PricePeriod } from '../prices/price-periods';

/**
 * Where a stored price comes from: `tick`, a current price the sync service fetched (`price_tick`, kept for good), or a
 * series of `price_point` (its `resolution`, the chart period).
 */
export type StoredPriceSource = 'tick' | PricePeriod;

/** The sources from finest to coarsest: a receipt takes the first that has a price near the time. */
export const STORED_PRICE_SOURCES: readonly StoredPriceSource[] = Object.freeze(['tick', ...PRICE_PERIODS]);

/**
 * How far from the time of a transaction a stored price may be and still be its price, per source. The sync service
 * stores every current price it fetches (`tick`, about one a minute; 2 minutes), and keeps one point per step of each
 * series (5 minutes for `1d`, an hour for `1w` and `1m`, a day for `1y` and `all`): CoinGecko's point for a step the
 * history job filled, otherwise the last current price of the step, and it fills the gaps of more than two steps when
 * CoinGecko has their points, so a time is normally at most one step from a point (otherwise a coarser series or no
 * price). A price within the tolerance of where it is stored (`tick` 2 minutes; a series one step, two steps or 10
 * minutes for `1d`) is the price of that time; a time with no stored price that close has none, and the receipt says
 * so instead of estimating one.
 */
export const PRICE_TOLERANCE_SECONDS: Readonly<Record<StoredPriceSource, number>> = Object.freeze({
  tick: 2 * 60,
  '1d': 10 * 60,
  '1w': 60 * 60,
  '1m': 60 * 60,
  '1y': 24 * 60 * 60,
  all: 24 * 60 * 60,
});

/** The widest tolerance: rows farther away than this are never read. */
const MAX_TOLERANCE_SECONDS = Math.max(...Object.values(PRICE_TOLERANCE_SECONDS));

/** A stored price of one whole unit of the asset, with the time it is of and the source it comes from. */
export type StoredPrice = { price: number; time: Date; source: StoredPriceSource };

/** The point nearest to the time in each source, as read; `distance` in seconds. */
export type NearestPoint = { source: string; time: Date; price: number; distance: number };

/**
 * The price at a time from the nearest points of the sources: the finest source (in the order of
 * `STORED_PRICE_SOURCES`, `tick` first) whose nearest point is within its tolerance, or null.
 */
export function selectStoredPrice(points: readonly NearestPoint[]): StoredPrice | null {
  for (const source of STORED_PRICE_SOURCES) {
    const point = points.find((candidate) => candidate.source === source);
    if (point && point.distance <= PRICE_TOLERANCE_SECONDS[source]) {
      return { price: point.price, time: point.time, source };
    }
  }
  return null;
}

/**
 * Reads the prices that the sync service keeps in `price_tick` and `price_point` for a receipt: the BTC prices, and the
 * rates of EUR and CHF that `dfx.fiat-rates` derives from them (assets `eur` and `chf`). Only reads; built on the query
 * runner of the receipt's read snapshot.
 */
export class ReceiptPriceStore {
  constructor(private readonly db: Queryable) {}

  /**
   * True once the sync service has started a series of `currency` from the source. Stored current prices alone do not
   * count: they start with the first quote, and a receipt for an older transaction would then state no rate instead
   * of answering 503 until the series is there.
   */
  async hasPrices(currency: PriceCurrency): Promise<boolean> {
    const [row] = await this.db.query(
      `SELECT EXISTS (SELECT 1 FROM "price_point" WHERE "asset" = $1 AND "currency" = $2) AS "stored"`,
      [PRICE_ASSET, currency],
    );
    return row.stored === true;
  }

  /**
   * The stored price of `asset` at `time` (see {@link selectStoredPrice}), or null: BTC by default, or `eur` and `chf`,
   * the rates the sync service derives from the BTC prices (`dfx.fiat-rates`, only `price_point` rows).
   */
  async priceAt(currency: PriceCurrency, time: Date, asset: string = PRICE_ASSET): Promise<StoredPrice | null> {
    const rows: { source: string; time: Date; price: number | string; distance: number | string }[] =
      await this.db.query(
        `SELECT DISTINCT ON ("source") "source", "time", "price",
           abs(extract(epoch FROM ("time" - $3::timestamptz))) AS "distance"
         FROM (
           SELECT 'tick' AS "source", "time", "price" FROM "price_tick"
           WHERE "asset" = $1 AND "currency" = $2
             AND "time" BETWEEN $3::timestamptz - make_interval(secs => $5)
               AND $3::timestamptz + make_interval(secs => $5)
           UNION ALL
           SELECT "resolution" AS "source", "time", "price" FROM "price_point"
           WHERE "asset" = $1 AND "currency" = $2
             AND "time" BETWEEN $3::timestamptz - make_interval(secs => $4)
               AND $3::timestamptz + make_interval(secs => $4)
         ) AS "stored"
         ORDER BY "source", abs(extract(epoch FROM ("time" - $3::timestamptz))), "time"`,
        [asset, currency, time, MAX_TOLERANCE_SECONDS, PRICE_TOLERANCE_SECONDS.tick],
      );
    return selectStoredPrice(
      rows.map((row) => ({
        source: row.source,
        time: new Date(row.time),
        price: Number(row.price),
        distance: Number(row.distance),
      })),
    );
  }
}
