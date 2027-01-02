import { PRICE_CURRENCIES, PRICE_PERIODS } from '../../src/prices/price-periods';
import { HttpJsonClient } from '../../src/sync/prices/http-json';
import { UNLIMITED } from '../../src/sync/prices/history-budget';
import { historyUrl, quoteUrlOf } from '../../src/sync/prices/price-config';
import { SeriesPoint, parseMarketChart, parseSimplePrice } from '../../src/sync/prices/price-parsers';
import { PERIOD_STEP_SECONDS, headWrite, seriesHoles } from '../../src/sync/prices/price-series';
import {
  PriceSimulator,
  SIMULATED_MAX_DAYS,
  SIMULATED_PRICE_CONFIG,
  SIMULATED_PRICE_ENVIRONMENTS,
  simulatedPrice,
} from '../../src/sync/prices/price-simulator';
import type { PriceSource } from '../../src/sync/prices/price-writer';
import { HISTORY_DAYS, QUOTE_JOB, historyJobName, priceJobs } from '../../src/sync/prices/prices.module';
import { UncachedRequests } from '../../src/sync/prices/source-requests';
import { MemoryLogger, RecordingDb } from './support/fakes';

// 25 s into a minute, 3 min 25 s into a step of 5 minutes.
const NOW_S = 1_800_000_205;
const NOW = NOW_S * 1000;
const DAY = 86_400;

const chartUrl = (currency: string, days: string, coin?: string) =>
  new URL(historyUrl(SIMULATED_PRICE_CONFIG.historyTemplate, currency, days, coin));

const BTC: PriceSource = { asset: 'btc', marketId: 'bitcoin', simulatedUsd: 88_000 };
const GRT: PriceSource = { asset: 'GRT', marketId: 'the-graph', simulatedUsd: 0.06 };
const FPS: PriceSource = { asset: 'FPS', marketId: 'FPS', simulatedUsd: 1600 };
const coins = async () => [BTC, GRT, FPS];

