import {
  ALL_MIN_STEP_SECONDS,
  MAX_PORTFOLIO_POINTS,
  PORTFOLIO_CURRENCIES,
  PORTFOLIO_PERIODS,
  PORTFOLIO_STEP_SECONDS,
  PortfolioCurrency,
  PortfolioPeriod,
  PortfolioState,
} from '../../portfolio/portfolio-model';
import { PERIOD_SECONDS, PricePoint, priceAt } from '../../prices/price-history';

/** The net change of a holding through one confirmed transaction (in the asset's smallest unit) at its block time. */
export type LedgerEntry = { time: number; amount: bigint };

/** What a source knows of one holding of an account (one asset of one source). */
export type HoldingInput = {
  /** The key of the asset registry, `<network id>:<symbol>`. */
  assetId: string;
  source: string;
  /** Decimal places of the smallest unit. */
  decimals: number;
  /** A test network: valued with the price of the main asset and flagged, as `balance-history` does. */
  testValue: boolean;
  /** The asset of the price rows (`price_quote`, `price_point`), or null when the asset has no price. */
  priceAsset: string | null;
  /**
   * Null while the initial synchronization of at least one wallet of the holding is not finished: its balance is not
   * known and is never answered as 0.
   */
  data: HoldingData | null;
};

/** What a source knows of a holding once every wallet of it is synced. */
export type HoldingData = {
  /** The current balance (confirmed and unconfirmed), as the `account` route answers it. */
  balance: bigint;
  /** The confirmed transactions, each once, in any order. */
  ledger: readonly LedgerEntry[];
  /** False while the source is behind (see `stale` of `PortfolioState`). */
  complete: boolean;
};

/** The prices the sync service keeps, keyed by {@link quoteKey} and {@link seriesKey}. */
export type PortfolioPrices = {
  quotes: ReadonlyMap<string, number>;
  /** Oldest first, never empty. */
  series: ReadonlyMap<string, readonly PricePoint[]>;
};

export const quoteKey = (asset: string, currency: PortfolioCurrency) => `${asset}:${currency}`;
export const seriesKey = (asset: string, currency: PortfolioCurrency, period: PortfolioPeriod) =>
  `${asset}:${currency}:${period}`;

export type CurrencyValues = Record<PortfolioCurrency, number | null>;

export type HoldingPoint = { time: number; balance: bigint; values: CurrencyValues };
export type TotalPoint = { time: number; values: CurrencyValues };

export type ComputedHolding = {
  assetId: string;
  source: string;
  state: PortfolioState;
  testValue: boolean;
  /** Null exactly while the state is `syncing`. */
  balance: bigint | null;
  values: CurrencyValues;
  /** Per period, oldest first; empty while the state is `syncing`. */
  points: Record<PortfolioPeriod, HoldingPoint[]>;
};

export type ComputedPortfolio = {
  holdings: ComputedHolding[];
  totals: CurrencyValues;
  /** Per period, oldest first; a value is null when a holding's value at that time is not known. */
  totalPoints: Record<PortfolioPeriod, TotalPoint[]>;
};

/**
 * The times of the stored points of a period, oldest first, the last one `now` (the current point). A fixed period has
 * the multiples of its step within it; `all` starts at the step before `firstActivity` (the oldest transaction of the
 * account) with the smallest step of {@link ALL_MIN_STEP_SECONDS} times a power of two that keeps it within
 * {@link MAX_PORTFOLIO_POINTS}, and is only `now` without a transaction. The steps are multiples of each other and
 * aligned to Unix time 0, so the points of all accounts and holdings fall on the same times.
 */
export function periodTimes(period: PortfolioPeriod, now: number, firstActivity: number | null): number[] {
  let step: number;
  let first: number;
  if (period === 'all') {
    if (firstActivity === null || firstActivity >= now) {
      return [now];
    }
    step = ALL_MIN_STEP_SECONDS;
    while (Math.floor(now / step) - Math.floor(firstActivity / step) + 1 > MAX_PORTFOLIO_POINTS - 1) {
      step *= 2;
    }
    first = Math.floor(firstActivity / step);
  } else {
    step = PORTFOLIO_STEP_SECONDS[period];
    first = Math.floor((now - (PERIOD_SECONDS[period] as number)) / step) + 1;
  }
  const times: number[] = [];
  for (let index = first; index * step < now; index += 1) {
    times.push(index * step);
  }
  times.push(now);
  return times;
}

/** The value of `amount` smallest units at `price`, rounded to 2 decimals. */
export function fiatValue(amount: bigint, decimals: number, price: number): number {
  return Math.round((Number(amount) / 10 ** decimals) * price * 100) / 100;
}

