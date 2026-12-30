import {
  MAX_PORTFOLIO_POINTS,
  PORTFOLIO_PERIODS,
  countedHoldings,
  isPortfolioPeriod,
  totalIsTestValue,
} from '../../src/portfolio/portfolio-model';
import {
  HoldingInput,
  PortfolioPrices,
  computePortfolio,
  fiatValue,
  periodTimes,
  quoteKey,
  roundCents,
  seriesKey,
  seriesVersions,
} from '../../src/sync/portfolio/portfolio-series';

const DAY = 24 * 60 * 60;
// A time on no step boundary, so the current point is a point of its own.
const NOW = 1_800_000_123;

const btc = (data: HoldingInput['data'], overrides: Partial<HoldingInput> = {}): HoldingInput => ({
  assetId: 'Bitcoin:BTC',
  source: 'chain',
  decimals: 8,
  testValue: false,
  priceAsset: 'btc',
  data,
  ...overrides,
});

/** One price per currency and period, and a current price, all of `price`, except `missing`. */
function prices(price: number, missing: string[] = []): PortfolioPrices {
  const quotes = new Map<string, number>();
  const series = new Map<string, { time: number; price: number }[]>();
  for (const currency of ['chf', 'eur', 'usd'] as const) {
    if (!missing.includes(quoteKey('btc', currency))) {
      quotes.set(quoteKey('btc', currency), price);
    }
    for (const period of PORTFOLIO_PERIODS) {
      if (!missing.includes(seriesKey('btc', currency, period))) {
        series.set(seriesKey('btc', currency, period), [{ time: NOW - 400 * DAY, price }]);
      }
    }
  }
  return { quotes, series };
}

describe('periodTimes', () => {
  it.each([
    ['1d', 1, 900],
    ['1w', 7, 7200],
    ['1m', 30, 28_800],
    ['1y', 365, 4 * DAY],
  ] as const)('stores the steps of %s within the period and the current point', (period, days, step) => {
    const times = periodTimes(period, NOW, null);
    // 96, 84, and 90 steps; a year has 91 or 92 steps of 4 days, depending on where the grid falls.
    expect(times.length - 1).toBeGreaterThanOrEqual(Math.floor((days * DAY) / step));
    expect(times.length - 1).toBeLessThanOrEqual(Math.ceil((days * DAY) / step));
    expect(times[times.length - 1]).toBe(NOW);
    expect(times.slice(0, -1).every((time) => time % step === 0)).toBe(true);
    expect(times[0]).toBeGreaterThan(NOW - days * DAY);
    expect(times.length).toBeLessThanOrEqual(MAX_PORTFOLIO_POINTS);
  });

  it('has no step point at now itself', () => {
    const now = 1_800_000_000; // a multiple of 900
    const times = periodTimes('1d', now, null);
    expect(times.filter((time) => time === now)).toHaveLength(1);
    expect(times).toHaveLength(96);
  });

  it('answers only the current point of all without any transaction or with one in the future', () => {
    expect(periodTimes('all', NOW, null)).toEqual([NOW]);
    expect(periodTimes('all', NOW, NOW + 10)).toEqual([NOW]);
  });

  it('doubles the step of all until the whole history fits', () => {
    const short = periodTimes('all', NOW, NOW - 10 * DAY);
    expect(short[0] % DAY).toBe(0);
    expect(short[0]).toBeLessThanOrEqual(NOW - 10 * DAY);
    expect(short).toHaveLength(12);
    const long = periodTimes('all', NOW, NOW - 3000 * DAY);
    expect(long.length).toBeLessThanOrEqual(MAX_PORTFOLIO_POINTS);
    expect(long[1] - long[0]).toBe(32 * DAY);
    expect(long[0]).toBeLessThanOrEqual(NOW - 3000 * DAY);
  });
});