describe('the price simulator', () => {
  const simulator = new PriceSimulator(coins, () => NOW);

  it('stands in on dev and stg only', () => {
    expect(SIMULATED_PRICE_ENVIRONMENTS).toEqual(['dev', 'stg']);
  });

  it('answers the current price of every currency at the start of the minute', async () => {
    const parsed = parseSimplePrice(await simulator.getJson(SIMULATED_PRICE_CONFIG.quoteUrl), 'bitcoin', false, NOW);
    expect(parsed).toEqual({
      quotes: PRICE_CURRENCIES.map((currency) => ({ currency, price: simulatedPrice(currency, NOW_S - 25) })),
      sourceTime: new Date(NOW - 25_000),
      missing: [],
    });
  });

  it('answers every coin asked that it knows, and no other', async () => {
    const url = quoteUrlOf(SIMULATED_PRICE_CONFIG.quoteUrl, ['bitcoin', 'the-graph', 'unknown-coin']);
    const answer = (await simulator.getJson(url)) as Record<string, unknown>;
    expect(Object.keys(answer)).toEqual(['bitcoin', 'the-graph']);
    expect(parseSimplePrice(answer, 'the-graph', false, NOW)?.quotes).toEqual(
      PRICE_CURRENCIES.map((currency) => ({ currency, price: simulatedPrice(currency, NOW_S - 25, GRT) })),
    );
    await expect(simulator.getJson(new URL('/simple/price', url))).resolves.toEqual({});
  });

  it('moves every coin around its own base price, each at another point of its waves', () => {
    const range = (coin: PriceSource) =>
      Array.from({ length: 2000 }, (_, i) => simulatedPrice('usd', NOW_S - i * 40_000, coin) / coin.simulatedUsd);
    for (const coin of [BTC, GRT, FPS]) {
      expect(Math.min(...range(coin))).toBeGreaterThan(0.8);
      expect(Math.max(...range(coin))).toBeLessThan(1.2);
      expect(new Set(range(coin)).size).toBeGreaterThan(1000);
    }
    expect(range(FPS)[0]).not.toBeCloseTo(range(BTC)[0], 6);
    // The ratio between the currencies is that of Bitcoin.
    expect(simulatedPrice('chf', NOW_S, FPS) / simulatedPrice('usd', NOW_S, FPS)).toBeCloseTo(70 / 88, 4);
    expect(simulatedPrice('usd', NOW_S, BTC)).toBe(simulatedPrice('usd', NOW_S));
  });

  it('answers the series of the coin in the path, and refuses one it does not know', async () => {
    const { points } = parseMarketChart(await simulator.getJson(chartUrl('usd', '7', 'FPS')), true, NOW);
    expect(points.every((point) => point.price === simulatedPrice('usd', point.time, FPS))).toBe(true);
    await expect(simulator.getJson(chartUrl('usd', '7', 'unknown-coin'))).rejects.toThrow(
      'the price simulator knows no such coin',
    );
  });

  it('takes the clock by default', async () => {
    // The clock is stopped: the test judges no time (A38).
    const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const answer = await new PriceSimulator(coins).getJson(SIMULATED_PRICE_CONFIG.quoteUrl);
      expect(parseSimplePrice(answer, 'bitcoin')?.sourceTime).toEqual(new Date(NOW - 25_000));
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps every price in its range, in cents, the same for the same time and moving over time', () => {
    for (const [currency, base] of [
      ['chf', 70_000],
      ['eur', 75_000],
      ['usd', 88_000],
    ] as const) {
      expect(simulatedPrice(currency, 0)).toBe(base);
      const prices = Array.from({ length: 2000 }, (_, index) => simulatedPrice(currency, NOW_S - index * 40_000));
      expect(Math.min(...prices)).toBeGreaterThan(base * 0.8);
      expect(Math.max(...prices)).toBeLessThan(base * 1.2);
      expect(new Set(prices).size).toBeGreaterThan(1000);
      expect(prices.every((price) => Number(price.toFixed(2)) === price)).toBe(true);
      expect(simulatedPrice(currency, NOW_S)).toBe(prices[0]);
    }
  });

  it.each(PRICE_PERIODS)('answers a series without a hole for period %s', async (period) => {
    const step = PERIOD_STEP_SECONDS[period];
    const days = HISTORY_DAYS[period] === 'max' ? SIMULATED_MAX_DAYS : Number(HISTORY_DAYS[period]);
    const { points } = parseMarketChart(await simulator.getJson(chartUrl('eur', HISTORY_DAYS[period])));
    expect(points).toHaveLength((days * DAY) / step + 1);
    expect(points[points.length - 1].time).toBe(Math.floor(NOW_S / step) * step);
    expect(points.every((point, index) => index === 0 || point.time - points[index - 1].time === step)).toBe(true);
    expect(points.every((point) => point.price === simulatedPrice('eur', point.time))).toBe(true);
    expect(seriesHoles(points, period, NOW_S)).toEqual([]);
  });

  it('refuses a currency the wallet has not', async () => {
    await expect(simulator.getJson(chartUrl('gbp', '1'))).rejects.toThrow('the price simulator knows no such currency');
  });

  it('has a configuration no request can be made with', async () => {
    const fetchImpl = jest.fn();
    const { quoteUrl, access } = SIMULATED_PRICE_CONFIG;
    await expect(new HttpJsonClient(fetchImpl).getJson(quoteUrl, access, 1)).rejects.toThrow('refused request');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('feeds the price jobs: a price, and full series that the price extends and that are asked for once', async () => {
    const stored = new Map<string, SeriesPoint[]>();
    const writer = {
      sources: jest.fn(async () => [BTC]),
      saveQuotes: jest.fn(async () => undefined),
      series: jest.fn(async (_asset: string, currency: string, period: string) => {
        return stored.get(`${currency}/${period}`) ?? [];
      }),
      addPoints: jest.fn(async (_asset: string, currency: string, period: string, points: readonly SeriesPoint[]) => {
        stored.set(`${currency}/${period}`, [...points]);
      }),
      prune: jest.fn(async () => undefined),
      dropOtherSource: jest.fn(async () => undefined),
    };
    const asked = jest.spyOn(simulator, 'getJson');
    // The simulator has no cache: nothing is recorded, and the answer is read at the time of the database.
    const requests = new UncachedRequests(new RecordingDb(() => [{ now: new Date(NOW) }]));
    const tools = { budget: UNLIMITED, requests, log: new MemoryLogger(), retry: jest.fn(), now: () => NOW };
    const jobs = priceJobs(SIMULATED_PRICE_CONFIG, simulator, writer, tools);
    const run = (name: string) => jobs.find((job) => job.name === name)?.run();

    await expect(run(QUOTE_JOB)).resolves.toEqual({ lagSeconds: 25 });
    expect(writer.saveQuotes).toHaveBeenCalledWith([
      {
        asset: 'btc',
        quotes: PRICE_CURRENCIES.map((currency) => ({ currency, price: simulatedPrice(currency, NOW_S - 25) })),
        sourceTime: new Date(NOW - 25_000),
        readAt: new Date(NOW),
      },
    ]);
    asked.mockClear();
    for (const period of PRICE_PERIODS) {
      await run(historyJobName(period));
      await run(historyJobName(period));
      for (const currency of PRICE_CURRENCIES) {
        const points = stored.get(`${currency}/${period}`) as SeriesPoint[];
        expect(seriesHoles(points, period, NOW_S)).toEqual([]);
        // The current price enters the filled series at once.
        expect(headWrite(points[points.length - 1].time, NOW_S - 25, PERIOD_STEP_SECONDS[period])).toEqual({
          remove: null,
        });
      }
    }
    expect(asked).toHaveBeenCalledTimes(PRICE_PERIODS.length * PRICE_CURRENCIES.length);
    asked.mockRestore();
  });
});
