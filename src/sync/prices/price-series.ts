import { PRICE_PERIOD_SECONDS, PricePeriod } from '../../prices/price-periods';
import type { SeriesPoint } from './price-parsers';

/**
 * The spacing of each series in seconds: the resolution CoinGecko `market_chart` answers for the period's `days`
 * (5 minutes for one day, an hour up to 90 days, a day beyond). A series holds one point per step.
 */
export const PERIOD_STEP_SECONDS: Readonly<Record<PricePeriod, number>> = Object.freeze({
  '1d': 5 * 60,
  '1w': 60 * 60,
  '1m': 60 * 60,
  '1y': 24 * 60 * 60,
  all: 24 * 60 * 60,
});

/**
 * A series that starts or ends more than this many steps from where it should has a hole; the source's own spacing
 * varies by a little.
 */
export const HOLE_STEPS = 3;

/**
 * Two points further apart than this many steps leave a hole. Within a shorter gap every time is at most one step from
 * a point, within the tolerance at which a receipt still takes a series' price (`src/receipts/receipt-price.store.ts`).
 */
export const GAP_STEPS = 2;

/** The step a time (Unix seconds) falls in. */
export const stepOf = (time: number, step: number): number => Math.floor(time / step);

/**
 * How the current price at `time` enters a series whose newest point is at `newest`: one point per step. In the step
 * of the newest point it takes that point's place, so the newest point follows the price until its step is over; in a
 * later step it is added, and the step before stays as it is. Not written (null): a price older than the newest point;
 * a series without a point, which the history job starts from the source; and a series whose newest point is more
 * than `HOLE_STEPS` steps back (after a stop), which stays stale, and is answered as stale, until the history job has
 * filled that gap. A shorter gap the price is written after is a hole between two points (`GAP_STEPS`) that the
 * history job fills. `remove` is the time of the point it replaces, if any. A price whose source has no history
 * (`collected`) has only these points: it starts the series, and goes on after a gap of any length.
 */
export function headWrite(
  newest: number | undefined,
  time: number,
  step: number,
  collected = false,
): { remove: number | null } | null {
  if (newest === undefined) {
    return collected ? { remove: null } : null;
  }
  if (time < newest || (!collected && time - newest > HOLE_STEPS * step)) {
    return null;
  }
  return { remove: time !== newest && stepOf(time, step) === stepOf(newest, step) ? newest : null };
}

/** The start of a period's series: older points are dropped (one close before it stays), or null for `all`. */
export function keepFrom(period: PricePeriod, now: number): number | null {
  const length = PRICE_PERIOD_SECONDS[period];
  return length === null ? null : now - length;
}

/**
 * Where a stored series (oldest first) lacks points: all of it when it is empty, the start of its period when the
 * oldest point is more than `HOLE_STEPS` steps after it, every gap of more than `GAP_STEPS` steps between two points,
 * and the end when the newest point is more than `HOLE_STEPS` steps old (the sync service was stopped). Each hole has
 * a key that stays the same while the hole does.
 */
export function seriesHoles(points: readonly SeriesPoint[], period: PricePeriod, now: number): string[] {
  if (points.length === 0) {
    return ['empty'];
  }
  const limit = HOLE_STEPS * PERIOD_STEP_SECONDS[period];
  const holes: string[] = [];
  const from = keepFrom(period, now);
  if (from !== null && points[0].time - from > limit) {
    holes.push(`before ${points[0].time}`);
  }
  const gap = GAP_STEPS * PERIOD_STEP_SECONDS[period];
  for (let index = 1; index < points.length; index++) {
    if (points[index].time - points[index - 1].time > gap) {
      holes.push(`${points[index - 1].time}-${points[index].time}`);
    }
  }
  const last = points[points.length - 1].time;
  if (now - last > limit) {
    holes.push(`after ${last}`);
  }
  return holes;
}

/**
 * True for the holes the history job asks the source for on every run: an empty series and a stale end. The current
 * price does not close them (`headWrite`), so remembering them as unfillable would keep the series as it is until a
 * restart.
 */
export function isAskedEveryRun(hole: string): boolean {
  return hole === 'empty' || hole.startsWith('after ');
}

/**
 * The points of a source answer (oldest first) for the steps that the stored series has no point in, the newest per
 * step. Stored points are never replaced: a past price does not change. The step of `now` is left to the current
 * price.
 */
export function missingPoints(
  stored: readonly SeriesPoint[],
  source: readonly SeriesPoint[],
  step: number,
  now: number,
): SeriesPoint[] {
  const taken = new Set(stored.map((point) => stepOf(point.time, step)));
  const current = stepOf(now, step);
  const byStep = new Map<number, SeriesPoint>();
  for (const point of source) {
    const at = stepOf(point.time, step);
    if (at < current && !taken.has(at)) {
      byStep.set(at, point);
    }
  }
  return [...byStep.values()];
}

/** Two series as one, oldest first. */
export function mergeSeries(a: readonly SeriesPoint[], b: readonly SeriesPoint[]): SeriesPoint[] {
  return [...a, ...b].sort((left, right) => left.time - right.time);
}