describe('fiatValue', () => {
  it('values smallest units at a price, rounded to 2 decimals', () => {
    expect(fiatValue(150_000_000n, 8, 60_000)).toBe(90_000);
    expect(fiatValue(1n, 8, 60_000)).toBe(0);
    expect(fiatValue(12_345n, 2, 1)).toBe(123.45);
  });

  it('rounds half a cent up', () => {
    expect(roundCents(0.125)).toBe(0.13);
    expect(roundCents(2.5)).toBe(2.5);
    expect(roundCents(0.004)).toBe(0);
  });
});

describe('seriesVersions', () => {
  const series = (points: [number, number][]) =>
    new Map([
      [seriesKey('btc', 'chf', '1d'), points.map(([time, price]) => ({ time, price }))],
      [seriesKey('btc', 'chf', 'all'), points.map(([time, price]) => ({ time, price }))],
    ]);

  it('changes only when a price at a stored grid time changes', () => {
    const base = seriesVersions(series([[NOW - 2 * DAY, 10]]), NOW);
    expect(base).toHaveLength(2);
    // A rewritten series with a new point after the last grid time moves no stored point.
    expect(
      seriesVersions(
        series([
          [NOW - 2 * DAY, 10],
          [NOW - 10, 11],
        ]),
        NOW,
      ),
    ).toEqual(base);
    // A price that a step point of 1d reads changes the version of 1d, not that of all.
    const moved = seriesVersions(
      series([
        [NOW - 2 * DAY, 10],
        [NOW - 3600, 11],
      ]),
      NOW,
    );
    expect(moved[0]).not.toBe(base[0]);
    expect(moved[1]).toBe(base[1]);
    // A new day of all, and an older first price, change the version of all.
    expect(seriesVersions(series([[NOW - 2 * DAY, 10]]), NOW + DAY)[1]).not.toBe(base[1]);
    expect(
      seriesVersions(
        series([
          [NOW - 3 * DAY, 9],
          [NOW - 2 * DAY, 10],
        ]),
        NOW,
      )[1],
    ).not.toBe(base[1]);
  });
});

describe('isPortfolioPeriod', () => {
  it('knows the chart periods only', () => {
    expect(isPortfolioPeriod('1w')).toBe(true);
    expect(isPortfolioPeriod('2w')).toBe(false);
    expect(isPortfolioPeriod(1)).toBe(false);
  });
});

