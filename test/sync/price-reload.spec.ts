import { ASSET_RELOAD_CHANNEL } from '../../src/migrations/1799561500000-AssetReload';
import type { Queryable } from '../../src/sync/database';
import type { ContractWrite } from '../../src/sync/prices/contract-prices';
import { UNLIMITED_RELOADS, reloadBudget } from '../../src/sync/prices/history-budget';
import { CacheStatus, CoinNotFoundError } from '../../src/sync/prices/http-json';
import { MarketSource, SourceClient, askChart, askQuotes } from '../../src/sync/prices/market-source';
import { SOURCE_REQUEST_MS } from '../../src/sync/prices/source-requests';
import { PriceSyncConfig, readPriceSyncConfig } from '../../src/sync/prices/price-config';
import {
  PRICE_RELOAD_INTERVAL_MS,
  PRICE_RELOAD_JOB,
  PendingReload,
  PriceReloadDependencies,
  PriceReloadJob,
  PriceReloadStore,
  SOURCE_CACHE_MS,
} from '../../src/sync/prices/price-reload';
import { pricesModuleWith } from '../../src/sync/prices/prices.module';
import { SyncMetrics } from '../../src/sync/metrics';
import type { SyncContext } from '../../src/sync/sync-app';
import { pollUntil } from '../support/poll';
import { FakeListenClient, MemoryLogger, MemoryRequests, RecordingDb } from './support/fakes';

const ENV = {
  WALLET_PRICE_URL: 'https://prices.example/api/v3/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd',
  WALLET_PRICE_HISTORY_URL:
    'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency={currency}&days={days}',
  WALLET_PRICE_HOSTS: 'prices.example',
};
const NOW = Date.parse('2027-01-01T06:02:00.000Z');
const NOW_S = NOW / 1000;
const SOURCES = [
  { asset: 'btc', marketId: 'bitcoin', simulatedUsd: 88_000 },
  { asset: 'ETH', marketId: 'ethereum', simulatedUsd: 3000 },
  { asset: 'ZCHF', marketId: 'frankencoin', simulatedUsd: 1.25 },
];
const QUOTES_ASKED = `${ENV.WALLET_PRICE_URL.replace('=bitcoin', '=bitcoin,ethereum,frankencoin')}&include_last_updated_at=true`;
const CHART_ASKED = 'https://prices.example/api/v3/coins/ethereum/market_chart?vs_currency=chf&days=1';

const price = { chf: 1, eur: 2, usd: 3, last_updated_at: NOW_S };
const QUOTES = { bitcoin: price, ethereum: price, frankencoin: price };
/** Two points of steps that are over. */
const CHART = {
  prices: [
    [(NOW_S - 900) * 1000, 1],
    [(NOW_S - 600) * 1000, 2],
  ],
};

const eth = (key: string, changes: Partial<PendingReload> = {}): PendingReload => ({
  key,
  currency: 'chf',
  period: '1d',
  priceAsset: 'ETH',
  source: 'market',
  quoteAsset: null,
  ...changes,
});
const btc = (key: string, changes: Partial<PendingReload> = {}) => eth(key, { priceAsset: 'btc', ...changes });
const fps = (key: string, changes: Partial<PendingReload> = {}) =>
  eth(key, { priceAsset: 'FPS', source: 'contract', quoteAsset: 'ZCHF', ...changes });

type Setup = {
  quotes?: () => unknown;
  chart?: () => unknown;
  /** The current prices are others after they were stored. */
  isNew?: boolean;
  budget?: PriceReloadDependencies['source']['budget'];
  config?: PriceSyncConfig;
  /** The source is behind the price proxy, which says of each answer where it comes from. */
  cache?: (url: URL) => CacheStatus | Promise<CacheStatus>;
};

