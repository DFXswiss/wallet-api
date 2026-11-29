import { MAX_HISTORY_POINTS, PricePoint, priceAt } from '../prices/price-history';
import { EsploraTx, EsploraTxEnd } from './account-view';

/** Confirmed transactions per Esplora `address/:address/txs/chain[/:last_seen_txid]` page. */
export const ESPLORA_CHAIN_PAGE_SIZE = 25;

/**
 * Esplora pages read per address for a balance history (25 confirmed transactions each). When an address has more
 * transactions that may lie inside the period, the history starts later than the period and `complete` is `false`.
 */
export const BALANCE_HISTORY_MAX_PAGES_PER_ADDRESS = 4;

/**
 * How much later than a block's time the time of a lower (older) block is assumed to be at most. Block times are not
 * ordered by height: a block may be up to 2 hours ahead of the network time and only needs to be later than the
 * median of the 11 blocks before it, which lags about an hour behind. An unread older transaction therefore lies at
 * most this long after the block time of the oldest block read (by height), not after the earliest block time read.
 */
export const BLOCK_TIME_SKEW_SECONDS = 3 * 3600;

export type AddressChainHistory = {
  address: string;
  /** Confirmed balance in sats (Esplora `chain_stats`). */
  confirmed: number;
  /** Unconfirmed change in sats (Esplora `mempool_stats`); negative while a spend is in the mempool. */
  unconfirmed: number;
  /** Confirmed transactions read for the address, each with a block time. */
  transactions: EsploraTx[];
  /**
   * `null` when every confirmed transaction inside the period was read. Otherwise the block time of the last
   * transaction read (the oldest block read, by height) plus `BLOCK_TIME_SKEW_SECONDS`: no unread transaction lies
   * after it, so the balance is known exactly from this time on.
   */
  knownFrom: number | null;
};

export type BalancePoint = {
  /** Unix seconds. */
  time: number;
  /** Balance in sats as a decimal string. */
  btc: string;
  /** Balance valued at the BTC price at `time`, rounded to 2 decimals. */
  fiat: number;
};

export type BalanceTimeline = {
  points: BalancePoint[];
  /** False when the history was capped and the points start later than the period. */
  complete: boolean;
};

export type BalanceTimelineInput = {
  /** Unix seconds; the last point. */
  now: number;
  /** Unix seconds of the period start, or `null` for `all` (from the oldest transaction). */
  periodStart: number | null;
  addresses: AddressChainHistory[];
  /** BTC price series, oldest first, not empty. */
  prices: readonly PricePoint[];
  maxPoints?: number;
};

type TimedNet = { time: number; net: number };

function owned(wallet: ReadonlySet<string>) {
  return (end: EsploraTxEnd) => end.address !== null && wallet.has(end.address);
}

/** The wallet's net change per confirmed transaction, merged across addresses (a transaction counts once). */
function walletNets(addresses: AddressChainHistory[]): TimedNet[] {
  const wallet = new Set(addresses.map((entry) => entry.address));
  const isOwned = owned(wallet);
  const merged = new Map<string, EsploraTx>();
  addresses.forEach((entry) => entry.transactions.forEach((tx) => merged.set(tx.txid, tx)));
  return [...merged.values()]
    .map((tx) => {
      const spent = tx.inputs.filter(isOwned).reduce((sum, end) => sum + end.value, 0);
      const received = tx.outputs.filter(isOwned).reduce((sum, end) => sum + end.value, 0);
      return { time: tx.time as number, net: received - spent };
    })
    .sort((a, b) => b.time - a.time);
}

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
 * `all`: the oldest transaction, or the first price without transactions) to now, at most `maxPoints`. When an
 * address's history was capped, the points start at the time from which every address is known exactly (the latest
 * `knownFrom`, also for `all`) and the timeline is not complete.
 */
export function buildBalanceTimeline(input: BalanceTimelineInput): BalanceTimeline {
  const maxPoints = input.maxPoints ?? MAX_HISTORY_POINTS;
  const nets = walletNets(input.addresses);
  const confirmed = input.addresses.reduce((sum, entry) => sum + entry.confirmed, 0);
  const total = input.addresses.reduce((sum, entry) => sum + entry.confirmed + entry.unconfirmed, 0);

  const capped = input.addresses.filter((entry) => entry.knownFrom !== null).map((entry) => entry.knownFrom as number);
  const complete = capped.length === 0;

  let start: number;
  if (input.periodStart !== null) {
    start = input.periodStart;
  } else if (nets.length > 0) {
    start = nets[nets.length - 1].time;
  } else {
    start = input.prices[0].time;
  }
  if (!complete) {
    start = Math.max(start, ...capped);
  }
  const times = gridTimes(Math.min(start, input.now), input.now, maxPoints);

  const balances: number[] = new Array(times.length);
  balances[times.length - 1] = Math.max(0, total);
  let running = confirmed;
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

  return {
    complete,
    points: times.map((time, index) => ({
      time,
      btc: String(balances[index]),
      fiat: fiatValue(balances[index], priceAt(input.prices, time)),
    })),
  };
}
