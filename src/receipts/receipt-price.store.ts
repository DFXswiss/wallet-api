import type { Queryable } from '../database/read-snapshot';
import { PRICE_ASSET, PRICE_PERIODS, PriceCurrency, PricePeriod } from '../prices/price-periods';

/**
 * How far from the time of a transaction a stored price may be and still be its price, per series (`resolution` of
 * `price_point`). The sync service keeps one point per step of each series (5 minutes for `1d`, an hour for `1w` and
 * `1m`, a day for `1y` and `all`): the source's point for a step it filled, otherwise the last current price of the
 * step, and it fills the gaps of more than two steps when the source has their points, so a time is normally at most
 * one step from a point (otherwise a coarser series or no price). A price within the tolerance of the series (one step;
 * two steps, 10 minutes, for `1d`) is the price of that time; a time with no stored price that close has none, and the
 * receipt says so instead of estimating one.
 */
export const PRICE_TOLERANCE_SECONDS: Readonly<Record<PricePeriod, number>> = Object.freeze({
  '1d': 10 * 60,
  '1w': 60 * 60,
  '1m': 60 * 60,
  '1y': 24 * 60 * 60,
  all: 24 * 60 * 60,
});

/** The widest tolerance: rows farther away than this are never read. */
const MAX_TOLERANCE_SECONDS = Math.max(...Object.values(PRICE_TOLERANCE_SECONDS));

/** A stored price of one whole unit of the asset, with the time it is of and the series it comes from. */
export type StoredPrice = { price: number; time: Date; resolution: PricePeriod };

/** The point nearest to the time of each series, as read; `distance` in seconds. */
export type NearestPoint = { resolution: string; time: Date; price: number; distance: number };

/**
 * The price at a time from the nearest points of the series: the finest series (in the order of `PRICE_PERIODS`, `1d`
 * first) whose nearest point is within its tolerance, or null.
 */
export function selectStoredPrice(points: readonly NearestPoint[]): StoredPrice | null {
  for (const resolution of PRICE_PERIODS) {
    const point = points.find((candidate) => candidate.resolution === resolution);
    if (point && point.distance <= PRICE_TOLERANCE_SECONDS[resolution]) {
      return { price: point.price, time: point.time, resolution };
    }
  }
  return null;
}

/**
 * Reads the BTC prices that the sync service keeps in `price_point` for a receipt. Only reads; built on the query
 * runner of the receipt's read snapshot.
 */
export class ReceiptPriceStore {
  constructor(private readonly db: Queryable) {}

  /** True once the sync service has stored any price of `currency`. */
  async hasPrices(currency: PriceCurrency): Promise<boolean> {
    const [row] = await this.db.query(
      `SELECT EXISTS (SELECT 1 FROM "price_point" WHERE "asset" = $1 AND "currency" = $2) AS "stored"`,
      [PRICE_ASSET, currency],
    );
    return row.stored === true;
  }

  /** The stored price at `time` (see {@link selectStoredPrice}), or null. */
  async priceAt(currency: PriceCurrency, time: Date): Promise<StoredPrice | null> {
    const rows: { resolution: string; time: Date; price: number | string; distance: number | string }[] =
      await this.db.query(
        `SELECT DISTINCT ON ("resolution") "resolution", "time", "price",
           abs(extract(epoch FROM ("time" - $3::timestamptz))) AS "distance"
         FROM "price_point"
         WHERE "asset" = $1 AND "currency" = $2
           AND "time" BETWEEN $3::timestamptz - make_interval(secs => $4) AND $3::timestamptz + make_interval(secs => $4)
         ORDER BY "resolution", abs(extract(epoch FROM ("time" - $3::timestamptz))), "time"`,
        [PRICE_ASSET, currency, time, MAX_TOLERANCE_SECONDS],
      );
    return selectStoredPrice(
      rows.map((row) => ({
        resolution: row.resolution,
        time: new Date(row.time),
        price: Number(row.price),
        distance: Number(row.distance),
      })),
    );
  }
}