describe('the job of the reloads', () => {
  function setup({
    quotes = () => QUOTES,
    chart = () => CHART,
    isNew = false,
    budget = UNLIMITED_RELOADS,
    config = readPriceSyncConfig(ENV),
    cache,
  }: Setup = {}) {
    let now = NOW;
    let pending: PendingReload[] = [];
    let saved = 0;
    let stopping = false;
    const ended: unknown[] = [];
    const getJson = jest.fn(async (url: URL) => (url.pathname.endsWith('market_chart') ? chart() : quotes()));
    const reloads = {
      pending: jest.fn(async () => pending),
      end: jest.fn(async (keys: readonly string[], { result, reason }: { result: string; reason: string | null }) => {
        pending = pending.filter(({ key }) => !keys.includes(key));
        ended.push([...keys, result, reason]);
        return [...keys];
      }),
    };
    const rate = { currency: 'chf' as const, price: 2, sourceTime: new Date(NOW), syncedAt: new Date(NOW) };
    const contract = { asset: 'FPS', price: '1300', mark: 'm', time: new Date(NOW - 60_000), rates: [rate] };
    const tx = { query: jest.fn() };
    const contracts = {
      store: {
        read: jest.fn(async () => contract),
        accept: jest.fn(async (_tx: Queryable, _read: unknown): Promise<ContractWrite> => 'stored'),
        dropQuotes: jest.fn(async () => undefined),
      },
      writer: {
        saveGuarded: jest.fn(async (_prices: unknown, _sync: Date, guard: (tx: Queryable) => Promise<boolean>) =>
          guard(tx),
        ),
      },
    };
    const writer = {
      sources: jest.fn(async () => SOURCES),
      quoteState: jest.fn(async (_asset: string) => (isNew ? `state ${saved}` : 'state')),
      saveQuotes: jest.fn(async () => {
        saved += 1;
        return new Date(NOW + saved);
      }),
      series: jest.fn(async () => []),
      addPoints: jest.fn(async () => undefined),
      dropOtherSource: jest.fn(async () => undefined),
    };
    const log = new MemoryLogger();
    const stored = jest.fn();
    // The record of the requests that every job shares: another job notes its requests in `requests` as well.
    const requests = new MemoryRequests(() => now);
    const client: SourceClient = cache
      ? { getJson, getAnswer: async (url) => ({ body: await getJson(url), cache: await cache(url) }) }
      : { getJson };
    const source = { config, client, requests, writer, budget, contracts };
    const job = new PriceReloadJob({
      reloads,
      source: source as unknown as PriceReloadDependencies['source'],
      log,
      stored,
      stopping: () => stopping,
      now: () => now,
    });
    /** Runs the job for these requests and answers how they ended. */
    const reload = async (...requests: PendingReload[]) => {
      pending = requests;
      ended.length = 0;
      await job.run();
      return ended;
    };
    return {
      job,
      reloads,
      writer,
      requests,
      source,
      contracts,
      contract,
      log,
      stored,
      getJson,
      reload,
      ended,
      asked: () => getJson.mock.calls.map(([url]) => String(url)),
      pass: (ms: number) => (now += ms),
      stop: () => (stopping = true),
      left: () => pending.map(({ key }) => key),
    };
  }

  const reasons = (log: MemoryLogger) => log.entries.map(({ fields }) => [fields.reason, fields.error]);

  it('is the safety net alone once a minute, beside /health, and asks nothing without a request', async () => {
    const { job, reload, writer, getJson } = setup();
    expect([job.name, job.intervalMs, job.inHealth]).toEqual([PRICE_RELOAD_JOB, PRICE_RELOAD_INTERVAL_MS, false]);
    expect(await reload()).toEqual([]);
    expect(writer.sources).not.toHaveBeenCalled();
    expect(getJson).not.toHaveBeenCalled();
    const idle = { reloads: { pending: async () => [], end: jest.fn() }, source: null, log: new MemoryLogger() };
    await expect(new PriceReloadJob({ ...idle, stopping: () => false }).run()).resolves.toBeUndefined();
  });

  it('asks the source for the current prices like the quote job, and for the history, and stores both', async () => {
    const { reload, asked, writer, stored, log } = setup({ isNew: true });
    expect(await reload(eth('1'), eth('2'))).toEqual([['1', '2', 'changed', null]]);
    expect(asked()).toEqual([QUOTES_ASKED, CHART_ASKED]);
    const quotes = (['chf', 'eur', 'usd'] as const).map((currency) => ({ currency, price: price[currency] }));
    // Stored with the time the shared answer was read at.
    const read = { sourceTime: new Date(NOW), readAt: new Date(NOW) };
    expect(writer.saveQuotes.mock.calls).toEqual([[[{ asset: 'ETH', quotes, ...read }]]]);
    // The price of FPS follows the market prices.
    expect(stored.mock.calls).toEqual([[new Date(NOW + 1)]]);
    expect(writer.dropOtherSource.mock.calls).toEqual([['ETH', 'chf', '1d']]);
    const points = [
      { time: NOW_S - 900, price: 1 },
      { time: NOW_S - 600, price: 2 },
    ];
    expect(writer.addPoints.mock.calls).toEqual([['ETH', 'chf', '1d', points, 300]]);
    expect(log.entries).toEqual([]);
  });

  it('ends as changed for a new point alone, and as unchanged when the source has nothing new', async () => {
    const { reload, writer } = setup();
    expect(await reload(eth('1'))).toEqual([['1', 'changed', null]]);
    const same = setup();
    same.writer.series.mockResolvedValue([
      { time: NOW_S - 900, price: 1 },
      { time: NOW_S - 600, price: 2 },
    ] as never);
    expect(await same.reload(eth('1'))).toEqual([['1', 'unchanged', null]]);
    expect(writer.quoteState).toHaveBeenCalledTimes(1);
    expect(same.writer.quoteState).toHaveBeenCalledTimes(2);
  });

  it('takes no point from before the period, which would be dropped again, but any of `all`', async () => {
    const chart = () => ({ prices: [[(NOW_S - 86_400) * 1000, 1]] });
    const { reload, writer, pass } = setup({ chart });
    expect(await reload(eth('1'))).toEqual([['1', 'unchanged', null]]);
    pass(SOURCE_CACHE_MS);
    expect(await reload(eth('2', { period: 'all' }))).toEqual([['2', 'changed', null]]);
    expect(writer.addPoints.mock.calls.map(([, , , points]: unknown[]) => points)).toEqual([
      [],
      [{ time: NOW_S - 86_400, price: 1 }],
    ]);
  });

  it('does not wake the contract prices for Bitcoin, whose answer has to be whole', async () => {
    const chart = jest.fn(() => CHART as { prices: unknown[] });
    const { reload, stored, log, pass } = setup({ chart });
    expect(await reload(btc('1'))).toEqual([['1', 'changed', null]]);
    expect(stored).not.toHaveBeenCalled();
    chart.mockReturnValue({ prices: [...CHART.prices, [1, 1]] });
    pass(SOURCE_CACHE_MS);
    expect(await reload(btc('2', { period: '1w' }))).toEqual([['2', 'failed', 'source_failed']]);
    expect(reasons(log)).toEqual([['source_failed', 'malformed price history']]);
  });

  it('ends as failed with `limit` within the cache of the proxy, and compares again after it', async () => {
    const { reload, asked, pass, writer, log } = setup();
    expect(await reload(eth('1'))).toEqual([['1', 'changed', null]]);
    pass(SOURCE_CACHE_MS - 1);
    // The same series: neither its current price nor its history is compared, and nothing is stored.
    expect(await reload(eth('2'))).toEqual([['2', 'failed', 'limit']]);
    expect(reasons(log)).toEqual([
      ['limit', 'the current prices were asked for less than 60 s ago'],
      ['limit', 'the history of ETH/chf/1d was asked for less than 60 s ago'],
    ]);
    // Another series: its history is compared, its current price is not.
    expect(await reload(btc('3'))).toEqual([['3', 'failed', 'limit']]);
    expect(asked()).toHaveLength(3);
    expect(writer.saveQuotes).toHaveBeenCalledTimes(1);
    expect(writer.addPoints).toHaveBeenCalledTimes(2);
    pass(1);
    expect(await reload(eth('4'))).toEqual([['4', 'changed', null]]);
    expect(asked().slice(3)).toEqual([QUOTES_ASKED, CHART_ASKED]);
  });

  it('never ends as unchanged from an answer read before, also while the source is down', async () => {
    const quotes = jest.fn(async () => QUOTES as unknown);
    const chart = jest.fn(async () => CHART as unknown);
    const { reload, writer, pass } = setup({ quotes, chart });
    writer.series.mockResolvedValue([
      { time: NOW_S - 900, price: 1 },
      { time: NOW_S - 600, price: 2 },
    ] as never);
    // Both waited for the answer of the one request of their run.
    const first = await reload(eth('1'), btc('2'));
    expect(first).toHaveLength(2);
    expect(first).toEqual(
      expect.arrayContaining([
        ['1', 'unchanged', null],
        ['2', 'unchanged', null],
      ]),
    );
    expect(writer.saveQuotes.mock.calls.map((call) => call.length)).toEqual([1, 1]);
    // The provider is down, and a reload inside the pause asks it for nothing: it says so.
    quotes.mockRejectedValue(new Error('503'));
    chart.mockRejectedValue(new Error('503'));
    pass(59_000);
    expect(await reload(btc('3'))).toEqual([['3', 'failed', 'limit']]);
    expect([quotes.mock.calls.length, chart.mock.calls.length]).toEqual([1, 2]);
    expect(writer.saveQuotes).toHaveBeenCalledTimes(2);
    // After the pause the source is asked, and its failure is the result.
    pass(1000);
    expect(await reload(btc('4'))).toEqual([['4', 'failed', 'source_failed']]);
    expect(quotes).toHaveBeenCalledTimes(2);
    expect(chart.mock.calls.length).toBeGreaterThan(2);
    expect(writer.saveQuotes).toHaveBeenCalledTimes(2);
  });

  it('ends its first reload as `limit` when the quote job asked the same URL within the cache of the proxy', async () => {
    const { reload, source, pass, getJson, writer, log } = setup();
    const market = source as unknown as MarketSource;
    // The quote job, five seconds before the reload: the same URL, noted in the record both share.
    await askQuotes(
      market,
      SOURCES.map(({ marketId }) => marketId),
    );
    pass(5000);
    writer.series.mockResolvedValue([
      { time: NOW_S - 900, price: 1 },
      { time: NOW_S - 600, price: 2 },
    ] as never);
    // Its history was asked by nobody, so that is compared; the prices are not, and no cached answer stands in.
    expect(await reload(eth('1'))).toEqual([['1', 'failed', 'limit']]);
    expect(reasons(log)).toEqual([['limit', 'the current prices were asked for less than 60 s ago']]);
    expect(getJson.mock.calls.map(([url]) => String(url))).toEqual([QUOTES_ASKED, CHART_ASKED]);
    expect(writer.saveQuotes).not.toHaveBeenCalled();
    // Every request of the quote job moves the end of the pause: 60 s after its last answer the reload compares.
    pass(SOURCE_CACHE_MS - 5001);
    expect(await reload(eth('2', { period: '1w' }))).toEqual([['2', 'failed', 'limit']]);
    pass(1);
    expect(await reload(eth('3', { period: '1m' }))).toEqual([['3', 'unchanged', null]]);
    expect(writer.saveQuotes).toHaveBeenCalledTimes(1);
    expect(getJson.mock.calls.filter(([url]) => String(url) === QUOTES_ASKED)).toHaveLength(2);
  });

  it('compares the current prices once the cache has let the last answer of the source go, half a minute after the quote job read a hit', async () => {
    let cache: CacheStatus = 'fresh';
    const { reload, source, pass, writer, getJson } = setup({ cache: () => cache });
    const market = source as unknown as MarketSource;
    const ids = SOURCES.map(({ marketId }) => marketId);
    const quotesAsked = () => getJson.mock.calls.filter(([url]) => String(url) === QUOTES_ASKED).length;
    writer.series.mockResolvedValue([
      { time: NOW_S - 900, price: 1 },
      { time: NOW_S - 600, price: 2 },
    ] as never);
    // 0 s: the quote job gets the answer of the source, which the proxy keeps for 60 s.
    await askQuotes(market, ids);
    // 30 s: the quote job reads again and gets that answer out of the cache. A hit notes no answer, so the record
    // still holds the answer of 0 s, not this read.
    pass(30_000);
    cache = 'hit';
    await expect(askQuotes(market, ids)).resolves.toMatchObject({ cache: 'hit', readAt: new Date(NOW) });
    // 1 ms before 60 s: the cache still holds the answer, so a reload asks nothing for the prices and ends as `limit`.
    pass(29_999);
    expect(await reload(eth('1'))).toEqual([['1', 'failed', 'limit']]);
    expect(quotesAsked()).toBe(2);
    expect(writer.saveQuotes).not.toHaveBeenCalled();
    // 60 s: the cache is empty and the quote job has not asked yet. The reload asks, the source answers its request,
    // and the reload is compared: successful reads of the job every 30 s do not force `limit` for good.
    pass(1);
    cache = 'fresh';
    expect(await reload(eth('2', { period: '1w' }))).toEqual([['2', 'unchanged', null]]);
    expect(quotesAsked()).toBe(3);
    const quotes = (['chf', 'eur', 'usd'] as const).map((currency) => ({ currency, price: price[currency] }));
    // Stored with the time the source answered the reload at.
    const read = { sourceTime: new Date(NOW), readAt: new Date(NOW + 60_000) };
    expect(writer.saveQuotes.mock.calls).toEqual([[[{ asset: 'ETH', quotes, ...read }]]]);
    // The read of the quote job that follows is the hit of that answer, and the next reload waits for its cache.
    pass(1000);
    cache = 'hit';
    await expect(askQuotes(market, ids)).resolves.toMatchObject({ cache: 'hit', readAt: new Date(NOW + 60_000) });
    expect(await reload(eth('3', { period: '1m' }))).toEqual([['3', 'failed', 'limit']]);
    expect(quotesAsked()).toBe(4);
  });

  it('ends a reload of a history as `limit` when the history job asked that series within the cache', async () => {
    const { reload, source, pass, getJson, log } = setup();
    const market = source as unknown as MarketSource;
    const ethereum = { asset: 'ETH', marketId: 'ethereum' };
    await askChart(market, ethereum, 'chf', '1d', log, () => NOW);
    pass(5000);
    expect(await reload(eth('1'))).toEqual([['1', 'failed', 'limit']]);
    expect(reasons(log)).toEqual([['limit', 'the history of ETH/chf/1d was asked for less than 60 s ago']]);
    // The chart by the history job, the prices by the reload; no second request for the chart.
    expect(getJson.mock.calls.map(([url]) => String(url))).toEqual([CHART_ASKED, QUOTES_ASKED]);
    // A request of the history job that failed filled no cache: the reload asks at once.
    const failing = setup({ chart: jest.fn().mockRejectedValueOnce(new Error('502')).mockResolvedValue(CHART) });
    const failed = askChart(failing.source as unknown as MarketSource, ethereum, 'chf', '1d', failing.log, () => NOW);
    await expect(failed).rejects.toThrow('502');
    expect(await failing.reload(eth('2'))).toEqual([['2', 'changed', null]]);
  });

  it('asks nothing while a request of another instance to the same URL is under way', async () => {
    const { reload, requests, pass, asked } = setup();
    // Another instance began the request for the current prices and has no answer yet.
    await requests.beginFresh(new URL(QUOTES_ASKED));
    pass(1000);
    expect(await reload(eth('1'))).toEqual([['1', 'failed', 'limit']]);
    expect(asked()).toEqual([CHART_ASKED]);
    // Its process may have stopped after the proxy filled its cache with the answer: the request that never ended
    // holds the URL for the time a request can take and the lifetime of the cache after it, not for the former alone.
    pass(SOURCE_REQUEST_MS - 1001);
    expect(await reload(eth('2', { period: '1m' }))).toEqual([['2', 'failed', 'limit']]);
    pass(1);
    expect(await reload(eth('3', { period: '1w' }))).toEqual([['3', 'changed', null]]);
    expect(asked().filter((url) => url === QUOTES_ASKED)).toHaveLength(1);
  });

  it('ends as `source_failed` on a stale copy of the price proxy, stores nothing of it and asks again at once', async () => {
    const { reload, asked, writer, log, stored } = setup({ cache: () => 'stale' });
    expect(await reload(eth('1'))).toEqual([['1', 'failed', 'source_failed']]);
    const stale = 'prices.example answered a stale copy: the price source failed';
    expect(reasons(log)).toEqual([
      ['source_failed', stale],
      ['source_failed', stale],
    ]);
    // The source failed: like any failed request it fills no cache, so nothing holds the next reload back.
    expect(await reload(eth('2'))).toEqual([['2', 'failed', 'source_failed']]);
    expect(asked()).toEqual([QUOTES_ASKED, CHART_ASKED, QUOTES_ASKED, CHART_ASKED]);
    expect(writer.saveQuotes).not.toHaveBeenCalled();
    expect(writer.addPoints).not.toHaveBeenCalled();
    expect(stored).not.toHaveBeenCalled();
  });

  it('ends as `limit` on a hit of the price proxy, whatever the record says, and stores nothing of it', async () => {
    let cache: CacheStatus = 'hit';
    const { reload, asked, writer, log, stored } = setup({ cache: () => cache });
    // The record knows of no request: the cache was filled by another user of the proxy.
    expect(await reload(eth('1'))).toEqual([['1', 'failed', 'limit']]);
    expect(reasons(log)).toEqual([
      ['limit', 'the current prices were answered from the cache of the price proxy'],
      ['limit', 'the history of ETH/chf/1d was answered from the cache of the price proxy'],
    ]);
    expect(asked()).toEqual([QUOTES_ASKED, CHART_ASKED]);
    expect(writer.saveQuotes).not.toHaveBeenCalled();
    expect(writer.addPoints).not.toHaveBeenCalled();
    expect(stored).not.toHaveBeenCalled();
    // A hit notes no answer, so the next reload asks, and the answer of the source itself is compared.
    cache = 'fresh';
    expect(await reload(eth('2'))).toEqual([['2', 'changed', null]]);
    expect(writer.saveQuotes).toHaveBeenCalledTimes(1);
    expect(writer.addPoints).toHaveBeenCalledTimes(1);
  });

  it('ends as `limit` when a regular request overtook its own and got the answer of the source', async () => {
    const jobs: { market?: MarketSource } = {};
    let regular: { cache: string; readAt: Date | null } | null = null;
    const cache = async (url: URL): Promise<CacheStatus> => {
      if (String(url) !== QUOTES_ASKED || regular !== null) {
        return 'fresh';
      }
      // While the request of the reload is under way the quote job asks the same URL, and the proxy answers that one
      // first: the reload then gets the answer out of the cache.
      regular = { cache: 'none', readAt: new Date(0) };
      regular = await askQuotes(
        jobs.market!,
        SOURCES.map(({ marketId }) => marketId),
      );
      return 'hit';
    };
    const { reload, source, requests, asked, writer, log, pass } = setup({ cache });
    jobs.market = source as unknown as MarketSource;
    const begin = jest.spyOn(requests, 'begin');
    expect(await reload(eth('1'))).toEqual([['1', 'failed', 'limit']]);
    expect(reasons(log)).toEqual([['limit', 'the current prices were answered from the cache of the price proxy']]);
    // The regular request left the note of the reload as it was, and its answer is the one that is noted.
    await expect(begin.mock.results[1].value).resolves.toMatchObject({ askedAt: null, recorded: true });
    expect(regular).toMatchObject({ cache: 'fresh', readAt: new Date(NOW) });
    expect(asked()).toEqual([QUOTES_ASKED, QUOTES_ASKED, CHART_ASKED]);
    // Nothing of the hit is stored; the history, whose answer was the source's own, is.
    expect(writer.saveQuotes).not.toHaveBeenCalled();
    expect(writer.addPoints).toHaveBeenCalledTimes(1);
    // The cache holds the answer of the regular request for its lifetime: until then no reload asks.
    pass(SOURCE_CACHE_MS - 1);
    expect(await reload(eth('2', { period: '1w' }))).toEqual([['2', 'failed', 'limit']]);
    pass(1);
    expect(await reload(eth('3', { period: '1m' }))).toEqual([['3', 'changed', null]]);
    expect(writer.saveQuotes).toHaveBeenCalledTimes(1);
  });

  it('holds no URL by a request it never sent, and tells the failure of the source though its note stays', async () => {
    const quotes = jest.fn<Promise<boolean>, []>().mockRejectedValueOnce(new Error('database down'));
    const budget = { quotes: quotes.mockResolvedValue(true), history: jest.fn(async () => true) };
    const { job, reload, requests, asked, left } = setup({ budget, chart: () => Promise.reject(new Error('502')) });
    // The budget cannot be read: the run fails, its request stays pending, and the note of the request is taken back.
    await expect(reload(eth('1'))).rejects.toThrow('database down');
    expect(left()).toEqual(['1']);
    expect(asked()).toEqual([]);
    // The record cannot be written either: what the source did is still what the reload is told.
    jest.spyOn(requests, 'failed').mockRejectedValue(new Error('database down'));
    await job.run();
    expect(asked()).toEqual([QUOTES_ASKED, CHART_ASKED]);
    expect(left()).toEqual([]);
  });

  it('shares one request for the current prices between the series it compares at once', async () => {
    const { reload, asked } = setup();
    const many = (['chf', 'eur', 'usd'] as const).flatMap((currency) => [
      eth(`e${currency}`, { currency }),
      btc(`b${currency}`, { currency }),
    ]);
    const ended = await reload(...many);
    expect(ended).toHaveLength(6);
    expect(asked().filter((url) => url === QUOTES_ASKED)).toHaveLength(1);
    expect(asked()).toHaveLength(7);
  });

  it('stores every asset of the shared answer with the time it was read at, however late its turn comes', async () => {
    const ahead = { ...price, last_updated_at: NOW_S + 3600 };
    const { reload, writer, pass } = setup({ quotes: () => ({ ...QUOTES, ethereum: ahead }) });
    // Each asset that waits for its turn is stored some seconds after the one before it.
    writer.saveQuotes.mockImplementation(async () => new Date(pass(5000)));
    await reload(btc('1'), eth('2'), eth('3', { priceAsset: 'ZCHF' }));
    const stored = (writer.saveQuotes.mock.calls as unknown as [[{ asset: string; readAt: Date }]][]).map(
      ([[{ asset, readAt }]]) => [asset, readAt],
    );
    expect(stored).toEqual(['btc', 'ETH', 'ZCHF'].map((asset) => [asset, new Date(NOW)]));
  });

  it.each<[string, Setup, string, string]>([
    ['the source fails', { quotes: () => Promise.reject(new Error('502')) }, 'source_failed', '502'],
    ['the source fails without an error', { chart: () => Promise.reject('down') }, 'source_failed', 'down'],
    ['the prices are malformed', { quotes: () => [] }, 'source_failed', 'malformed price answer'],
    [
      'the coin is not in the answer',
      { quotes: () => ({}) },
      'no_price',
      'the price source has no price of ETH in chf',
    ],
    [
      'the currency has no price',
      { quotes: () => ({ ethereum: { ...price, chf: null } }) },
      'no_price',
      'the price source has no price of ETH in chf',
    ],
    ['the coin has no history', { chart: () => Promise.reject(new CoinNotFoundError('404')) }, 'no_price', '404'],
    ['the history is empty', { chart: () => ({ prices: [] }) }, 'no_price', 'the price source has no history of ETH'],
  ])('ends as failed with its reason when %s, and logs it', async (_case, answers, reason, error) => {
    const { reload, log } = setup(answers);
    expect(await reload(eth('1'))).toEqual([['1', 'failed', reason]]);
    const fields = { asset: 'ETH', currency: 'chf', period: '1d', reason, error };
    expect(log.entries).toEqual([{ level: 'warn', message: 'reload of an asset failed', fields }]);
  });

  it('asks again at once after a failure, also one that several series met', async () => {
    const quotes = jest.fn(() => Promise.reject(new Error('502')) as Promise<unknown>);
    const { reload, log, writer } = setup({ quotes, isNew: true });
    expect(await reload(eth('1'), btc('2'))).toHaveLength(2);
    expect(quotes).toHaveBeenCalledTimes(1);
    expect(log.entries).toHaveLength(2);
    quotes.mockResolvedValue(QUOTES);
    // Another period: the history of the first one was compared just now.
    expect(await reload(eth('3', { period: '1w' }))).toEqual([['3', 'changed', null]]);
    expect(quotes).toHaveBeenCalledTimes(2);
    expect(writer.saveQuotes).toHaveBeenCalledTimes(1);
  });

  it('tells the first reason when both the price and the history fail', async () => {
    const { reload, log } = setup({ quotes: () => ({}), chart: () => Promise.reject(new Error('502')) });
    expect(await reload(eth('1'))).toEqual([['1', 'failed', 'no_price']]);
    expect(reasons(log).map(([reason]) => reason)).toEqual(['no_price', 'source_failed']);
  });

  it('ends as failed with `limit` once the requests of the day are used up', async () => {
    const budget = { quotes: jest.fn(async () => true), history: jest.fn(async () => false) };
    const { reload, asked, pass, writer, log } = setup({ budget });
    expect(await reload(eth('1'))).toEqual([['1', 'failed', 'limit']]);
    expect(asked()).toEqual([QUOTES_ASKED]);
    budget.quotes.mockResolvedValue(false);
    budget.history.mockResolvedValue(true);
    pass(SOURCE_CACHE_MS);
    // No answer stands in for the request the budget refuses: the history alone is compared.
    expect(await reload(btc('2'))).toEqual([['2', 'failed', 'limit']]);
    const usedUp = 'the requests for reloads of this day are used up';
    expect(reasons(log).map(([, error]) => error)).toEqual([usedUp, usedUp]);
    expect(asked().filter((url) => url === QUOTES_ASKED)).toHaveLength(1);
    expect(writer.saveQuotes).toHaveBeenCalledTimes(1);
  });

  it('ends as failed with `not_stored` when the database refuses what is new', async () => {
    const { reload, writer, log, pass } = setup();
    writer.saveQuotes.mockRejectedValueOnce(new Error('refused'));
    expect(await reload(eth('1'))).toEqual([['1', 'failed', 'not_stored']]);
    writer.addPoints.mockRejectedValueOnce(new Error('refused'));
    pass(SOURCE_CACHE_MS);
    expect(await reload(btc('2'))).toEqual([['2', 'failed', 'not_stored']]);
    expect(reasons(log)).toEqual([
      ['not_stored', 'refused'],
      ['not_stored', 'refused'],
    ]);
  });

  it('leaves a request pending when the database does not answer, ends the others and fails the run', async () => {
    const { reload, writer, ended, left, job } = setup();
    writer.quoteState.mockImplementation(async (asset) => {
      if (asset === 'ETH') {
        throw new Error('database down');
      }
      return 'state';
    });
    await expect(reload(eth('1'), btc('2'))).rejects.toThrow('database down');
    expect(ended).toEqual([['2', 'changed', null]]);
    expect(left()).toEqual(['1']);
    writer.quoteState.mockResolvedValue('state');
    await job.run();
    expect(left()).toEqual([]);
  });

  it('leaves a request pending when the budget cannot be counted, without a request to the source', async () => {
    const budget = { quotes: () => Promise.reject(new Error('database down')), history: async () => true };
    const { reload, left, getJson } = setup({ budget });
    await expect(reload(eth('1'))).rejects.toThrow('database down');
    expect(left()).toEqual(['1']);
    expect(getJson).not.toHaveBeenCalled();
  });

  it('begins no comparison while the service stops', async () => {
    const { reload, stop, left, getJson } = setup();
    stop();
    expect(await reload(eth('1'))).toEqual([]);
    expect(left()).toEqual(['1']);
    expect(getJson).not.toHaveBeenCalled();
  });

  it('logs a request it ends that no notification named', async () => {
    const { job, reload, log } = setup();
    job.listening('10');
    job.requested('11');
    await reload(eth('9'), eth('11'), eth('12'));
    expect(log.entries).toEqual([
      { level: 'warn', message: 'price reload event missed', fields: { job: PRICE_RELOAD_JOB, reloads: 1 } },
    ]);
  });

  describe('of an asset with the price of a contract', () => {
    it('compares the market price it is converted with and derives it anew', async () => {
      const { reload, asked, writer, contracts, contract } = setup();
      writer.quoteState.mockResolvedValueOnce('before');
      expect(await reload(fps('1'))).toEqual([['1', 'changed', null]]);
      expect(asked()).toEqual([QUOTES_ASKED]);
      expect(writer.saveQuotes.mock.calls).toEqual([[[expect.objectContaining({ asset: 'ZCHF' })]]]);
      expect(contracts.store.accept.mock.calls).toEqual([[expect.anything(), contract]]);
      const quotes = [{ currency: 'chf', price: 2600 }];
      const derived = { asset: 'FPS', quotes, sourceTime: new Date(NOW - 60_000) };
      expect(contracts.writer.saveGuarded.mock.calls).toEqual([
        [[derived], new Date(NOW - 60_000), expect.any(Function)],
      ]);
      expect(writer.quoteState.mock.calls).toEqual([['FPS'], ['FPS']]);
    });

    it('derives again when the state was replaced before it stored, and gives up as `not_stored`', async () => {
      const { reload, contracts, contract, log, pass } = setup();
      const newer = { ...contract, price: '1400', time: new Date(NOW - 30_000) };
      contracts.store.read.mockResolvedValueOnce(contract).mockResolvedValue(newer);
      contracts.store.accept.mockResolvedValueOnce('replaced');
      expect(await reload(fps('1'))).toEqual([['1', 'unchanged', null]]);
      expect(contracts.store.accept.mock.calls.map(([, read]) => read)).toEqual([contract, newer]);
      // A state that went back is left as it is stored, and the reload judges the one it read.
      contracts.store.accept.mockResolvedValue('older');
      pass(SOURCE_CACHE_MS);
      expect(await reload(fps('2'))).toEqual([['2', 'unchanged', null]]);
      expect(contracts.store.read).toHaveBeenCalledTimes(3);
      contracts.store.accept.mockResolvedValue('replaced');
      pass(SOURCE_CACHE_MS);
      expect(await reload(fps('3'))).toEqual([['3', 'failed', 'not_stored']]);
      expect(contracts.store.read).toHaveBeenCalledTimes(6);
      expect(reasons(log)).toEqual([['not_stored', 'the state of the contract of FPS changed with every read']]);
    });

    it.each<[string, object | null, string]>([
      ['no state of it was stored', null, 'not_synced'],
      ['the stored state is of another contract', { asset: 'nDEPS' }, 'not_synced'],
      ['the stored state is old', { time: new Date(NOW - 15 * 60_000 - 1) }, 'source_failed'],
      ['nothing converts it in the currency', { rates: [] }, 'no_price'],
      ['the contract has no equity or no shares', { price: null }, 'no_price'],
      ['its price in the currency is no finite number', { price: `1${'0'.repeat(400)}` }, 'no_price'],
    ])('ends as failed when %s', async (_case, changes, reason) => {
      const { reload, contracts, contract } = setup();
      contracts.store.read.mockResolvedValue(changes && { ...contract, ...changes });
      expect(await reload(fps('1'))).toEqual([['1', 'failed', reason]]);
    });

    it('ends as failed with `no_price` when the derivation stored none, though the product asked for is a price', async () => {
      const { reload, contracts, contract, log } = setup();
      // In francs the product is a price; in dollars it is infinite, so the derivation stores no price at all and takes
      // the stored ones back, that in francs too.
      const [chf] = contract.rates;
      const rates = [chf, { ...chf, currency: 'usd' as const, price: 1e306 }];
      contracts.store.read.mockResolvedValue({ ...contract, rates } as never);
      expect(await reload(fps('1'))).toEqual([['1', 'failed', 'no_price']]);
      expect(contracts.writer.saveGuarded.mock.calls[0][0]).toEqual([]);
      expect(contracts.store.dropQuotes.mock.calls).toEqual([[expect.anything(), 'FPS', ['chf', 'eur', 'usd']]]);
      expect(reasons(log)).toEqual([
        ['no_price', 'a price derived for FPS is not a positive finite number: none is stored'],
      ]);
    });

    it('ends as failed with `limit` on a hit for the market price, and still derives from the stored state', async () => {
      const { reload, contracts, writer } = setup({ cache: () => 'hit' });
      expect(await reload(fps('1'))).toEqual([['1', 'failed', 'limit']]);
      expect(writer.saveQuotes).not.toHaveBeenCalled();
      expect(contracts.store.accept).toHaveBeenCalledTimes(1);
    });

    it('ends as failed with `not_stored` when the derived price is refused', async () => {
      const { reload, contracts } = setup();
      contracts.store.accept.mockRejectedValue(new Error('refused'));
      expect(await reload(fps('1'))).toEqual([['1', 'failed', 'not_stored']]);
    });
  });

  it('ends as failed with `no_source` for an asset nobody can be asked for', async () => {
    const without = { ...ENV, WALLET_PRICE_URL: 'https://prices.example/bitcoin' };
    const { reload, getJson } = setup({ config: readPriceSyncConfig(without) });
    expect(
      await reload(
        eth('1', { priceAsset: null, source: null }),
        // nDEPS is counted in dEURO, which has no price.
        fps('2', { priceAsset: 'nDEPS', quoteAsset: null }),
        // URLs that serve Bitcoin alone.
        eth('3'),
      ),
    ).toEqual([
      ['1', 'failed', 'no_source'],
      ['2', 'failed', 'no_source'],
      ['3', 'failed', 'no_source'],
    ]);
    expect(getJson).not.toHaveBeenCalled();
    expect(await reload(btc('4'))).toEqual([['4', 'changed', null]]);
  });
});