describe('computePortfolio', () => {
  it('reconstructs the balance over time from the ledger and values it with the stored prices', () => {
    const ledger = [
      { time: NOW - 3 * DAY, amount: 200_000_000n },
      { time: NOW - DAY / 2, amount: -50_000_000n },
    ];
    const portfolio = computePortfolio([btc({ balance: 160_000_000n, ledger, complete: true })], prices(50_000), NOW);
    const [holding] = portfolio.holdings;
    expect(holding).toMatchObject({ assetId: 'Bitcoin:BTC', source: 'chain', state: 'synced', balance: 160_000_000n });
    expect(holding.values).toEqual({ chf: 80_000, eur: 80_000, usd: 80_000 });
    expect(portfolio.totals).toEqual({ chf: 80_000, eur: 80_000, usd: 80_000 });

    const week = holding.points['1w'];
    // Before the first transaction 0, between the two 2 BTC, after the spend 1.5 BTC, now the current balance with the
    // unconfirmed part.
    expect(week[0].balance).toBe(0n);
    expect(week.find((point) => point.time > NOW - 3 * DAY)?.balance).toBe(200_000_000n);
    expect(week[week.length - 2].balance).toBe(150_000_000n);
    expect(week[week.length - 1]).toEqual({
      time: NOW,
      balance: 160_000_000n,
      values: { chf: 80_000, eur: 80_000, usd: 80_000 },
    });
    expect(portfolio.totalPoints['1w'].map((point) => point.time)).toEqual(week.map((point) => point.time));
    expect(portfolio.totalPoints['1w'][week.length - 2].values.chf).toBe(75_000);
    // `all` starts at the first transaction.
    expect(holding.points.all[0].time).toBeLessThanOrEqual(NOW - 3 * DAY);
    expect(holding.points.all[0].balance).toBe(0n);
  });

  it('shows a spend dated before its funding as 0, never negative', () => {
    const portfolio = computePortfolio(
      [
        btc({
          balance: 0n,
          ledger: [
            { time: NOW - 2 * DAY, amount: -100n },
            { time: NOW - DAY, amount: 100n },
          ],
          complete: true,
        }),
      ],
      prices(1),
      NOW,
    );
    expect(portfolio.holdings[0].points['1w'].every((point) => point.balance >= 0n)).toBe(true);
    const negative = computePortfolio([btc({ balance: -5n, ledger: [], complete: true })], prices(1), NOW);
    expect(negative.holdings[0].points['1d'].at(-1)?.balance).toBe(0n);
  });

  it('never answers a holding that syncs as 0: its balance, values, and every total are null', () => {
    const synced = btc({ balance: 100_000_000n, ledger: [{ time: NOW - DAY, amount: 100_000_000n }], complete: true });
    const other = btc(null, { source: 'other' });
    const portfolio = computePortfolio([synced, other], prices(10), NOW);
    const syncing = portfolio.holdings[1];
    expect(syncing).toMatchObject({ state: 'syncing', balance: null, testValue: false });
    expect(syncing.values).toEqual({ chf: null, eur: null, usd: null });
    expect(Object.values(syncing.points).every((points) => points.length === 0)).toBe(true);
    expect(portfolio.totals).toEqual({ chf: null, eur: null, usd: null });
    for (const period of PORTFOLIO_PERIODS) {
      expect(portfolio.totalPoints[period].every((point) => point.values.chf === null)).toBe(true);
    }
    // The synced holding keeps its own values.
    expect(portfolio.holdings[0].values.chf).toBe(10);
    // A test network that syncs beside real money is not counted, so it leaves the total as it is.
    const testnet = btc(null, { assetId: 'BitcoinMutinynet:BTC', testValue: true });
    expect(computePortfolio([synced, testnet], prices(10), NOW).totals.chf).toBe(10);
    // Alone, it is counted, and the total is not known.
    expect(computePortfolio([testnet], prices(10), NOW).totals.chf).toBeNull();
  });

  it('marks a holding whose source is behind as stale and still values it', () => {
    const [holding] = computePortfolio([btc({ balance: 1n, ledger: [], complete: false })], prices(1), NOW).holdings;
    expect(holding.state).toBe('stale');
    expect(holding.balance).toBe(1n);
  });

  it('leaves a value null where its price is not stored, and so the total', () => {
    const portfolio = computePortfolio(
      [btc({ balance: 100_000_000n, ledger: [], complete: true })],
      prices(7, [quoteKey('btc', 'eur'), seriesKey('btc', 'usd', '1d')]),
      NOW,
    );
    expect(portfolio.holdings[0].values).toEqual({ chf: 7, eur: null, usd: 7 });
    expect(portfolio.totals).toEqual({ chf: 7, eur: null, usd: 7 });
    // A step point (no transaction yet: 0) is valued with the series of its period, the current point with the current
    // price.
    expect(portfolio.totalPoints['1d'].at(-2)?.values).toEqual({ chf: 0, eur: 0, usd: null });
    expect(portfolio.totalPoints['1w'].at(-2)?.values).toEqual({ chf: 0, eur: 0, usd: 0 });
    for (const period of PORTFOLIO_PERIODS) {
      expect(portfolio.totalPoints[period].at(-1)?.values).toEqual(portfolio.totals);
    }
  });

  it('values the current point with the current price and the step points with the series', () => {
    const quotes = prices(20);
    const portfolio = computePortfolio(
      [btc({ balance: 100_000_000n, ledger: [{ time: NOW - 2 * DAY, amount: 100_000_000n }], complete: true })],
      { quotes: quotes.quotes, series: prices(10).series },
      NOW,
    );
    const [holding] = portfolio.holdings;
    expect(holding).toMatchObject({ decimals: 8, priceAsset: 'btc', values: { chf: 20, eur: 20, usd: 20 } });
    expect(holding.points['1w'].at(-1)?.values.chf).toBe(20);
    expect(holding.points['1w'].at(-2)?.values.chf).toBe(10);
  });

  it('leaves an asset without price unvalued', () => {
    const portfolio = computePortfolio(
      [btc({ balance: 5n, ledger: [], complete: true }, { priceAsset: null })],
      prices(7),
      NOW,
    );
    expect(portfolio.holdings[0].values).toEqual({ chf: null, eur: null, usd: null });
    expect(portfolio.holdings[0].points['1d'].at(-1)?.values.chf).toBeNull();
  });

  it('sums the holdings at the same times and is 0 without any holding', () => {
    const portfolio = computePortfolio(
      [
        btc({ balance: 100_000_000n, ledger: [{ time: NOW - 2 * DAY, amount: 100_000_000n }], complete: true }),
        btc(
          { balance: 50_000_000n, ledger: [{ time: NOW - 20 * DAY, amount: 50_000_000n }], complete: true },
          { assetId: 'BitcoinMutinynet:BTC', testValue: true },
        ),
        btc(
          { balance: 50_000_000n, ledger: [{ time: NOW - 2 * DAY, amount: 50_000_000n }], complete: true },
          { assetId: 'Bitcoin:BTC', source: 'other' },
        ),
      ],
      prices(0.06),
      NOW,
    );
    // The test coins are listed with their value but never added to real money.
    expect(portfolio.holdings.map((holding) => holding.values.chf)).toEqual([0.06, 0.03, 0.03]);
    expect(portfolio.totals.chf).toBe(0.09);
    expect(portfolio.totalPoints['1w'].at(-1)?.values.chf).toBe(0.09);
    expect(portfolio.totalPoints.all[0].values.chf).toBe(0);
    // Both holdings share the times of `all`, which start at the older transaction.
    expect(portfolio.holdings[0].points.all.map((point) => point.time)).toEqual(
      portfolio.holdings[1].points.all.map((point) => point.time),
    );
    expect(portfolio.holdings[0].points.all[0].time).toBeLessThanOrEqual(NOW - 20 * DAY);
    // An account with test coins only: their total, a test value.
    const testOnly = computePortfolio(
      [
        btc(
          { balance: 50_000_000n, ledger: [{ time: NOW - 20 * DAY, amount: 50_000_000n }], complete: true },
          { assetId: 'BitcoinMutinynet:BTC', testValue: true },
        ),
        btc(
          { balance: 100_000_000n, ledger: [{ time: NOW - 2 * DAY, amount: 100_000_000n }], complete: true },
          { assetId: 'BitcoinRegtest:BTC', testValue: true },
        ),
      ],
      prices(0.06),
      NOW,
    );
    expect(testOnly.totals.chf).toBe(0.09);
    expect(testOnly.totalPoints['1w'].at(-1)?.values.chf).toBe(0.09);
    const empty = computePortfolio([], prices(1), NOW);
    expect(empty.totals).toEqual({ chf: 0, eur: 0, usd: 0 });
    expect(empty.totalPoints.all).toEqual([{ time: NOW, values: { chf: 0, eur: 0, usd: 0 } }]);
  });
});

describe('the holdings a total counts', () => {
  const real = { id: 'btc', testValue: false };
  const fiat = { id: 'fiat', testValue: false };
  const mutinynet = { id: 'mutinynet', testValue: true };
  const regtest = { id: 'regtest', testValue: true };

  it('never adds test coins to real money', () => {
    expect(countedHoldings([real, mutinynet, fiat])).toEqual([real, fiat]);
    expect(countedHoldings([mutinynet, real])).toEqual([real]);
    expect(countedHoldings([mutinynet, regtest])).toEqual([mutinynet, regtest]);
    expect(countedHoldings([])).toEqual([]);
  });

  it('calls a total a test value only when it counts test networks alone', () => {
    expect(totalIsTestValue([mutinynet, regtest])).toBe(true);
    expect(totalIsTestValue([mutinynet, real])).toBe(false);
    expect(totalIsTestValue([real])).toBe(false);
    expect(totalIsTestValue([])).toBe(false);
  });
});