const noValues = (): CurrencyValues => ({ chf: null, eur: null, usd: null });

const perPeriod = <T>(build: (period: PortfolioPeriod) => T): Record<PortfolioPeriod, T> =>
  Object.fromEntries(PORTFOLIO_PERIODS.map((period) => [period, build(period)])) as Record<PortfolioPeriod, T>;

/**
 * The balance at each time: the confirmed transactions up to it, and the current balance at the last time (`now`). A
 * spend can carry an earlier block time than its funding (block times are not ordered by height); the short negative
 * dip this gives is 0, as in `balance-history`.
 */
function balancesAt(times: readonly number[], ledger: readonly LedgerEntry[], current: bigint): bigint[] {
  const sorted = [...ledger].sort((a, b) => a.time - b.time);
  const balances: bigint[] = [];
  let running = 0n;
  let next = 0;
  times.forEach((time, index) => {
    if (index === times.length - 1) {
      balances.push(current > 0n ? current : 0n);
      return;
    }
    while (next < sorted.length && sorted[next].time <= time) {
      running += sorted[next].amount;
      next += 1;
    }
    balances.push(running > 0n ? running : 0n);
  });
  return balances;
}

function holdingState(input: HoldingInput): PortfolioState {
  if (input.data === null) {
    return 'syncing';
  }
  return input.data.complete ? 'synced' : 'stale';
}

function computeHolding(
  input: HoldingInput,
  prices: PortfolioPrices,
  times: Record<PortfolioPeriod, number[]>,
): ComputedHolding {
  const state = holdingState(input);
  const { data, priceAsset } = input;
  if (data === null) {
    return {
      assetId: input.assetId,
      source: input.source,
      state,
      testValue: input.testValue,
      balance: null,
      values: noValues(),
      points: perPeriod(() => []),
    };
  }
  const values = noValues();
  for (const currency of PORTFOLIO_CURRENCIES) {
    const quote = priceAsset === null ? undefined : prices.quotes.get(quoteKey(priceAsset, currency));
    values[currency] = quote === undefined ? null : fiatValue(data.balance, input.decimals, quote);
  }
  const points = perPeriod((period) => {
    const balances = balancesAt(times[period], data.ledger, data.balance);
    return times[period].map((time, index): HoldingPoint => {
      const pointValues = noValues();
      for (const currency of PORTFOLIO_CURRENCIES) {
        const series = priceAsset === null ? undefined : prices.series.get(seriesKey(priceAsset, currency, period));
        pointValues[currency] =
          series === undefined ? null : fiatValue(balances[index], input.decimals, priceAt(series, time));
      }
      return { time, balance: balances[index], values: pointValues };
    });
  });
  return {
    assetId: input.assetId,
    source: input.source,
    state,
    testValue: input.testValue,
    balance: data.balance,
    values,
    points,
  };
}

/** The sum of the values, rounded to 2 decimals, or null when one of them is not known. */
function sumValues(values: readonly (number | null)[]): number | null {
  let sum = 0;
  for (const value of values) {
    if (value === null) {
      return null;
    }
    sum += value;
  }
  return Math.round(sum * 100) / 100;
}

/**
 * The series of one account at `now` (Unix seconds): per holding its current balance and value and its points per
 * period, and the total of all holdings. Every holding gets the same times, so a total point is the sum of the holdings'
 * points at that time; it is null in a currency while a holding's value there is not known (a holding that syncs, an
 * asset without price, or a price series not stored yet), never a sum that leaves a holding out.
 */
export function computePortfolio(
  inputs: readonly HoldingInput[],
  prices: PortfolioPrices,
  now: number,
): ComputedPortfolio {
  const firstActivity = inputs.reduce<number | null>((first, input) => {
    for (const entry of input.data?.ledger ?? []) {
      first = first === null ? entry.time : Math.min(first, entry.time);
    }
    return first;
  }, null);
  const times = perPeriod((period) => periodTimes(period, now, firstActivity));
  const holdings = inputs.map((input) => computeHolding(input, prices, times));

  const totals = noValues();
  for (const currency of PORTFOLIO_CURRENCIES) {
    totals[currency] = sumValues(holdings.map((holding) => holding.values[currency]));
  }
  const totalPoints = perPeriod((period) =>
    times[period].map((time, index): TotalPoint => {
      const values = noValues();
      for (const currency of PORTFOLIO_CURRENCIES) {
        // A holding that syncs has no points: its value is not known.
        const at = holdings.map((holding) => holding.points[period][index]?.values[currency] ?? null);
        values[currency] = sumValues(at);
      }
      return { time, values };
    }),
  );
  return { holdings, totals, totalPoints };
}