describe('the requests in the database', () => {
  it('are read with the source of their asset, and ended by their name, the ID with the time', async () => {
    const db = new RecordingDb((sql) => (sql.startsWith('UPDATE') ? [{ key: '1' }] : [eth('1')]));
    const store = new PriceReloadStore(db);
    await expect(store.pending()).resolves.toEqual([eth('1')]);
    await expect(store.end(['1', '2'], { result: 'failed', reason: 'limit' })).resolves.toEqual(['1']);
    expect(db.calls[1].params).toEqual([['1', '2'], 'failed', 'limit']);
  });

  it('are granted 240 requests to the source a day, 120 of them for the current prices', async () => {
    const takeReloadRequest = jest.fn(async () => true);
    const budget = reloadBudget({ takeReloadRequest });
    await expect(Promise.all([budget.quotes(), budget.history()])).resolves.toEqual([true, true]);
    expect(takeReloadRequest.mock.calls).toEqual([[120], [240]]);
  });
});

describe('the prices module', () => {
  /** The module on `environment` with one pending reload of ETH, whose end `ended` has. */
  async function start(environment: string, env: Record<string, string> = {}, schema = { migrated: true }) {
    const ended: unknown[] = [];
    const db = new RecordingDb((sql, params) => {
      if (sql.includes('pg_attribute')) {
        return schema.migrated ? [{}] : [];
      }
      if (sql.includes('UPDATE "asset_reload"')) {
        ended.push(params);
        return (params[0] as string[]).map((key) => ({ key }));
      }
      if (sql.includes('FROM "asset_reload"')) {
        return [eth('7')];
      }
      if (sql.includes('AS "state" FROM "price_quote"')) {
        return [{ state: '' }];
      }
      if (sql.includes('SELECT now()')) {
        return [{ now: new Date() }];
      }
      if (sql.includes('"price_source_request"')) {
        return [{ asked_at: '2027-01-01 00:00:00+00', read_at: new Date() }];
      }
      return sql.includes('FROM "price_source"')
        ? SOURCES.map(({ asset, marketId, simulatedUsd }) => ({
            asset,
            market_id: marketId,
            simulated_usd: simulatedUsd,
          }))
        : [];
    });
    const transaction = (work: (tx: RecordingDb) => Promise<unknown>) => work(db);
    const listen = new FakeListenClient();
    const listenClient = jest.fn(() => listen);
    const trigger = jest.fn();
    const log = new MemoryLogger();
    const value = {
      env,
      config: { environment, databaseUrl: 'postgres://sync@db/wallet' },
      db: Object.assign(db, { transaction }),
      metrics: new SyncMetrics(),
      log,
      trigger,
    } as unknown as SyncContext;
    const module = await pricesModuleWith(listenClient)(value);
    const job = module.jobs.find(({ name }) => name === PRICE_RELOAD_JOB);
    return { module, job, listen, listenClient, trigger, log, ended, db };
  }

  it.each([
    ['prd', ENV],
    ['dev', {}],
    ['loc', {}],
  ])('reads and ends no reload on %s before the migration of the asset prices ran', async (environment, env) => {
    const schema = { migrated: false };
    const { job, ended, db, log } = await start(environment, env, schema);
    await expect(job.run()).resolves.toEqual({ partial: true });
    await expect(job.run()).resolves.toEqual({ partial: true });
    expect(db.calls.every((call) => call.sql.includes('pg_attribute'))).toBe(true);
    expect(log.messages('warn').filter((message) => message.includes('waits for the migration'))).toHaveLength(1);
    // The next run after it, without a restart.
    schema.migrated = true;
    await job.run();
    expect(ended).toHaveLength(1);
  });

  it.each([
    ['prd', ENV],
    ['dev', {}],
    ['loc', {}],
  ])('starts the job with each request for a price on %s, and after each connect', async (environment, env) => {
    const { module, job, listen, listenClient, trigger, log } = await start(environment, env);
    expect(listenClient).not.toHaveBeenCalled();
    listen.time = '5';
    await module.start();
    await pollUntil(() => trigger.mock.calls.length > 0);
    expect(listenClient).toHaveBeenCalledWith('postgres://sync@db/wallet');
    expect(listen.queries[0]).toBe(`LISTEN "${ASSET_RELOAD_CHANNEL}"`);
    expect(trigger.mock.calls).toEqual([[PRICE_RELOAD_JOB]]);
    listen.emit('notification', { channel: ASSET_RELOAD_CHANNEL, payload: 'position:6' });
    expect(trigger).toHaveBeenCalledTimes(1);
    listen.emit('notification', { channel: ASSET_RELOAD_CHANNEL, payload: 'price:7' });
    expect(trigger.mock.calls).toEqual([[PRICE_RELOAD_JOB], [PRICE_RELOAD_JOB]]);
    module.stopping();
    await module.stop();
    expect(listen.ended).toBe(true);
    expect(job.inHealth).toBe(false);
    expect(log.messages()).not.toContain('price reload event missed');
  });

  it('ends a reload as failed where no source is configured, and says when its event was missed', async () => {
    const { module, job, listen, trigger, log, ended } = await start('loc');
    listen.time = '5';
    await module.start();
    await pollUntil(() => trigger.mock.calls.length > 0);
    await job.run();
    expect(ended).toEqual([[['7'], 'failed', 'no_source']]);
    expect(log.messages('warn')).toContain('price reload event missed');
    await module.stop();
  });

  it('compares with the simulator on dev, without a limit', async () => {
    const { job, ended } = await start('dev');
    await job.run();
    expect(ended).toEqual([[['7'], 'changed', null]]);
  });
});
