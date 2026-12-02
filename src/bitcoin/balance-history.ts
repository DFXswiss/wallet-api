import { MAX_HISTORY_POINTS, PricePoint, priceAt } from '../prices/price-history';

/** The wallet's net change in sats through one confirmed transaction, at its block time (Unix seconds). */
export type TimedNet = { time: number; net: number };

export type BalancePoint = {
  /** Unix seconds. */
  time: number;
  /** Balance in sats as a decimal string. */
  btc: string;
  /** Balance valued at the BTC price at `time`, rounded to 2 decimals. */
  fiat: number;
};

export type BalanceTimelineInput = {
  /** Unix seconds; the last point. */
  now: number;
  /** Unix seconds of the period start, or `null` for `all` (from the oldest transaction). */
  periodStart: number | null;
  /** Confirmed balance of the wallet in sats. */
  confirmed: number;
  /** Confirmed plus unconfirmed balance in sats (the balance of `account`). */
  total: number;
  /** The wallet's confirmed transactions, each counted once, in any order. */
  nets: readonly TimedNet[];
  /** BTC price series, oldest first, not empty. */
  prices: readonly PricePoint[];
  maxPoints?: number;
};

function gridTimes(start: number, now: number, maxPoints: number): number[] {
  if (start >= now || maxPoints <= 1) {
    return [now];
  }
  const times: number[] = [];
  const step = (now - start) / (maxPoints - 1);
  for (let index = 0; index < maxPoints - 1; index += 1) {
    const time = Math.round(start + index * step);
    if (times.length === 0 || times[times.length - 1] !== time) {
      times.push(time);
    }
  }
  if (times[times.length - 1] !== now) {
    times.push(now);
  }
  return times;
}

function fiatValue(sats: number, price: number): number {
  return Math.round((sats / 100_000_000) * price * 100) / 100;
}

/**
 * Reconstructs the balance backwards from the current one: at a time `t` before now, the balance is the confirmed
 * balance minus the net change of every confirmed transaction with a block time after `t`. The last point (now) is
 * the confirmed plus unconfirmed balance, like `account`. The points are evenly spaced from the period start (for
 * `all`: the oldest transaction, or the first price without transactions) to now, at most `maxPoints`.
 */
export function buildBalanceTimeline(input: BalanceTimelineInput): BalancePoint[] {
  const maxPoints = input.maxPoints ?? MAX_HISTORY_POINTS;
  const nets = [...input.nets].sort((a, b) => b.time - a.time);

  let start: number;
  if (input.periodStart !== null) {
    start = input.periodStart;
  } else if (nets.length > 0) {
    start = nets[nets.length - 1].time;
  } else {
    start = input.prices[0].time;
  }
  const times = gridTimes(Math.min(start, input.now), input.now, maxPoints);

  const balances: number[] = new Array(times.length);
  balances[times.length - 1] = Math.max(0, input.total);
  let running = input.confirmed;
  let next = 0;
  for (let index = times.length - 2; index >= 0; index -= 1) {
    while (next < nets.length && nets[next].time > times[index]) {
      running -= nets[next].net;
      next += 1;
    }
    // Block times are not strictly ordered by height, so a spend can carry an earlier time than its funding; the
    // short negative dip this gives is shown as 0.
    balances[index] = Math.max(0, running);
  }

  return times.map((time, index) => ({
    time,
    btc: String(balances[index]),
    fiat: fiatValue(balances[index], priceAt(input.prices, time)),
  }));
}
