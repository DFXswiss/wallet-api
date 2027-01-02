import { AssetRows, answerStates, changedStates } from '../../src/prices/asset-states';
import { priceFreshness } from '../../src/prices/price-freshness';
import {
  PRICE_CURRENCIES,
  PRICE_PERIODS,
  PricePeriod,
  QUOTE_FRESH_MS,
  QUOTE_RUN_MARGIN_MS,
} from '../../src/prices/price-periods';
import { SyncDatabase } from '../../src/sync/database';
import {
  CacheStatus,
  CoinNotFoundError,
  HttpJsonClient,
  StaleAnswerError,
  SYNC_USER_AGENT,
  cacheStatusOf,
  discard,
} from '../../src/sync/prices/http-json';
import { SourceClient, readSource } from '../../src/sync/prices/market-source';
import { SOURCE_CACHE_MS } from '../../src/sync/prices/source-requests';
import {
  BudgetAnswer,
  HISTORY_REQUESTS_PER_DAY,
  RELOAD_REQUESTS_PER_DAY,
  RequestBudget,
  UNLIMITED,
  UNLIMITED_RELOADS,
  historyBudget,
} from '../../src/sync/prices/history-budget';
import {
  PriceAccess,
  checkPriceUrl,
  historyUrl,
  isAllowedPriceUrl,
  isPrivateIpv4,
  parsePriceHosts,
  parsePriceProxyOrigin,
  quoteUrlOf,
  readPriceSyncConfig,
  servesEveryCoin,
} from '../../src/sync/prices/price-config';
import {
  SOURCE_TIME_AHEAD,
  SOURCE_TIME_MIN,
  SeriesPoint,
  parseMarketChart,
  parseSimplePrice,
} from '../../src/sync/prices/price-parsers';
import {
  GAP_STEPS,
  PERIOD_STEP_SECONDS,
  headWrite,
  isAskedEveryRun,
  keepFrom,
  mergeSeries,
  missingPoints,
  seriesHoles,
  stepOf,
} from '../../src/sync/prices/price-series';
import {
  AssetQuotes,
  PRICE_REQUEST_ADVISORY_LOCK,
  PRICE_SERIES_ADVISORY_LOCK,
  PriceSource,
  PriceWriter,
} from '../../src/sync/prices/price-writer';
import { MIGRATED, PriceSchema, afterMigration } from '../../src/sync/prices/price-schema';
import { simulatedPrice } from '../../src/sync/prices/price-simulator';
import {
  ASSET_HISTORY_JOB,
  ASSET_QUOTE_JOB,
  BUDGET_RETRY_MS,
  FAILED_RETRY_MAX_MS,
  FAILED_RETRY_MS,
  HISTORY_DAYS,
  HISTORY_INTERVAL_MS,
  HISTORY_MAX_BYTES,
  QUOTE_ANSWER_EVENT,
  QUOTE_INTERVAL_MS,
  QUOTE_JOB,
  QUOTE_MAX_BYTES,
  SIMULATED_MARKS_JOB,
  SOURCES_TIMEOUT_MS,
  UNFILLED_RETRY_MS,
  priceJobs,
  pricesModule,
} from '../../src/sync/prices/prices.module';
import { JobEvent, JobRunner, SyncJob } from '../../src/sync/job-runner';
import { JobStateStore } from '../../src/sync/job-state.store';
import { SyncMetrics } from '../../src/sync/metrics';
import { SyncContext } from '../../src/sync/sync-app';
import { BitcoinPriceWriter } from './support/bitcoin-price-writer';
import { MemoryLogger, MemoryRequests, RecordingDb } from './support/fakes';
import { ManualTimers, settle } from './support/timers';

const QUOTE_URL = 'https://prices.example/api/v3/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd';
const ASKED_QUOTE_URL = `${QUOTE_URL}&include_last_updated_at=true`;
const HISTORY_TEMPLATE = 'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency={currency}&days={days}';
const ENV = {
  WALLET_PRICE_URL: QUOTE_URL,
  WALLET_PRICE_HISTORY_URL: HISTORY_TEMPLATE,
  WALLET_PRICE_HOSTS: 'prices.example',
};
const PROXY = 'http://10.206.0.30:8080';
const PROXY_QUOTE_URL = `${PROXY}/coingecko/api/v3/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd`;
const PROXY_HISTORY_TEMPLATE = `${PROXY}/coingecko/api/v3/coins/bitcoin/market_chart?vs_currency={currency}&days={days}`;
const PROXY_ENV = {
  WALLET_PRICE_PROXY_ORIGIN: PROXY,
  WALLET_PRICE_URL: PROXY_QUOTE_URL,
  WALLET_PRICE_HISTORY_URL: PROXY_HISTORY_TEMPLATE,
};
const NOW = 1_800_000_000_000;

describe('price sync configuration', () => {
  it('reads the source of wallet-api from the same variables', () => {
    expect(readPriceSyncConfig(ENV)).toEqual({
      quoteUrl: new URL(QUOTE_URL),
      historyTemplate: HISTORY_TEMPLATE,
      access: { hosts: new Set(['prices.example']), proxyOrigin: null },
    });
    expect(
      readPriceSyncConfig({ ...ENV, WALLET_PRICE_HOSTS: ' Prices.Example , other.example ' })?.access.hosts,
    ).toEqual(new Set(['prices.example', 'other.example']));
  });

  it('reads a source behind the price proxy without WALLET_PRICE_HOSTS', () => {
    expect(readPriceSyncConfig(PROXY_ENV)).toEqual({
      quoteUrl: new URL(PROXY_QUOTE_URL),
      historyTemplate: PROXY_HISTORY_TEMPLATE,
      access: { hosts: new Set(), proxyOrigin: PROXY },
    });
    expect(readPriceSyncConfig({ ...PROXY_ENV, WALLET_PRICE_HOSTS: ' ' })?.access.hosts).toEqual(new Set());
    expect(readPriceSyncConfig({ ...PROXY_ENV, WALLET_PRICE_PROXY_ORIGIN: ` ${PROXY}/ ` })?.access.proxyOrigin).toBe(
      PROXY,
    );
  });

  it('allows the proxy and listed HTTPS hosts side by side', () => {
    const config = readPriceSyncConfig({
      ...PROXY_ENV,
      WALLET_PRICE_HISTORY_URL: HISTORY_TEMPLATE,
      WALLET_PRICE_HOSTS: 'prices.example',
    });
    expect(config?.access).toEqual({ hosts: new Set(['prices.example']), proxyOrigin: PROXY });
    expect(config?.quoteUrl.origin).toBe(PROXY);
  });

  it.each([
    ['a private address of 10/8', 'http://10.206.0.30:8080', 'http://10.206.0.30:8080'],
    ['a private address of 172.16/12', 'http://172.31.0.2', 'http://172.31.0.2'],
    ['a private address of 192.168/16', 'http://192.168.110.5:8080/', 'http://192.168.110.5:8080'],
    ['a Docker service name', 'http://Pricing-Proxy:8080', 'http://pricing-proxy:8080'],
  ])('takes a proxy origin on %s', (_case, raw, origin) => {
    expect(parsePriceProxyOrigin(raw)).toBe(origin);
  });

  it('has no proxy while the origin is unset or blank', () => {
    expect(parsePriceProxyOrigin(undefined)).toBeNull();
    expect(parsePriceProxyOrigin('  ')).toBeNull();
  });

  it.each([
    ['https', 'https://10.206.0.30:8080'],
    ['a public address', 'http://8.8.8.8:8080'],
    ['an address just outside 172.16/12', 'http://172.32.0.1'],
    ['an address just below 172.16/12', 'http://172.15.0.1'],
    ['an address outside 192.168/16', 'http://192.169.0.1'],
    ['loopback', 'http://127.0.0.1:8080'],
    ['a host name with a dot', 'http://pro-api.coingecko.com'],
    ['a path', 'http://10.206.0.30:8080/coingecko'],
    ['a query', 'http://10.206.0.30:8080/?x=1'],
    ['credentials', 'http://u:secret@10.206.0.30:8080'],
    ['a password only', 'http://:secret@10.206.0.30:8080'],
    ['no URL at all', 'pricing-proxy'],
  ])('refuses a proxy origin with %s without echoing the value', (_case, raw) => {
    expect(() => parsePriceProxyOrigin(raw)).toThrow('WALLET_PRICE_PROXY_ORIGIN must be an http origin');
    expect(() => parsePriceProxyOrigin(raw)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('secret') }),
    );
  });

  it('knows the private IPv4 ranges', () => {
    expect(['10.0.0.0', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.0.1'].every(isPrivateIpv4)).toBe(
      true,
    );
    expect(
      ['9.255.255.255', '11.0.0.1', '172.15.0.1', '172.32.0.1', '192.167.0.1', '10.0.0.256', 'proxy'].some(
        isPrivateIpv4,
      ),
    ).toBe(false);
  });

  it('allows only the proxy origin and listed HTTPS hosts, never with credentials', () => {
    const access: PriceAccess = { hosts: new Set(['prices.example']), proxyOrigin: PROXY };
    expect(isAllowedPriceUrl(new URL(`${PROXY}/coingecko/x`), access)).toBe(true);
    expect(isAllowedPriceUrl(new URL('https://prices.example/x'), access)).toBe(true);
    expect(isAllowedPriceUrl(new URL('http://10.206.0.30:8081/x'), access)).toBe(false);
    expect(isAllowedPriceUrl(new URL('https://10.206.0.30:8080/x'), access)).toBe(false);
    expect(isAllowedPriceUrl(new URL('http://prices.example/x'), access)).toBe(false);
    expect(isAllowedPriceUrl(new URL('http://u:p@10.206.0.30:8080/x'), access)).toBe(false);
    expect(isAllowedPriceUrl(new URL(`${PROXY}/x`), { hosts: new Set(['10.206.0.30']), proxyOrigin: null })).toBe(
      false,
    );
  });

  it('has no source while neither URL is set', () => {
    expect(readPriceSyncConfig({})).toBeNull();
    expect(readPriceSyncConfig({ WALLET_PRICE_URL: ' ', WALLET_PRICE_HISTORY_URL: '' })).toBeNull();
  });

  it.each<[string, Record<string, string | undefined>, string]>([
    ['one URL alone', { ...ENV, WALLET_PRICE_HISTORY_URL: undefined }, 'must be set together'],
    ['the other URL alone', { ...ENV, WALLET_PRICE_URL: undefined }, 'must be set together'],
    ['no hosts', { ...ENV, WALLET_PRICE_HOSTS: undefined }, 'WALLET_PRICE_HOSTS must be'],
    ['an empty host list', { ...ENV, WALLET_PRICE_HOSTS: ' , ' }, 'WALLET_PRICE_HOSTS must be'],
    ['a host with a path', { ...ENV, WALLET_PRICE_HOSTS: 'prices.example/x' }, 'WALLET_PRICE_HOSTS must be'],
    ['an http URL', { ...ENV, WALLET_PRICE_URL: 'http://prices.example/p' }, 'WALLET_PRICE_URL must be an HTTPS URL'],
    ['credentials', { ...ENV, WALLET_PRICE_URL: 'https://u:secret@prices.example/p' }, 'WALLET_PRICE_URL must be'],
    ['a password only', { ...ENV, WALLET_PRICE_URL: 'https://:secret@prices.example/p' }, 'WALLET_PRICE_URL must be'],
    ['another host', { ...ENV, WALLET_PRICE_URL: 'https://other.example/p' }, 'WALLET_PRICE_URL must be'],
    ['no URL at all', { ...ENV, WALLET_PRICE_URL: 'prices' }, 'WALLET_PRICE_URL must be'],
    [
      'a template without placeholders',
      { ...ENV, WALLET_PRICE_HISTORY_URL: 'https://prices.example/chart?days={days}' },
      'WALLET_PRICE_HISTORY_URL must contain {currency} and {days}',
    ],
    [
      'a template without days',
      { ...ENV, WALLET_PRICE_HISTORY_URL: 'https://prices.example/chart?c={currency}' },
      'WALLET_PRICE_HISTORY_URL must contain',
    ],
    [
      'a template on another host',
      { ...ENV, WALLET_PRICE_HISTORY_URL: 'https://other.example/{currency}/{days}' },
      'WALLET_PRICE_HISTORY_URL must be an HTTPS URL',
    ],
    [
      'an http URL without a proxy',
      { ...PROXY_ENV, WALLET_PRICE_PROXY_ORIGIN: undefined },
      'WALLET_PRICE_HOSTS must be',
    ],
    [
      'an http URL on another port than the proxy',
      { ...PROXY_ENV, WALLET_PRICE_URL: 'http://10.206.0.30:8081/coingecko/p' },
      'WALLET_PRICE_URL must be an HTTPS URL on a host of WALLET_PRICE_HOSTS or a URL on WALLET_PRICE_PROXY_ORIGIN',
    ],
    [
      'a template on another address than the proxy',
      { ...PROXY_ENV, WALLET_PRICE_HISTORY_URL: 'http://10.206.0.31:8080/{currency}/{days}' },
      'WALLET_PRICE_HISTORY_URL must be an HTTPS URL',
    ],
    [
      'a public proxy origin',
      { ...PROXY_ENV, WALLET_PRICE_PROXY_ORIGIN: 'http://8.8.8.8' },
      'WALLET_PRICE_PROXY_ORIGIN',
    ],
    [
      'a CoinGecko Pro key in the quote URL',
      { ...ENV, WALLET_PRICE_URL: `${QUOTE_URL}&x_cg_pro_api_key=secret` },
      'WALLET_PRICE_URL must not carry a CoinGecko key',
    ],
    [
      'a CoinGecko Demo key in the template',
      { ...PROXY_ENV, WALLET_PRICE_HISTORY_URL: `${PROXY_HISTORY_TEMPLATE}&X_CG_DEMO_API_KEY=secret` },
      'WALLET_PRICE_HISTORY_URL must not carry a CoinGecko key',
    ],
    [
      'a key parameter with a dash',
      { ...PROXY_ENV, WALLET_PRICE_URL: `${PROXY_QUOTE_URL}&x-cg-pro-api-key=secret` },
      'WALLET_PRICE_URL must not carry a CoinGecko key',
    ],
  ])('refuses %s without echoing the value', (_case, env, message) => {
    expect(() => readPriceSyncConfig(env)).toThrow(message);
    expect(() => readPriceSyncConfig(env)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('secret') }),
    );
  });

  it('has helpers for hosts, URLs, and the template', () => {
    expect(parsePriceHosts('a.example')).toEqual(new Set(['a.example']));
    expect(
      checkPriceUrl('https://A.example/x', 'X', { hosts: new Set(['a.example']), proxyOrigin: null }).hostname,
    ).toBe('a.example');
    expect(historyUrl('https://p/{currency}/{days}/{currency}', 'eur', 'max')).toBe('https://p/eur/max/eur');
  });

  it('puts the coins into the configured URLs and leaves the rest as it is', () => {
    expect(quoteUrlOf(new URL(QUOTE_URL), ['bitcoin', '1inch', 'the-graph']).toString()).toBe(
      'https://prices.example/api/v3/simple/price?ids=bitcoin,1inch,the-graph&vs_currencies=chf,eur,usd' +
        '&include_last_updated_at=true',
    );
    expect(historyUrl(HISTORY_TEMPLATE, 'usd', '7', 'the-graph')).toBe(
      'https://prices.example/api/v3/coins/the-graph/market_chart?vs_currency=usd&days=7',
    );
  });

  it.each([
    ['is missing', '?x=1&ids=a', '?x=1&ids=b&include_last_updated_at=true'],
    ['is missing with every other parameter', '', '?include_last_updated_at=true'],
    ['is on already', '?ids=a&include_last_updated_at=true&x=1', '?ids=b&include_last_updated_at=true&x=1'],
    ['is off', '?include_last_updated_at=false&ids=a', '?include_last_updated_at=true&ids=b'],
    ['has no value', '?ids=a&include_last_updated_at', '?ids=b&include_last_updated_at=true'],
    ['is off and encoded', '?include%5Flast_updated_at=false&ids=a', '?include_last_updated_at=true&ids=b'],
    [
      'is another one',
      '?ids=a&include_last_updated_at_x=1',
      '?ids=b&include_last_updated_at_x=1&include_last_updated_at=true',
    ],
  ])('asks for the time of the prices when the parameter %s', (_case, configured, asked) => {
    expect(quoteUrlOf(new URL(`https://p.example/simple${configured}`), ['b']).search).toBe(asked);
  });

  it('knows whether both URLs can name another coin than Bitcoin', () => {
    const config = readPriceSyncConfig(ENV)!;
    expect(servesEveryCoin(config)).toBe(true);
    expect(servesEveryCoin({ ...config, quoteUrl: new URL('https://prices.example/simple') })).toBe(false);
    expect(servesEveryCoin({ ...config, historyTemplate: 'https://prices.example/{currency}/{days}' })).toBe(false);
  });
});

describe('price parsers', () => {
  /** `count` hourly entries of a market chart, oldest first. */
  const entries = (count: number) =>
    Array.from({ length: count }, (_, index) => [1_710_000_000_000 + index * 3_600_000, index + 1]);

  it('reads the wallet currencies of a simple price answer and its time', () => {
    expect(
      parseSimplePrice(
        { bitcoin: { chf: 72_000, eur: 77_000, usd: 90_000, gbp: 1, last_updated_at: 1_764_288_000 } },
        'bitcoin',
      ),
    ).toEqual({
      quotes: [
        { currency: 'chf', price: 72_000 },
        { currency: 'eur', price: 77_000 },
        { currency: 'usd', price: 90_000 },
      ],
      sourceTime: new Date(1_764_288_000_000),
      missing: [],
    });
  });

  it('takes a null as a missing price only for a coin that may have none', () => {
    const body = { ethereum: { chf: null, usd: 1.5, last_updated_at: 1_764_288_000 } };
    expect(parseSimplePrice(body, 'ethereum', true)).toEqual({
      quotes: [{ currency: 'usd', price: 1.5 }],
      sourceTime: new Date(1_764_288_000_000),
      missing: ['chf', 'eur'],
    });
    expect(() => parseSimplePrice(body, 'ethereum')).toThrow('malformed price answer');
    expect(parseSimplePrice({ ethereum: { chf: null, last_updated_at: null } }, 'ethereum', true)).toBeNull();
  });

  it.each<[string, unknown]>([
    ['no entry of the coin', { ethereum: { chf: 1 } }],
    ['an empty entry', { bitcoin: {} }],
    ['no wallet currency', { bitcoin: { gbp: 1 } }],
  ])('answers null for an answer with %s', (_case, body) => {
    expect(parseSimplePrice(body, 'bitcoin')).toBeNull();
  });

  it.each<[string, unknown]>([
    ['no object', null],
    ['an array', []],
    ['bitcoin as an array', { bitcoin: [] }],
    ['bitcoin as a number', { bitcoin: 1 }],
    ['a string price', { bitcoin: { chf: '1' } }],
    ['a zero price', { bitcoin: { chf: 0 } }],
    ['an infinite price', { bitcoin: { chf: Infinity } }],
    ['no time', { bitcoin: { chf: 1 } }],
    ['a string time', { bitcoin: { chf: 1, last_updated_at: '1' } }],
    ['a negative time', { bitcoin: { chf: 1, last_updated_at: -1 } }],
    ['a time that is not finite', { bitcoin: { chf: 1, last_updated_at: NaN } }],
    ['a time no date can have', { bitcoin: { chf: 1, last_updated_at: 1e13 } }],
    ['a time in milliseconds', { bitcoin: { chf: 1, last_updated_at: NOW } }],
    ['a time more than an hour ahead', { bitcoin: { chf: 1, last_updated_at: NOW / 1000 + 3601 } }],
    ['a time before the first block', { bitcoin: { chf: 1, last_updated_at: SOURCE_TIME_MIN - 1 } }],
  ])('refuses a simple price answer with %s', (_case, body) => {
    expect(() => parseSimplePrice(body, 'bitcoin', false, NOW)).toThrow('malformed price answer');
  });

  it.each([
    ['the first block', SOURCE_TIME_MIN],
    ['an hour ahead', NOW / 1000 + SOURCE_TIME_AHEAD],
  ])('takes a source time up to %s', (_case, time) => {
    const parsed = parseSimplePrice({ bitcoin: { chf: 1, last_updated_at: time } }, 'bitcoin', false, NOW);
    expect(parsed?.sourceTime).toEqual(new Date(time * 1000));
  });

  it('reads a market chart into seconds, oldest first, one point per second', () => {
    expect(
      parseMarketChart({
        prices: [
          [1_700_000_600_000, 3],
          [1_700_000_000_000, 1],
          [1_700_000_000_999, 2],
        ],
      }),
    ).toEqual({
      points: [
        { time: 1_700_000_000, price: 2 },
        { time: 1_700_000_600, price: 3 },
      ],
      leftOut: 0,
    });
  });

  it.each<[string, unknown]>([
    ['no object', 'x'],
    ['an array', []],
    ['null', null],
    ['no prices', {}],
    ['an empty series', { prices: [] }],
    ['an entry that is no pair', { prices: [[1_700_000_000_000]] }],
    ['an entry that is no array', { prices: ['x'] }],
    ['a string price', { prices: [[1_700_000_000_000, '1']] }],
    ['a zero price', { prices: [[1_700_000_000_000, 0]] }],
    ['a string time', { prices: [['1', 1]] }],
    ['a time that is not finite', { prices: [[Infinity, 1]] }],
    ['a zero time', { prices: [[0, 1]] }],
    ['a time in seconds', { prices: [[1_700_000_000, 1], ...entries(30)] }],
  ])('refuses a market chart with %s', (_case, body) => {
    expect(() => parseMarketChart(body)).toThrow('malformed price history');
  });

  it('takes an empty market chart where a coin may have no trades', () => {
    expect(parseMarketChart({ prices: [] }, true)).toEqual({ points: [], leftOut: 0 });
    expect(() => parseMarketChart({}, true)).toThrow('malformed price history');
  });

  it.each<[string, unknown]>([
    ['a time in seconds', [1_700_000_000, 1]],
    ['a time before the first block', [SOURCE_TIME_MIN * 1000 - 1, 1]],
    ['a time more than an hour ahead', [NOW + 3_600_001, 1]],
    ['a time no date can have', [1e16, 1]],
    ['a time that is no number', ['1', 1]],
    ['a price that is not positive', [1_700_000_000_000, 0]],
    ['no price', [1_700_000_000_000]],
    ['no pair', null],
  ])('leaves an entry with %s out of the chart of another coin, wherever it stands', (_case, bad) => {
    const good = entries(9);
    const { points } = parseMarketChart({ prices: good }, true, NOW);
    for (const prices of [
      [bad, ...good],
      [...good, bad],
    ]) {
      expect(parseMarketChart({ prices }, true, NOW)).toEqual({ points, leftOut: 1 });
    }
    // More than a tenth of the entries: the whole answer is malformed.
    expect(() => parseMarketChart({ prices: [bad, ...good.slice(1)] }, true, NOW)).toThrow('malformed price history');
  });

  it('refuses a chart with a malformed entry whose other entries are out of order', () => {
    const prices = [[1_700_000_000, 1], ...entries(20).reverse()];
    expect(() => parseMarketChart({ prices }, true, NOW)).toThrow('malformed price history');
  });

  it('takes the times of a chart up to the bounds of a source time', () => {
    const prices = [
      [SOURCE_TIME_MIN * 1000, 1],
      [NOW + SOURCE_TIME_AHEAD * 1000, 2],
    ];
    const { points, leftOut } = parseMarketChart({ prices }, true, NOW);
    expect(points.map((point) => point.time)).toEqual([SOURCE_TIME_MIN, NOW / 1000 + SOURCE_TIME_AHEAD]);
    expect(leftOut).toBe(0);
  });
});

describe('HttpJsonClient', () => {
  const hosts: PriceAccess = { hosts: new Set(['prices.example']), proxyOrigin: PROXY };
  const url = new URL(QUOTE_URL);
  const json = (body: string, status = 200, contentType = 'application/json; charset=utf-8') =>
    new Response(body, { status, headers: { 'content-type': contentType } });

  it('asks a listed host with its User-Agent, no redirects, and a time limit', async () => {
    const fetchImpl = jest.fn(async () => json('{"bitcoin":{"chf":1}}'));
    await expect(new HttpJsonClient(fetchImpl, 1000).getJson(url, hosts, 100)).resolves.toEqual({
      bitcoin: { chf: 1 },
    });
    const [called, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(called).toBe(QUOTE_URL);
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: { accept: 'application/json', 'user-agent': SYNC_USER_AGENT },
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(SYNC_USER_AGENT).toMatch(/^DFX-wallet-sync\/\d+\.\d+\.\d+ \(\+https:\/\/dfx\.swiss\)$/);
  });

  it('asks the price proxy over plain HTTP', async () => {
    const fetchImpl = jest.fn(async () => json('{"bitcoin":{"chf":1}}'));
    await expect(new HttpJsonClient(fetchImpl).getJson(new URL(PROXY_QUOTE_URL), hosts, 100)).resolves.toEqual({
      bitcoin: { chf: 1 },
    });
    const [called] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(called).toBe(PROXY_QUOTE_URL);
  });

  it.each<[string, string | null, string]>([
    ['no header', null, 'fresh'],
    ['an empty header', ' ', 'fresh'],
    ['MISS', 'MISS', 'fresh'],
    ['a miss in another case', ' miss ', 'fresh'],
    ['HIT', 'HIT', 'hit'],
    ['STALE', 'STALE', 'stale'],
    ['a stale copy in another case', 'Stale', 'stale'],
    ['a value the proxy does not have', 'REVALIDATED', 'hit'],
  ])('reads where an answer with %s comes from', async (_case, header, cache) => {
    expect(cacheStatusOf(header)).toBe(cache);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (header !== null) {
      headers['X-Cache-Status'] = header;
    }
    const client = new HttpJsonClient(async () => new Response('{"bitcoin":{"chf":1}}', { headers }));
    const body = { bitcoin: { chf: 1 } };
    await expect(client.getAnswer(new URL(PROXY_QUOTE_URL), hosts, 100)).resolves.toEqual({ body, cache });
    // The document alone says nothing of it.
    await expect(client.getJson(new URL(PROXY_QUOTE_URL), hosts, 100)).resolves.toEqual(body);
  });

  it('takes a stale copy of the price proxy as the failure of the source it stands for', async () => {
    const config = readPriceSyncConfig(PROXY_ENV)!;
    const target = new URL(PROXY_QUOTE_URL);
    const answering = (cache: CacheStatus) => ({
      getJson: jest.fn(),
      getAnswer: jest.fn(async () => ({ body: { a: 1 }, cache })),
    });
    const stale = answering('stale');
    const failure = readSource({ config, client: stale }, target, 100);
    await expect(failure).rejects.toBeInstanceOf(StaleAnswerError);
    await expect(failure).rejects.toThrow('10.206.0.30 answered a stale copy: the price source failed');
    expect(stale.getAnswer).toHaveBeenCalledWith(target, config.access, 100);
    for (const cache of ['fresh', 'hit'] as const) {
      await expect(readSource({ config, client: answering(cache) }, target, 100)).resolves.toEqual({
        body: { a: 1 },
        cache,
      });
    }
    // A client that says nothing of a cache has none: the simulator, which answers in the process.
    const plain = { getJson: jest.fn(async () => [1]) };
    await expect(readSource({ config, client: plain }, target, 100)).resolves.toEqual({ body: [1], cache: 'fresh' });
    expect(plain.getJson).toHaveBeenCalledWith(target, config.access, 100);
  });

  it.each([
    ['an http URL', 'http://prices.example/x'],
    ['a host that is not listed', 'https://other.example/x'],
    ['another port of the proxy', 'http://10.206.0.30:8081/x'],
    ['the proxy with credentials', 'http://u:p@10.206.0.30:8080/x'],
  ])('refuses %s without a request', async (_case, target) => {
    const fetchImpl = jest.fn();
    await expect(new HttpJsonClient(fetchImpl).getJson(new URL(target), hosts, 100)).rejects.toThrow('refused request');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each<[string, Response, string]>([
    ['a 429 answer', json('{}', 429), 'answered 429'],
    ['a 500 answer without a body', new Response(null, { status: 500 }), 'answered 500'],
    ['an HTML answer', json('<html>', 200, 'text/html'), 'answered no JSON'],
    ['an answer without a content type', new Response(null, { status: 200 }), 'answered no JSON'],
    ['a JSON lookalike type', json('{}', 200, 'application/jsonp'), 'answered no JSON'],
    ['malformed JSON', json('{'), 'answered malformed JSON'],
    ['an answer above the limit', json(`"${'x'.repeat(200)}"`), 'answered more than 100 bytes'],
  ])('fails for %s', async (_case, response, message) => {
    await expect(new HttpJsonClient(async () => response).getJson(url, hosts, 100)).rejects.toThrow(message);
  });

  it.each<[string, number, string, boolean]>([
    ['CoinGecko', 404, '{"error":"coin not found"}', true],
    ['the price proxy', 502, '{"proxy_error":"upstream invalid","upstream_status":404}', true],
    ['a wrong path', 404, '{"error":"not here"}', false],
    ['the price proxy for a failing source', 502, '{"proxy_error":"upstream invalid","upstream_status":503}', false],
    ['a gateway', 502, '<html>', false],
    ['a gateway with no object', 502, 'null', false],
    ['an error too large to read', 404, `{"error":"${'x'.repeat(5000)}"}`, false],
  ])('tells whether the source has no such coin by the error of %s', async (_case, status, body, notFound) => {
    const client = new HttpJsonClient(async () => json(body, status));
    const error = (await client.getJson(url, hosts, 100).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(`answered ${status}`);
    expect(error instanceof CoinNotFoundError).toBe(notFound);
  });

  it('reads an empty JSON body as malformed, and fails when the request fails', async () => {
    const empty = new Response(new ReadableStream({ start: (controller) => controller.close() }), {
      headers: { 'content-type': 'application/json' },
    });
    await expect(new HttpJsonClient(async () => empty).getJson(url, hosts, 100)).rejects.toThrow('malformed JSON');
    const failing = new HttpJsonClient(async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    });
    await expect(failing.getJson(url, hosts, 100)).rejects.toThrow('ENOTFOUND');
  });

  it('ignores a body that cannot be cancelled', async () => {
    await expect(discard({ cancel: async () => Promise.reject(new Error('closed')) })).resolves.toBeUndefined();
    await expect(discard(null)).resolves.toBeUndefined();
  });

  it('uses the global fetch by default', async () => {
    const spy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(json('[1]'));
    try {
      await expect(new HttpJsonClient().getJson(url, hosts, 100)).resolves.toEqual([1]);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('PriceWriter', () => {
  // 1_800_000_000 starts a step of 5 minutes and of an hour.
  const T = 1_800_000_000;

  // The database's clock, after every source time below unless a test sets it.
  function writerWith(
    answer: (sql: string) => unknown[] = () => [],
    clock: Date | string = new Date((T + 7200) * 1000),
    simulated?: boolean,
  ) {
    const tx = new RecordingDb((sql) => (sql.includes('SELECT now()') ? [{ now: clock }] : answer(sql)));
    const transaction = jest.fn(async (work: (q: RecordingDb) => Promise<unknown>) => work(tx));
    const db = Object.assign(new RecordingDb(answer), { transaction });
    return { writer: new BitcoinPriceWriter(db as never, simulated), db, tx, transaction };
  }
  const isHeads = (sql: string) => sql.includes('ORDER BY h."time" DESC LIMIT 1');
  const verbs = (calls: readonly { sql: string }[]) =>
    calls.map((call) => call.sql.trim().split(/\s+/).slice(0, 2).join(' '));

  it('stores the quotes and extends every series with them in one transaction', async () => {
    const { writer, tx, transaction } = writerWith((sql) =>
      isHeads(sql)
        ? [
            { asset: 'btc', currency: 'chf', resolution: '1d', time: String(T + 60) },
            { asset: 'btc', currency: 'chf', resolution: '1w', time: T + 200 },
            { asset: 'btc', currency: 'chf', resolution: '1m', time: T - 3600 },
            { asset: 'btc', currency: 'chf', resolution: '1y', time: T + 120 },
            { asset: 'btc', currency: 'usd', resolution: '1d', time: T - 300 },
            // Another asset's series is no series of this price.
            { asset: 'ETH', currency: 'usd', resolution: '1w', time: T, simulated: false },
          ]
        : [],
    );
    const sourceTime = new Date((T + 120) * 1000 + 999);
    await writer.saveQuotes(
      [
        { currency: 'chf', price: 1 },
        { currency: 'usd', price: 2 },
      ],
      sourceTime,
    );
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(verbs(tx.calls)).toEqual([
      'SELECT now()',
      'INSERT INTO',
      'INSERT INTO',
      'SELECT k."asset",',
      'DELETE FROM',
      'INSERT INTO',
    ]);
    const current = [
      ['btc', 'btc'],
      ['chf', 'usd'],
      [1, 2],
      [sourceTime, sourceTime],
    ];
    // The lock of the series of each asset, once, with the clock: before anything is read.
    expect(tx.calls[0].sql).toContain('pg_advisory_xact_lock($1::int, k."key")');
    expect(tx.calls[0].sql).toContain('SELECT DISTINCT hashtext(a."asset") AS "key"');
    expect(tx.calls[0].params).toEqual([PRICE_SERIES_ADVISORY_LOCK, ['btc']]);
    // An answer without a read time counts as read at its write: the clock of the database is its sync time.
    const clock = new Date((T + 7200) * 1000);
    // One statement decides and writes: the newer source time wins, and the sync time is never moved back.
    expect(tx.calls[1].sql).toContain('ON CONFLICT ("asset", "currency") DO UPDATE');
    expect(tx.calls[1].sql).toContain('EXCLUDED."source_time" > "price_quote"."source_time"');
    expect(tx.calls[1].sql).toContain('"synced_at" = greatest("price_quote"."synced_at", EXCLUDED."synced_at")');
    expect(tx.calls[1].params).toEqual([...current, false, [clock, clock]]);
    // Every current price of Bitcoin is kept for good at its source time; a source time already stored stays.
    expect(tx.calls[2].sql).toContain('INSERT INTO "price_tick"');
    expect(tx.calls[2].sql).toContain('WHERE q."asset" = $5 OR (NOT $6::boolean AND NOT EXISTS (');
    expect(tx.calls[2].sql).toContain('ON CONFLICT ("asset", "currency", "time") DO NOTHING');
    expect(tx.calls[2].params).toEqual([...current, 'btc', false]);
    expect(tx.calls[3].params).toEqual([
      ['btc', 'btc'],
      ['chf', 'usd'],
      ['1d', '1w', '1m', '1y', 'all'],
    ]);
    // chf 1d: the newest point is in the same step and gives way; 1w has a newer point and stays; a series without a
    // point (chf all, usd but 1d) is left to the history job.
    expect(tx.calls[4].params).toEqual([['btc'], ['chf'], ['1d'], [T + 60]]);
    // A point at a second it already holds takes the written price only when that is the current price now, which
    // the order of price_quote decided: one order for both, so the newest point carries the current price.
    expect(tx.calls[5].sql).toContain(
      'DO UPDATE SET "synced_at" = greatest("price_point"."synced_at", EXCLUDED."synced_at"), "price" = CASE WHEN EXISTS (',
    );
    expect(tx.calls[5].sql).toContain(
      `AND q."price" = EXCLUDED."price" AND date_trunc('second', q."source_time") = EXCLUDED."time"`,
    );
    expect(tx.calls[5].sql).toContain(') THEN EXCLUDED."price" ELSE "price_point"."price" END');
    expect(tx.calls[5].sql).not.toContain(', "price" = EXCLUDED."price"');
    // The mark of a simulated point goes with the price it describes: the current price is that of this write only
    // with its mark, and the point then takes both, never the price of one source with the mark of the other.
    expect(tx.calls[5].sql.match(/AND q\."simulated" = EXCLUDED\."simulated"/g)).toHaveLength(2);
    expect(tx.calls[5].sql).toContain('"simulated" = CASE WHEN EXISTS (');
    expect(tx.calls[5].sql).toContain(') THEN EXCLUDED."simulated" ELSE "price_point"."simulated" END');
    expect(tx.calls[5].params).toEqual([
      Array(4).fill('btc'),
      ['chf', 'chf', 'chf', 'usd'],
      ['1d', '1m', '1y', '1d'],
      Array(4).fill(T + 120),
      [1, 1, 1, 2],
      false,
      Array(4).fill(clock),
    ]);
  });

  it('stores an answer nobody knows the read of for the time the source names, and not before that time has come', async () => {
    // The clock of the database at the write.
    const clock = new Date((T + 7200) * 1000);
    const quotes = [{ currency: 'chf' as const, price: 1 }];
    const unread = (sourceTime: Date) => ({ asset: 'btc', quotes, sourceTime, readAt: null });
    // The source names a time ten seconds ago, inside the lifetime of the cache the answer came out of.
    const named = new Date(clock.getTime() - 10_000);
    const { writer, tx } = writerWith();
    await expect(writer.prices.saveQuotes([unread(named)])).resolves.toEqual(named);
    // The current price, its sync time and the tick: all of the time the source names, none of this write's clock.
    expect(tx.calls[1].params).toEqual([['btc'], ['chf'], [1], [named], false, [named]]);
    expect(tx.calls[2].sql).toContain('INSERT INTO "price_tick"');
    expect(tx.calls[2].params).toEqual([['btc'], ['chf'], [1], [named], 'btc', false]);
    // A time the source names that has come exactly now is stored as well.
    const atClock = writerWith();
    await atClock.writer.prices.saveQuotes([unread(clock)]);
    expect(atClock.tx.calls[1].params).toEqual([['btc'], ['chf'], [1], [clock], false, [clock]]);
    // A time ahead of the clock: no time of this write stands in for it, so nothing of the asset is stored, and the
    // write answers no sync time: it was none.
    const ahead = writerWith();
    await expect(ahead.writer.prices.saveQuotes([unread(new Date(clock.getTime() + 1))])).resolves.toBeNull();
    expect(verbs(ahead.tx.calls)).toEqual(['SELECT now()']);
    // Beside an asset whose answer has its time, only the one ahead is left out.
    const mixed = writerWith();
    await mixed.writer.prices.saveQuotes([
      { ...unread(new Date(clock.getTime() + 1)), asset: 'ETH' },
      { asset: 'btc', quotes, sourceTime: named },
    ]);
    expect(mixed.tx.calls[1].params).toEqual([['btc'], ['chf'], [1], [named], false, [clock]]);
  });

  it('keeps an answer nobody knows the read of at the time of the source, and counts it as synced while the cache can hold it', async () => {
    const clock = new Date((T + 7200) * 1000);
    const quotes = [{ currency: 'chf' as const, price: 1 }];
    // The source names a time three minutes ago; the cache that answered was filled less than a minute ago.
    const named = new Date(clock.getTime() - 180_000);
    const filledAfter = new Date(clock.getTime() - SOURCE_CACHE_MS - 400);
    const unread = { asset: 'btc', quotes, sourceTime: named, readAt: null };
    const { writer, tx } = writerWith();
    // The price and the tick keep the time of the source, the same at every read; only the sync time is the later one.
    await expect(writer.prices.saveQuotes([{ ...unread, filledAfter }])).resolves.toEqual(filledAfter);
    expect(tx.calls[1].params).toEqual([['btc'], ['chf'], [1], [named], false, [filledAfter]]);
    expect(tx.calls[1].sql).toContain('"synced_at" = greatest("price_quote"."synced_at", EXCLUDED."synced_at")');
    expect(tx.calls[2].sql).toContain('INSERT INTO "price_tick"');
    expect(tx.calls[2].params).toEqual([['btc'], ['chf'], [1], [named], 'btc', false]);
    // A read half a minute later: the same price at the same time, synced half a minute later.
    const later = new Date(filledAfter.getTime() + QUOTE_INTERVAL_MS);
    const again = writerWith();
    await again.writer.prices.saveQuotes([{ ...unread, filledAfter: later }]);
    expect(again.tx.calls[1].params).toEqual([['btc'], ['chf'], [1], [named], false, [later]]);
    expect(again.tx.calls[2].params).toEqual(tx.calls[2].params);
    // The source names a later time than that: the price is never synced before the time it is of.
    const fresh = new Date(clock.getTime() - 5000);
    const newer = writerWith();
    await expect(newer.writer.prices.saveQuotes([{ ...unread, sourceTime: fresh, filledAfter }])).resolves.toEqual(
      fresh,
    );
    expect(newer.tx.calls[1].params).toEqual([['btc'], ['chf'], [1], [fresh], false, [fresh]]);
    // Several assets of one answer: each at its own source time, all with one sync time, the one the write answers.
    const batch = writerWith();
    await expect(
      batch.writer.prices.saveQuotes([
        { ...unread, asset: 'ETH', filledAfter },
        { ...unread, asset: 'ZCHF', sourceTime: fresh, filledAfter },
        { ...unread, asset: 'UNI', sourceTime: new Date(clock.getTime() + 1), filledAfter },
      ]),
    ).resolves.toEqual(fresh);
    expect(batch.tx.calls[1].params).toEqual([
      ['ETH', 'ZCHF'],
      ['chf', 'chf'],
      [1, 1],
      [named, fresh],
      false,
      [fresh, fresh],
    ]);
  });

  it('drops a series of the other source instead of extending it, but never one of Bitcoin', async () => {
    const { writer, tx } = writerWith((sql) =>
      isHeads(sql)
        ? [
            { asset: 'btc', currency: 'chf', resolution: '1d', time: T, simulated: true },
            { asset: 'ETH', currency: 'chf', resolution: '1d', time: T, simulated: true },
            { asset: 'ETH', currency: 'chf', resolution: '1w', time: T, simulated: false },
          ]
        : [],
    );
    const quotes = [{ currency: 'chf' as const, price: 1 }];
    const sourceTime = new Date((T + 300) * 1000);
    await writer.prices.saveQuotes(['btc', 'ETH'].map((asset) => ({ asset, quotes, sourceTime })));
    const deletes = tx.calls.filter((call) => call.sql.includes('DELETE FROM'));
    expect(deletes.map((call) => call.params)).toEqual([
      [['ETH'], ['chf'], ['1d']],
      [['ETH'], ['chf'], ['1w'], [T]],
    ]);
    expect(tx.calls[tx.calls.length - 1].params).toEqual([
      ['btc', 'ETH'],
      ['chf', 'chf'],
      ['1d', '1w'],
      [T + 300, T + 300],
      [1, 1],
      false,
      Array(2).fill(new Date((T + 7200) * 1000)),
    ]);
  });

  it.each([
    ['real', false],
    ['simulated', true],
  ])('drops the points of the other source than the %s one, but none of Bitcoin', async (_case, simulated) => {
    const { writer, db } = writerWith(undefined, undefined, simulated);
    await writer.prices.dropOtherSource('btc', 'chf', '1d');
    expect(db.calls).toHaveLength(0);
    await writer.prices.dropOtherSource('ETH', 'chf', '1d');
    expect(db.calls[0].sql).toContain('"simulated" <> $4');
    expect(db.calls[0].params).toEqual(['ETH', 'chf', '1d', simulated]);
  });

  it('marks the current prices of the simulator as simulated', async () => {
    const { writer, tx } = writerWith(undefined, undefined, true);
    const sourceTime = new Date(T * 1000);
    await writer.saveQuotes([{ currency: 'chf', price: 1 }], sourceTime);
    expect(tx.calls[1].sql).toContain('INSERT INTO "price_quote"');
    expect(tx.calls[1].params).toEqual([['btc'], ['chf'], [1], [sourceTime], true, [new Date((T + 7200) * 1000)]]);
  });

  it('stores each asset with its own source time', async () => {
    const { writer, tx } = writerWith();
    const [first, second] = [new Date(T * 1000), new Date((T - 60) * 1000)];
    await writer.prices.saveQuotes([
      { asset: 'btc', quotes: [{ currency: 'chf', price: 1 }], sourceTime: first },
      { asset: 'ETH', quotes: [{ currency: 'usd', price: 2 }], sourceTime: second },
    ]);
    const clock = new Date((T + 7200) * 1000);
    expect(tx.calls[1].params).toEqual([
      ['btc', 'ETH'],
      ['chf', 'usd'],
      [1, 2],
      [first, second],
      false,
      [clock, clock],
    ]);
  });

  it('reads the prices to keep, those of contracts only for the simulator', async () => {
    const rows = [{ asset: 'btc', market_id: 'bitcoin', simulated_usd: 88_000 }];
    const real = writerWith(() => rows);
    await expect(real.writer.prices.sources()).resolves.toEqual([
      { asset: 'btc', marketId: 'bitcoin', simulatedUsd: 88_000 },
    ]);
    expect(real.db.calls[0].params).toEqual(['btc', false]);
    const simulator = writerWith(() => rows, undefined, true);
    await simulator.writer.prices.sources();
    expect(simulator.db.calls[0].params).toEqual(['btc', true]);
  });

  it.each([
    ['granted', { day: 999, minute: 9 }],
    ['day', { day: 1000, minute: 10 }],
    ['minute', { day: 999, minute: 10 }],
  ])('answers %s for a request after %j, and counts only a granted one', async (answer, used) => {
    const { writer, tx, transaction } = writerWith((sql) => (sql.includes('AS "minute"') ? [used] : []));
    await expect(writer.prices.takeRequest(1000, 10)).resolves.toBe(answer);
    expect(transaction).toHaveBeenCalledTimes(1);
    // The lock first: two instances of the sync service may ask at the same time.
    expect(tx.calls[0].params).toEqual([PRICE_REQUEST_ADVISORY_LOCK]);
    const counted = tx.calls.filter((call) => call.sql.includes('INSERT INTO "price_request_day"'));
    expect(counted).toHaveLength(answer === 'granted' ? 1 : 0);
  });

  it.each([
    [true, [{ day: '2027-01-15' }]],
    [false, []],
  ])('answers %s for a request of a reload when the database counted %j', async (answer, counted) => {
    const { writer, tx, transaction } = writerWith((sql) => (sql.includes('INSERT INTO') ? counted : []));
    await expect(writer.prices.takeReloadRequest(240)).resolves.toBe(answer);
    expect(transaction).toHaveBeenCalledTimes(1);
    // Under the lock of the history requests, which are counted in the same row.
    expect(tx.calls.map((call) => call.params)).toEqual([[PRICE_REQUEST_ADVISORY_LOCK], [240]]);
  });

  it('reads the current prices of an asset as one text', async () => {
    const { writer, db } = writerWith(() => [{ state: 'chf=1/false' }]);
    await expect(writer.prices.quoteState('ETH')).resolves.toBe('chf=1/false');
    expect(db.calls[0].params).toEqual(['ETH']);
  });

  it("takes a source time ahead of the database's clock as its now, for the price, the tick and the series", async () => {
    const { writer, tx } = writerWith(
      (sql) => (isHeads(sql) ? [{ asset: 'btc', currency: 'chf', resolution: '1d', time: T - 300 }] : []),
      new Date(T * 1000 + 500),
    );
    await writer.saveQuotes([{ currency: 'chf', price: 1 }], new Date((T + 3600) * 1000));
    expect(tx.calls[1].params[3]).toEqual([new Date(T * 1000 + 500)]);
    expect(tx.calls[2].params[3]).toEqual([new Date(T * 1000 + 500)]);
    expect(tx.calls[4].params[3]).toEqual([T]);
  });

  it('stores an answer for the time it was read at, whenever and however often it is written', async () => {
    const named = new Date((T + 3600) * 1000);
    const readAt = new Date(T * 1000);
    const quotes = [{ currency: 'chf' as const, price: 1 }];
    // At once, 20 minutes after the read, and after the time the answer named: the same times each.
    for (const clock of [T, T + 1200, T + 7200]) {
      const { writer, tx } = writerWith(
        (sql) => (isHeads(sql) ? [{ asset: 'btc', currency: 'chf', resolution: '1d', time: T - 300 }] : []),
        new Date(clock * 1000),
      );
      const syncedAt = await writer.prices.saveQuotes([{ asset: 'btc', quotes, sourceTime: named, readAt }]);
      // The source time is the read time, which is also the sync time: no later write makes the answer newer.
      expect(tx.calls[1].params.slice(3)).toEqual([[readAt], false, [readAt]]);
      expect(tx.calls[2].params[3]).toEqual([readAt]);
      expect(tx.calls[4].params.slice(3)).toEqual([[T], [1], false, [readAt]]);
      expect(syncedAt).toEqual(readAt);
    }
    // A source time that had come when the answer was read is stored as it is.
    const { writer, tx } = writerWith(() => [], new Date((T + 7200) * 1000));
    const real = new Date((T - 60) * 1000);
    await writer.prices.saveQuotes([{ asset: 'btc', quotes, sourceTime: real, readAt }]);
    expect(tx.calls[1].params.slice(3)).toEqual([[real], false, [readAt]]);
  });

  it('takes the read time of an answer as it is, whatever the clock of the write says', async () => {
    const readAt = new Date((T + 5) * 1000);
    const named = new Date((T + 60) * 1000);
    const quotes = [{ currency: 'chf' as const, price: 1 }];
    // The clock of the write behind the read, at it and after it, and the same answer written again: one time each.
    for (const clock of [T, T + 5, T + 600, T + 600]) {
      const { writer, tx } = writerWith(() => [], new Date(clock * 1000));
      const syncedAt = await writer.prices.saveQuotes([
        { asset: 'btc', quotes, sourceTime: named, readAt },
        { asset: 'ETH', quotes, sourceTime: new Date((T - 60) * 1000), readAt },
      ]);
      expect(tx.calls[1].params.slice(3)).toEqual([[readAt, new Date((T - 60) * 1000)], false, [readAt, readAt]]);
      expect(tx.calls[2].params[3]).toEqual([readAt, new Date((T - 60) * 1000)]);
      expect(syncedAt).toEqual(readAt);
    }
  });

  it.each<[string, number]>([
    ['infinite', Infinity],
    ['not a number', NaN],
    ['zero', 0],
    ['below zero', -1],
    ['negative and infinite', -Infinity],
  ])('refuses a write with a price that is %s, and a fill with such a point, before any statement', async (_c, bad) => {
    const { writer, tx, db } = writerWith();
    const sourceTime = new Date(T * 1000);
    const good = { asset: 'btc', quotes: [{ currency: 'chf' as const, price: 1 }], sourceTime };
    const wrong = { asset: 'ETH', quotes: [{ currency: 'usd' as const, price: bad }], sourceTime };
    await expect(writer.prices.saveQuotes([good, wrong])).rejects.toThrow(
      'the price of ETH in usd is not a positive finite number',
    );
    const points = [
      { time: T, price: 1 },
      { time: T + 300, price: bad },
    ];
    await expect(writer.prices.addPoints('ETH', 'usd', '1d', points, 300)).rejects.toThrow(
      'a point of ETH in usd has a price that is not a positive finite number',
    );
    expect([tx.calls, db.calls]).toEqual([[], []]);
  });

  it('stores the largest and the smallest number that is a price', async () => {
    const { writer, tx } = writerWith();
    const quotes = [
      { currency: 'chf' as const, price: Number.MAX_VALUE },
      { currency: 'usd' as const, price: Number.MIN_VALUE },
    ];
    await writer.saveQuotes(quotes, new Date(T * 1000));
    expect(tx.calls[1].params[2]).toEqual([Number.MAX_VALUE, Number.MIN_VALUE]);
  });

  describe('before the migration of the asset prices', () => {
    const old = { prices: async () => false };
    const head = { asset: 'btc', currency: 'chf', resolution: '1d', time: T - 300 };
    const oldWriter = (simulated: boolean) => {
      const tx = new RecordingDb((sql) => {
        if (sql.includes('SELECT now()')) {
          return [{ now: new Date(T * 1000) }];
        }
        // The literal the statement reads in place of the missing column.
        return isHeads(sql) ? [{ ...head, simulated }] : [];
      });
      const transaction = async (work: (q: RecordingDb) => Promise<unknown>) => work(tx);
      return {
        tx,
        writer: new PriceWriter(Object.assign(new RecordingDb(), { transaction }) as never, simulated, old),
      };
    };

    it.each([false, true])('writes Bitcoin without the mark of a point, simulated: %s', async (simulated) => {
      const { tx, writer } = oldWriter(simulated);
      const quotes = [{ currency: 'chf' as const, price: 1 }];
      await writer.saveQuotes([{ asset: 'btc', quotes, sourceTime: new Date(T * 1000) }]);
      const [, , , heads, points] = tx.calls;
      expect(heads.sql).not.toContain('h."simulated"');
      expect(heads.sql).toContain(`${simulated} AS "simulated"`);
      expect(points.sql).toContain('INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price",');
      expect(points.sql).not.toContain('"simulated"');
      expect(points.sql).not.toContain('$7');
      expect(points.params).toEqual([['btc'], ['chf'], ['1d'], [T], [1], [new Date(T * 1000)]]);
      // The series of Bitcoin is never dropped for the source of its newest point.
      expect(tx.calls).toHaveLength(5);
      await writer.addPoints('btc', 'chf', '1d', [{ time: T, price: 1 }], 300);
    });

    it('fills the series of Bitcoin without the mark, and refuses the price of any other asset', async () => {
      const db = new RecordingDb();
      const transaction = async (work: (q: RecordingDb) => Promise<unknown>) => work(db);
      const writer = new PriceWriter(Object.assign(db, { transaction }) as never, true, old);
      await writer.addPoints('btc', 'chf', '1d', [{ time: T, price: 1 }], 300);
      expect(db.calls[1].sql).not.toContain('"simulated"');
      expect(db.calls[1].params).toEqual(['btc', 'chf', '1d', [T], [1], 300]);
      const refused = 'the migration of the asset prices has not run: only prices of Bitcoin are stored';
      await expect(writer.addPoints('ETH', 'chf', '1d', [{ time: T, price: 1 }], 300)).rejects.toThrow(refused);
      const { tx, writer: quotes } = oldWriter(false);
      const eth = { asset: 'ETH', quotes: [{ currency: 'chf' as const, price: 1 }], sourceTime: new Date(T * 1000) };
      await expect(quotes.saveQuotes([eth])).rejects.toThrow(refused);
      expect(tx.calls).toEqual([]);
    });
  });

  describe('the schema of the asset prices', () => {
    it('asks the catalog until the migrations ran, and never again after that', async () => {
      const columns = new Set<string>();
      const db = new RecordingDb((_sql, [table, column]) => (columns.has(`${table}.${column}`) ? [{}] : []));
      const schema = new PriceSchema(db);
      await expect(Promise.all([schema.prices(), schema.reloads()])).resolves.toEqual([false, false]);
      columns.add('price_point.simulated');
      await expect(Promise.all([schema.prices(), schema.reloads()])).resolves.toEqual([true, false]);
      columns.add('asset_reload.request_id');
      await expect(Promise.all([schema.prices(), schema.reloads()])).resolves.toEqual([true, true]);
      const asked = db.calls.length;
      await expect(Promise.all([schema.prices(), schema.reloads()])).resolves.toEqual([true, true]);
      expect(db.calls).toHaveLength(asked);
      expect(db.calls[0].sql).toContain('"attrelid" = to_regclass($1)');
      expect(db.calls[0].sql).toContain('NOT "attisdropped"');
      await expect(Promise.all([MIGRATED.prices(), MIGRATED.reloads()])).resolves.toEqual([true, true]);
    });

    it('lets a job wait as itself: its name, its interval, its place beside /health and its events', async () => {
      let isReady = false;
      const job = {
        name: 'price-x',
        intervalMs: 5,
        inHealth: false,
        independent: true,
        triggered: jest.fn(),
        advancedAt: () => 7,
        run: jest.fn(async () => ({ lagSeconds: 1 })),
      };
      const log = new MemoryLogger();
      const waiting = afterMigration(job, async () => isReady, log);
      expect(waiting).toMatchObject({ name: 'price-x', intervalMs: 5, inHealth: false, independent: true });
      expect(waiting.advancedAt?.()).toBe(7);
      expect(afterMigration({ ...job, advancedAt: undefined }, async () => true, log).advancedAt).toBeUndefined();
      // An event that comes while it waits is not lost: the job is told, and finds it with its first run.
      waiting.triggered?.({ name: 'answer', at: 1 });
      expect(job.triggered).toHaveBeenCalledWith({ name: 'answer', at: 1 });
      await expect(waiting.run()).resolves.toEqual({ partial: true });
      await expect(waiting.run()).resolves.toEqual({ partial: true });
      expect(job.run).not.toHaveBeenCalled();
      expect(log.entries).toHaveLength(1);
      isReady = true;
      await expect(waiting.run()).resolves.toEqual({ lagSeconds: 1 });
    });
  });

  it('takes the clock as a string, as a driver may give it', async () => {
    const { writer, tx } = writerWith(() => [], new Date(T * 1000).toISOString());
    await writer.saveQuotes([{ currency: 'chf', price: 1 }], new Date((T + 60) * 1000));
    expect(tx.calls[1].params[3]).toEqual([new Date(T * 1000)]);
  });

  it('writes no series point when every series has a newer one', async () => {
    const { writer, tx } = writerWith((sql) =>
      isHeads(sql)
        ? ['1d', '1w', '1m', '1y', 'all'].map((resolution) => ({
            asset: 'btc',
            currency: 'eur',
            resolution,
            time: T + 1,
          }))
        : [],
    );
    await writer.saveQuotes([{ currency: 'eur', price: 3 }], new Date(T * 1000));
    expect(verbs(tx.calls)).toEqual(['SELECT now()', 'INSERT INTO', 'INSERT INTO', 'SELECT k."asset",']);
  });

  it('reads a series oldest first as numbers', async () => {
    const { writer, db } = writerWith(() => [
      { time: '10', price: '1.5' },
      { time: 20, price: 2 },
    ]);
    await expect(writer.series('eur', '1w')).resolves.toEqual([
      { time: 10, price: 1.5 },
      { time: 20, price: 2 },
    ]);
    expect(db.calls[0].sql).toContain('ORDER BY "time"');
    expect(db.calls[0].params).toEqual(['btc', 'eur', '1w']);
  });

  it('adds missing points without touching stored ones, and nothing for none', async () => {
    const { writer, tx, transaction } = writerWith();
    await writer.addPoints('usd', '1y', [], 86_400);
    expect(transaction).not.toHaveBeenCalled();
    await writer.addPoints(
      'usd',
      '1y',
      [
        { time: 10, price: 1 },
        { time: 20, price: 2 },
      ],
      86_400,
    );
    // One transaction: the lock of the series of the asset in a statement of its own, then the look and the insert.
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(tx.calls).toHaveLength(2);
    expect(tx.calls[0].sql).toBe('SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))');
    expect(tx.calls[0].params).toEqual([PRICE_SERIES_ADVISORY_LOCK, 'btc']);
    expect(tx.calls[1].sql).toContain('ON CONFLICT ("asset", "currency", "resolution", "time") DO NOTHING');
    expect(tx.calls[1].sql).toContain('WHERE NOT EXISTS (');
    // Of several points of one step the newest is the one that is looked at.
    expect(tx.calls[1].sql).toContain('SELECT DISTINCT ON (floor(u."time" / $6::double precision))');
    expect(tx.calls[1].params).toEqual(['btc', 'usd', '1y', [10, 20], [1, 2], 86_400, false]);
  });

  it('drops the points before the period but the newest of them close to its start', async () => {
    const { writer, db } = writerWith();
    await writer.prune('chf', '1m', T, 10_800);
    expect(db.calls[0].sql).toContain('"time" IS DISTINCT FROM (');
    expect(db.calls[0].sql).toContain('"time" >= to_timestamp($4 - $5)');
    expect(db.calls[0].sql).toMatch(/AND "time" < \(SELECT max\("time"\) FROM "price_point"/);
    expect(db.calls[0].params).toEqual(['btc', 'chf', '1m', T, 10_800]);
  });
});

describe('price series', () => {
  const T = 1_800_000_000;

  it('has the step of the source per period', () => {
    expect(PERIOD_STEP_SECONDS).toEqual({ '1d': 300, '1w': 3600, '1m': 3600, '1y': 86_400, all: 86_400 });
    expect(stepOf(T + 299, 300)).toBe(stepOf(T, 300));
    expect(stepOf(T + 300, 300)).toBe(stepOf(T, 300) + 1);
  });

  it('lets the current price follow the newest point within its step and add one in the next', () => {
    expect(headWrite(undefined, T, 300)).toBeNull();
    expect(headWrite(T, T + 299, 300)).toEqual({ remove: T });
    expect(headWrite(T + 299, T + 299, 300)).toEqual({ remove: null });
    expect(headWrite(T + 299, T + 300, 300)).toEqual({ remove: null });
    expect(headWrite(T + 10, T + 9, 300)).toBeNull();
    // Up to three steps on it extends the series; further on the gap is left to the history job.
    expect(headWrite(T, T + 3 * 300, 300)).toEqual({ remove: null });
    expect(headWrite(T, T + 4 * 300, 300)).toBeNull();
    // Measured in seconds, as the stale end of `seriesHoles`: three steps of the step index can be almost four in time.
    expect(headWrite(T, T + 4 * 300 - 1, 300)).toBeNull();
    // A price without a history at its source starts its series and goes on after any gap, but never backwards.
    expect(headWrite(undefined, T, 300, true)).toEqual({ remove: null });
    expect(headWrite(T, T + 40 * 300, 300, true)).toEqual({ remove: null });
    expect(headWrite(T, T + 299, 300, true)).toEqual({ remove: T });
    expect(headWrite(T + 10, T + 9, 300, true)).toBeNull();
  });

  it('keeps each period from its length back, and all of `all`', () => {
    expect(keepFrom('1d', T)).toBe(T - 86_400);
    expect(keepFrom('1y', T)).toBe(T - 365 * 86_400);
    expect(keepFrom('all', T)).toBeNull();
  });

  it('finds the holes of a series', () => {
    const now = T;
    const from = now - 86_400;
    expect(seriesHoles([], '1d', now)).toEqual(['empty']);
    const full = Array.from({ length: 289 }, (_, index) => ({ time: from + index * 300, price: 1 }));
    expect(seriesHoles(full, '1d', now)).toEqual([]);
    // Up to three steps apart is no hole.
    expect(seriesHoles([{ time: from + 900, price: 1 }, ...full.slice(4)], '1d', now)).toEqual([]);
    expect(seriesHoles(full.slice(4), '1d', now)).toEqual([`before ${from + 1200}`]);
    expect(seriesHoles([...full.slice(0, 10), ...full.slice(14)], '1d', now)).toEqual([
      `${from + 2700}-${from + 4200}`,
    ]);
    // Two points up to two steps apart leave every time within a step of a point; three steps apart is a hole.
    expect(seriesHoles([...full.slice(0, 10), ...full.slice(11)], '1d', now)).toEqual([]);
    expect(seriesHoles([...full.slice(0, 10), ...full.slice(12)], '1d', now)).toEqual([
      `${from + 2700}-${from + 3600}`,
    ]);
    expect(
      seriesHoles(
        [
          { time: now - 2 * 86_400 - 60, price: 1 },
          { time: now - 60, price: 1 },
        ],
        'all',
        now,
      ),
    ).toEqual([]);
    expect(
      seriesHoles(
        [
          { time: now - 3 * 86_400, price: 1 },
          { time: now - 60, price: 1 },
        ],
        'all',
        now,
      ),
    ).toEqual([`${now - 3 * 86_400}-${now - 60}`]);
    expect(seriesHoles(full.slice(0, 285), '1d', now)).toEqual([`after ${now - 1200}`]);
    expect(
      seriesHoles(
        [
          { time: 1, price: 1 },
          { time: now, price: 1 },
        ],
        'all',
        now,
      ),
    ).toEqual([`1-${now}`]);
    expect(seriesHoles([{ time: now - 3 * 86_400, price: 1 }], 'all', now)).toEqual([]);
  });

  it('takes from the source only steps without a point, the newest per step, never the current one', () => {
    const stored = [{ time: T + 10, price: 1 }];
    const source = [
      { time: T - 600, price: 5 },
      { time: T - 290, price: 6 },
      { time: T - 10, price: 7 },
      { time: T + 20, price: 8 },
      { time: T + 310, price: 9 },
    ];
    expect(missingPoints(stored, source, 300, T + 320)).toEqual([
      { time: T - 600, price: 5 },
      { time: T - 10, price: 7 },
    ]);
    expect(missingPoints([], [], 300, T)).toEqual([]);
  });

  it('merges two series oldest first', () => {
    expect(
      mergeSeries(
        [
          { time: 1, price: 1 },
          { time: 5, price: 5 },
        ],
        [{ time: 3, price: 3 }],
      ).map((point) => point.time),
    ).toEqual([1, 3, 5]);
  });
});

describe('price jobs', () => {
  const config = readPriceSyncConfig(ENV)!;
  const NOW_S = NOW / 1000;
  const chart = (times: readonly number[]) => ({ prices: times.map((time, index) => [time * 1000, index + 1]) });
  const covered = (period: PricePeriod, count: number, end = NOW_S) =>
    Array.from({ length: count }, (_, index) => ({
      time: end - (count - 1 - index) * PERIOD_STEP_SECONDS[period],
      price: 1,
    }));
  const FULL = { '1d': 289, '1w': 169, '1m': 721, '1y': 366, all: 366 };
  /** Stored series without a hole but in `period`, whose series `stored` answers. */
  const only =
    (period: string, stored: (currency: string) => SeriesPoint[] = () => [], clock = () => NOW) =>
    (currency: string, asked: string) =>
      asked === period
        ? stored(currency)
        : covered(asked as PricePeriod, FULL[asked as PricePeriod], Math.floor(clock() / 1000));

  const BTC: PriceSource = { asset: 'btc', marketId: 'bitcoin', simulatedUsd: 88_000 };
  const ETH: PriceSource = { asset: 'ETH', marketId: 'ethereum', simulatedUsd: 3000 };
  const GRT: PriceSource = { asset: 'GRT', marketId: 'the-graph', simulatedUsd: 0.06 };
  /** One price in every currency of the wallet, of now. */
  const every = (price: number) => ({ chf: price, eur: price, usd: price, last_updated_at: NOW_S });

  function setup(
    answer: (url: URL) => unknown,
    stored: (currency: string, period: string, asset: string) => SeriesPoint[] = () => [],
    { sources = [BTC], budget = UNLIMITED, using = config, clock = () => NOW, stopping, cache } = {} as {
      sources?: PriceSource[];
      budget?: RequestBudget;
      using?: typeof config;
      clock?: () => number;
      stopping?: () => boolean;
      /** The source is behind the price proxy, which says of each answer where it comes from. */
      cache?: () => CacheStatus;
    },
  ) {
    const client = {
      getJson: jest.fn(async (url: URL, _access: PriceAccess, _maxBytes: number) => answer(url)),
    };
    const asked: SourceClient = cache
      ? {
          ...client,
          getAnswer: async (url, access, maxBytes) => ({
            body: await client.getJson(url, access, maxBytes),
            cache: cache(),
          }),
        }
      : client;
    const writer = {
      sources: jest.fn(async () => sources),
      saveQuotes: jest.fn(async (_prices: readonly AssetQuotes[]) => new Date(clock())),
      series: jest.fn(async (asset: string, currency: string, period: string) => stored(currency, period, asset)),
      addPoints: jest.fn(async () => undefined),
      prune: jest.fn(async () => undefined),
      dropOtherSource: jest.fn(async () => undefined),
    };
    const log = new MemoryLogger();
    const job = (name: string) => jobs.find((entry) => entry.name === name)!;
    // The runner tells a job of each trigger; the tests run it by hand.
    const retry = jest.fn((name: string, _afterMs: number, event?: JobEvent) => job(name).triggered?.(event));
    const storedEvent = jest.fn();
    const requests = new MemoryRequests(clock);
    const tools = { budget, requests, log, retry, stopping, stored: storedEvent, now: clock };
    const jobs = priceJobs(using, asked, writer, tools);
    const paths = () => client.getJson.mock.calls.map(([url]) => `${url.pathname.split('/')[4]}${url.search}`);
    /** The quote job, then the one it starts for the other assets; answers the result of the first. */
    const runQuotes = async () => {
      try {
        return await job(QUOTE_JOB).run();
      } finally {
        await job(ASSET_QUOTE_JOB).run();
      }
    };
    return { client, writer, jobs, job, log, retry, storedEvent, paths, runQuotes, requests };
  }

  it('has a quote job and one history job per period for Bitcoin, and two jobs beside /health for the others', () => {
    const { jobs } = setup(() => ({}));
    expect(jobs.map((job) => [job.name, job.intervalMs, job.inHealth])).toEqual([
      [QUOTE_JOB, QUOTE_INTERVAL_MS, undefined],
      ['price-history-1d', HISTORY_INTERVAL_MS, undefined],
      ['price-history-1w', HISTORY_INTERVAL_MS, undefined],
      ['price-history-1m', HISTORY_INTERVAL_MS, undefined],
      ['price-history-1y', HISTORY_INTERVAL_MS, undefined],
      ['price-history-all', HISTORY_INTERVAL_MS, undefined],
      ['price-quotes-assets', HISTORY_INTERVAL_MS, false],
      ['price-history-assets', HISTORY_INTERVAL_MS, false],
    ]);
    // The limit of a current price is what the source can deliver: its cache, one interval and the time of a run.
    expect(QUOTE_FRESH_MS).toBe(SOURCE_CACHE_MS + QUOTE_INTERVAL_MS + QUOTE_RUN_MARGIN_MS);
    expect([SOURCE_CACHE_MS, QUOTE_INTERVAL_MS, QUOTE_RUN_MARGIN_MS, QUOTE_FRESH_MS]).toEqual([
      60_000, 30_000, 30_000, 120_000,
    ]);
    expect(HISTORY_DAYS).toEqual({ '1d': '1', '1w': '7', '1m': '30', '1y': '365', all: 'max' });
  });

  it('hands a source time ahead of the clock to the writer with the time it was read at, with no lag', async () => {
    const { writer, job } = setup(() => ({ bitcoin: { chf: 72_000, last_updated_at: NOW_S + 3600 } }));
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 0 });
    expect(writer.saveQuotes).toHaveBeenCalledWith([
      {
        asset: 'btc',
        quotes: [{ currency: 'chf', price: 72_000 }],
        sourceTime: new Date((NOW_S + 3600) * 1000),
        readAt: new Date(NOW),
      },
    ]);
  });

  it('stores the prices of the other assets with the time their answer was read at, however late it stores them', async () => {
    let now = NOW;
    const answer = { bitcoin: every(88_000), ethereum: { ...every(3000), last_updated_at: NOW_S + 3600 } };
    const { writer, job } = setup(() => answer, undefined, { sources: [BTC, ETH], clock: () => now });
    await job(QUOTE_JOB).run();
    // The job of the other assets gets to the answer a minute later: the answer is as old as it was then.
    now = NOW + 60_000;
    await job(ASSET_QUOTE_JOB).run();
    expect(writer.saveQuotes.mock.calls.map(([[price]]) => [price.asset, price.readAt])).toEqual([
      ['btc', new Date(NOW)],
      ['ETH', new Date(NOW)],
    ]);
  });

  it('takes a stale copy of the price proxy as a failed read in every job, and stores nothing of it', async () => {
    const answer = (url: URL) =>
      url.pathname.endsWith('price')
        ? { bitcoin: every(88_000), ethereum: every(3000) }
        : chart([NOW_S - 86_400 * 2, NOW_S - 86_400]);
    const { client, writer, job, log, retry, requests } = setup(answer, undefined, {
      sources: [BTC, ETH],
      cache: () => 'stale',
    });
    const stale = 'prices.example answered a stale copy: the price source failed';
    // The quote job: the run fails, so the prices go stale as they do while the source fails.
    await expect(job(QUOTE_JOB).run()).rejects.toThrow(stale);
    expect(writer.saveQuotes).not.toHaveBeenCalled();
    // The job of the other assets gets no answer to store either.
    expect(retry).not.toHaveBeenCalled();
    await expect(job(ASSET_QUOTE_JOB).run()).resolves.toBeUndefined();
    // The history of Bitcoin.
    await expect(job('price-history-all').run()).rejects.toThrow(
      `price history all not synced (chf: ${stale}; eur: ${stale}; usd: ${stale})`,
    );
    // The history of the other assets: each series fails, is logged and rests.
    await expect(job(ASSET_HISTORY_JOB).run()).resolves.toEqual({ leftOut: 0 });
    const failed = log.entries.filter((entry) => entry.message === 'price history of an asset not synced');
    expect(failed).toHaveLength(PRICE_PERIODS.length * PRICE_CURRENCIES.length);
    expect(failed.every((entry) => entry.fields.asset === 'ETH' && entry.fields.error === stale)).toBe(true);
    expect(writer.saveQuotes).not.toHaveBeenCalled();
    expect(writer.addPoints).not.toHaveBeenCalled();
    // A failed read is ended as one: no answer is noted, and the URL is free for a fresh answer at once.
    await expect(requests.beginFresh(client.getJson.mock.calls[0][0])).resolves.not.toBeNull();
  });

  it('stores a hit of the price proxy with the time of the read that filled its cache, so it renews no sync time', async () => {
    let now = NOW;
    let cache: CacheStatus = 'fresh';
    const answer = { bitcoin: every(88_000), ethereum: every(3000) };
    const { writer, runQuotes, requests, client } = setup(() => answer, undefined, {
      sources: [BTC, ETH],
      clock: () => now,
      cache: () => cache,
    });
    await runQuotes();
    // Half a minute later the proxy answers from its cache: the same answer, read when it was read first.
    now = NOW + QUOTE_INTERVAL_MS;
    cache = 'hit';
    await expect(runQuotes()).resolves.toEqual({ lagSeconds: 30 });
    expect(writer.saveQuotes.mock.calls.map(([[price]]) => [price.asset, price.readAt])).toEqual([
      ['btc', new Date(NOW)],
      ['ETH', new Date(NOW)],
      ['btc', new Date(NOW)],
      ['ETH', new Date(NOW)],
    ]);
    // A hit notes no answer: the cache is as old as the read that filled it.
    const url = client.getJson.mock.calls[0][0];
    now = NOW + SOURCE_CACHE_MS - 1;
    await expect(requests.beginFresh(url)).resolves.toBeNull();
    now = NOW + SOURCE_CACHE_MS;
    const fresh = (await requests.beginFresh(url))!;
    await requests.failed(fresh);
  });

  it('makes up no read time for a hit whose fill it did not note: two reads of it, a restart between them, hand on the same', async () => {
    let now = NOW + 5000;
    // Another user of the proxy filled the cache: the answer names its own time, a few seconds before the fill.
    const answer = { bitcoin: every(88_000), ethereum: every(3000) };
    const filled = { sources: [BTC, ETH], clock: () => now, cache: (): CacheStatus => 'hit' };
    const first = setup(() => answer, undefined, filled);
    await expect(first.runQuotes()).resolves.toEqual({ lagSeconds: 5 });
    // The process restarts, and half a minute later reads the same cached answer again.
    now = NOW + 5000 + QUOTE_INTERVAL_MS;
    const second = setup(() => answer, undefined, filled);
    await expect(second.runQuotes()).resolves.toEqual({ lagSeconds: 35 });
    // No read time at all, for Bitcoin and for the other assets: the writer stores such an answer for the time the
    // source names, which is the same at both reads. No clock of a read stands in for it. What differs is from when
    // on the prices count as synced: the lifetime of the cache before each request was begun.
    const handed = [first, second].flatMap(({ writer }) =>
      writer.saveQuotes.mock.calls.map(([[price]]) => [price.asset, price.sourceTime, price.readAt, price.filledAfter]),
    );
    const [early, late] = [NOW + 5000, NOW + 5000 + QUOTE_INTERVAL_MS].map((at) => new Date(at - SOURCE_CACHE_MS));
    expect(handed).toEqual([
      ['btc', new Date(NOW), null, early],
      ['ETH', new Date(NOW), null, early],
      ['btc', new Date(NOW), null, late],
      ['ETH', new Date(NOW), null, late],
    ]);
    // The answer of the source that follows is read at its own time, and a hit within its cache at that time.
    let cache: CacheStatus = 'fresh';
    const third = setup(() => answer, undefined, { ...filled, cache: () => cache });
    await third.runQuotes();
    const read = now;
    now += QUOTE_INTERVAL_MS;
    cache = 'hit';
    await third.runQuotes();
    expect(third.writer.saveQuotes.mock.calls.map(([[price]]) => price.readAt)).toEqual(Array(4).fill(new Date(read)));
    // An answer with a read time needs no other one.
    expect(third.writer.saveQuotes.mock.calls.map(([[price]]) => price.filledAfter)).toEqual(Array(4).fill(undefined));
    // Once the cache has let that answer go, a hit is of a fill nobody here noted again.
    now = read + SOURCE_CACHE_MS;
    await third.runQuotes();
    expect(third.writer.saveQuotes.mock.lastCall![0][0].readAt).toBeNull();
  });

  it('keeps a price known from one answer of the source to the next behind the cache, and stale once it stops', async () => {
    let now = NOW;
    let cache: CacheStatus = 'fresh';
    const { writer, runQuotes } = setup(() => ({ bitcoin: every(88_000) }), undefined, {
      clock: () => now,
      cache: () => cache,
    });
    /** The sync time the price of Bitcoin is stored with. */
    const syncedAt = () =>
      writer.saveQuotes.mock.calls.filter(([prices]) => prices[0]?.asset === 'btc').at(-1)![0][0].readAt!;
    const isStale = (at: number) => priceFreshness(syncedAt(), QUOTE_FRESH_MS, at).stale;
    /** What the watch of the asset states compares: an event `assets` is sent when it differs. */
    const states = (at: number) => {
      const quote = {
        currency: 'chf',
        price: 88_000,
        sourceTime: new Date(NOW),
        syncedAt: syncedAt(),
        simulated: false,
      };
      const listed = { priceAsset: 'btc', source: 'market', quoteAsset: null, testValue: false } as const;
      const rows: AssetRows = { asset: 'BTC', listed, quotes: [quote], contract: null, series: [] };
      return answerStates([rows], at);
    };
    const unchanged = { price: [], history: [] };

    // The source answers, and the proxy keeps that answer for 60 s.
    await runQuotes();
    const told = states(NOW);
    // The run inside the cache gets the same answer again: nothing is renewed.
    now = NOW + QUOTE_INTERVAL_MS;
    cache = 'hit';
    await runQuotes();
    expect(syncedAt()).toEqual(new Date(NOW));
    // The run after the end of the cache gets the next answer of the source, and may take its time to store it: the
    // price stays known all the way, and no event tells of a state that came and went.
    now = NOW + SOURCE_CACHE_MS + QUOTE_INTERVAL_MS;
    for (const at of [NOW + QUOTE_INTERVAL_MS, NOW + SOURCE_CACHE_MS, NOW + SOURCE_CACHE_MS + 1, now, now + 29_999]) {
      expect(isStale(at)).toBe(false);
      expect(changedStates(told, states(at))).toEqual(unchanged);
    }
    cache = 'fresh';
    await runQuotes();
    const last = now;
    expect(syncedAt()).toEqual(new Date(last));
    expect(changedStates(told, states(last))).toEqual(unchanged);

    // The source stops answering: the proxy gives its stale copy, every run fails, and the price goes stale at its limit.
    cache = 'stale';
    for (now = last + QUOTE_INTERVAL_MS; now <= last + QUOTE_FRESH_MS; now += QUOTE_INTERVAL_MS) {
      await expect(runQuotes()).rejects.toThrow('answered a stale copy');
    }
    expect(syncedAt()).toEqual(new Date(last));
    expect(isStale(last + QUOTE_FRESH_MS)).toBe(false);
    expect(changedStates(told, states(last + QUOTE_FRESH_MS))).toEqual(unchanged);
    expect(isStale(last + QUOTE_FRESH_MS + 1)).toBe(true);
    expect(changedStates(told, states(last + QUOTE_FRESH_MS + 1))).toEqual({ price: ['BTC'], history: [] });
  });

  it('keeps a price known while hits of a cache others fill keep coming, and stale once they stop', async () => {
    let now = NOW;
    let cache: CacheStatus = 'hit';
    // The source has named this price for five minutes: a quiet asset, whose time does not move.
    const named = NOW - 300_000;
    const answer = { bitcoin: { ...every(88_000), last_updated_at: named / 1000 } };
    const { writer, runQuotes } = setup(() => answer, undefined, { clock: () => now, cache: () => cache });
    /** The sync time the writer stores for what the job handed it last (`PriceWriter.write`). */
    const syncedAt = () => {
      const { sourceTime, readAt, filledAfter } = writer.saveQuotes.mock.lastCall![0][0];
      expect(readAt).toBeNull();
      return new Date(Math.max(sourceTime.getTime(), filledAfter!.getTime()));
    };
    const isStale = (at: number) => priceFreshness(syncedAt(), QUOTE_FRESH_MS, at).stale;
    // Every run reads the answer out of a cache this service never filled, for five minutes.
    for (; now <= NOW + 300_000; now += QUOTE_INTERVAL_MS) {
      await runQuotes();
      // The price is stored for the time the source names, at every read.
      expect(writer.saveQuotes.mock.lastCall![0][0].sourceTime).toEqual(new Date(named));
      // It counts as synced when the cache can have been filled at the earliest, and stays current until the next
      // run and the time that run may take.
      expect(syncedAt()).toEqual(new Date(now - SOURCE_CACHE_MS));
      for (const at of [now, now + QUOTE_INTERVAL_MS, now + QUOTE_INTERVAL_MS + QUOTE_RUN_MARGIN_MS]) {
        expect(isStale(at)).toBe(false);
      }
    }
    const last = now - QUOTE_INTERVAL_MS;
    // The source stops answering: the proxy gives its stale copy, every run fails and stores nothing.
    cache = 'stale';
    const writes = writer.saveQuotes.mock.calls.length;
    for (; now <= last + QUOTE_FRESH_MS; now += QUOTE_INTERVAL_MS) {
      await expect(runQuotes()).rejects.toThrow('answered a stale copy');
    }
    expect(writer.saveQuotes.mock.calls).toHaveLength(writes);
    // The price grows old from the last time it was confirmed: the limit less the lifetime of the cache after that run.
    expect(isStale(last + QUOTE_FRESH_MS - SOURCE_CACHE_MS)).toBe(false);
    expect(isStale(last + QUOTE_FRESH_MS - SOURCE_CACHE_MS + 1)).toBe(true);
  });

  it('fills a series from a hit of the price proxy: its points are stored for their own times', async () => {
    const points = [NOW_S - 86_400 * 2, NOW_S - 86_400];
    const { writer, job } = setup(() => chart(points), undefined, { sources: [BTC, ETH], cache: () => 'hit' });
    await expect(job('price-history-all').run()).resolves.toEqual({ lagSeconds: 86_400 });
    await expect(job(ASSET_HISTORY_JOB).run()).resolves.toEqual({ leftOut: 0 });
    const added = [
      { time: points[0], price: 1 },
      { time: points[1], price: 2 },
    ];
    expect(writer.addPoints).toHaveBeenCalledWith('btc', 'usd', 'all', added, 86_400);
    expect(writer.addPoints).toHaveBeenCalledWith('ETH', 'usd', 'all', added, 86_400);
  });

  it('waits with the jobs of the other assets until the migration ran, and asks for Bitcoin alone until then', async () => {
    let isMigrated = false;
    const client = { getJson: jest.fn(async (_url: URL) => ({ bitcoin: every(88_000), ethereum: every(3000) })) };
    const ids = () => client.getJson.mock.calls.map(([url]) => url.searchParams.get('ids'));
    const writer = {
      sources: jest.fn(async () => [BTC, ETH]),
      saveQuotes: jest.fn(async () => new Date(NOW)),
      series: jest.fn(async () => []),
      addPoints: jest.fn(),
      prune: jest.fn(),
      dropOtherSource: jest.fn(),
    };
    const log = new MemoryLogger();
    const requests = new MemoryRequests(() => NOW);
    const tools = {
      budget: UNLIMITED,
      requests,
      log,
      retry: jest.fn(),
      now: () => NOW,
      migrated: async () => isMigrated,
    };
    const jobs = priceJobs(config, client, writer as unknown as PriceWriter, tools);
    const job = (name: string) => jobs.find((entry) => entry.name === name)!;
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 0 });
    expect(ids()).toEqual(['bitcoin']);
    await expect(job(ASSET_QUOTE_JOB).run()).resolves.toEqual({ partial: true });
    await expect(job(ASSET_HISTORY_JOB).run()).resolves.toEqual({ partial: true });
    expect(writer.sources).not.toHaveBeenCalled();
    expect(writer.dropOtherSource).not.toHaveBeenCalled();
    expect([job(ASSET_QUOTE_JOB).inHealth, job(ASSET_HISTORY_JOB).intervalMs]).toEqual([false, HISTORY_INTERVAL_MS]);
    // Logged once per job, not with every run.
    await job(ASSET_HISTORY_JOB).run();
    expect(log.entries.map((entry) => [entry.message, entry.fields])).toEqual([
      ['price job waits for the migration of the asset prices', { job: ASSET_QUOTE_JOB }],
      ['price job waits for the migration of the asset prices', { job: ASSET_HISTORY_JOB }],
    ]);
    isMigrated = true;
    await job(QUOTE_JOB).run();
    expect(ids()[1]).toBe('bitcoin,ethereum');
    await expect(job(ASSET_HISTORY_JOB).run()).resolves.toEqual({ leftOut: 0 });
  });

  it('stores the current price with the time of the source and reports its lag', async () => {
    const { client, writer, job } = setup(() => ({ bitcoin: { chf: 72_000, last_updated_at: NOW_S - 30 } }));
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 30 });
    // The configured URL does not ask for the time; the job does.
    expect(client.getJson).toHaveBeenCalledWith(new URL(ASKED_QUOTE_URL), config.access, QUOTE_MAX_BYTES);
    expect(writer.saveQuotes).toHaveBeenCalledWith([
      {
        asset: 'btc',
        quotes: [{ currency: 'chf', price: 72_000 }],
        sourceTime: new Date(NOW - 30_000),
        readAt: new Date(NOW),
      },
    ]);
  });

  it('hands each answer for the current prices on, also one without a price of Bitcoin', async () => {
    const client = { getJson: jest.fn(async () => ({})) };
    const writer = { sources: jest.fn(async () => [BTC]) } as unknown as PriceWriter;
    const answered = jest.fn();
    const tools = {
      budget: UNLIMITED,
      requests: new MemoryRequests(),
      log: new MemoryLogger(),
      retry: jest.fn(),
      answered,
    };
    await expect(priceJobs(config, client, writer, tools)[0].run()).rejects.toThrow('malformed price answer');
    expect(answered.mock.calls).toEqual([[{}]]);
  });

  it('never takes the time of the request for a price without one: it stores no such price and logs that once', async () => {
    const answer = { bitcoin: every(88_000), ethereum: { ...every(3000), last_updated_at: undefined } };
    const { writer, runQuotes, log } = setup(() => answer, undefined, { sources: [BTC, ETH] });
    await runQuotes();
    await expect(runQuotes()).resolves.toEqual({ lagSeconds: 0 });
    expect(writer.saveQuotes).toHaveBeenLastCalledWith([expect.objectContaining({ asset: 'btc' })]);
    expect(log.entries.map((entry) => entry.fields)).toEqual([
      { asset: 'ETH', error: 'malformed price answer: no valid source time' },
    ]);
  });

  it.each<[string, unknown]>([
    ['no date can have', 1e13],
    ['is no number', NaN],
    ['is negative', -1],
    ['is a string', String(NOW / 1000)],
    ['is a day ahead', NOW / 1000 + 86_400],
  ])('stores Bitcoin and skips an asset whose source time %s, and logs it', async (_case, time) => {
    const answer = {
      bitcoin: every(88_000),
      ethereum: { ...every(3000), last_updated_at: time },
      'the-graph': every(1),
    };
    const { writer, runQuotes, log } = setup(() => answer, undefined, { sources: [BTC, ETH, GRT] });
    await expect(runQuotes()).resolves.toEqual({ lagSeconds: 0 });
    expect(writer.saveQuotes.mock.calls.map(([prices]) => prices.map((price) => price.asset))).toEqual([
      ['btc'],
      ['GRT'],
    ]);
    expect(log.entries.map((entry) => entry.fields)).toEqual([
      { asset: 'ETH', error: 'malformed price answer: no valid source time' },
    ]);
  });

  it('writes Bitcoin on its own, and the other assets one by one once the database refuses one of them', async () => {
    const answer = { bitcoin: every(88_000), ethereum: every(3000), 'the-graph': every(1) };
    const { writer, runQuotes, log, storedEvent } = setup(() => answer, undefined, { sources: [BTC, ETH, GRT] });
    const stored: string[] = [];
    writer.saveQuotes.mockImplementation(async (prices) => {
      if (prices.some((price) => price.asset === 'ETH')) {
        throw new Error('check constraint');
      }
      stored.push(...prices.map((price) => price.asset));
      return new Date(NOW);
    });
    await expect(runQuotes()).resolves.toEqual({ lagSeconds: 0 });
    await runQuotes();
    expect(stored).toEqual(['btc', 'GRT', 'btc', 'GRT']);
    // With each write that was stored, not with the refused ones.
    expect(storedEvent.mock.calls).toEqual(Array(2).fill([new Date(NOW)]));
    // The same trouble once, not every 30 s.
    const troubles = [{ error: 'check constraint' }, { asset: 'ETH', error: 'check constraint' }];
    expect(log.entries.map((entry) => entry.fields)).toEqual(troubles);
    // After a batch that was stored, the next one that is refused is a new trouble.
    writer.saveQuotes.mockResolvedValueOnce(new Date(NOW)).mockResolvedValueOnce(new Date(NOW));
    await runQuotes();
    await runQuotes();
    expect(log.entries.map((entry) => entry.fields)).toEqual([...troubles, ...troubles]);
  });

  it('fails the run of the other assets when every write was refused, and only then', async () => {
    const answer = { bitcoin: every(88_000), ethereum: every(3000), 'the-graph': every(1) };
    const { writer, job } = setup(() => answer, undefined, { sources: [BTC, ETH, GRT] });
    let refused = ['ETH', 'GRT'];
    writer.saveQuotes.mockImplementation(async (prices) => {
      if (prices.some((price) => refused.includes(price.asset))) {
        throw new Error('read only');
      }
      return new Date(NOW);
    });
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 0 });
    await expect(job(ASSET_QUOTE_JOB).run()).rejects.toThrow('no price of 2 assets stored: read only');
    refused = ['ETH'];
    await job(QUOTE_JOB).run();
    await expect(job(ASSET_QUOTE_JOB).run()).resolves.toBeUndefined();
  });

  it('asks for Bitcoin alone when the list of the other assets cannot be read, and for all again after that', async () => {
    const answer = { bitcoin: every(88_000), ethereum: every(3000) };
    const { client, writer, job, log, retry } = setup(() => answer, undefined, { sources: [BTC, ETH] });
    writer.sources.mockRejectedValueOnce(new Error('connection refused'));
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 0 });
    expect(client.getJson.mock.calls[0][0].toString()).toBe(ASKED_QUOTE_URL);
    expect(writer.saveQuotes.mock.calls.map(([prices]) => prices.map(({ asset }) => asset))).toEqual([['btc']]);
    expect(retry).not.toHaveBeenCalled();
    expect(log.entries.map((entry) => [entry.message, entry.fields])).toEqual([
      ['prices of the other assets left out of a run', { error: 'connection refused' }],
    ]);
    await job(QUOTE_JOB).run();
    expect(client.getJson.mock.calls[1][0].searchParams.get('ids')).toBe('bitcoin,ethereum');
    expect(log.entries).toHaveLength(1);
  });

  it('asks for Bitcoin alone once the list of the other assets takes too long, and never reads it twice at once', async () => {
    const answer = { bitcoin: every(88_000), ethereum: every(3000) };
    const { client, writer, job, log } = setup(() => answer, undefined, { sources: [BTC, ETH] });
    let answerList!: (sources: PriceSource[]) => void;
    writer.sources.mockImplementationOnce(() => new Promise((resolve) => (answerList = resolve)));
    const ids = () => client.getJson.mock.calls.map(([url]) => url.searchParams.get('ids'));
    jest.useFakeTimers();
    try {
      for (let run = 1; run <= 2; run++) {
        const running = job(QUOTE_JOB).run();
        await jest.advanceTimersByTimeAsync(SOURCES_TIMEOUT_MS - 1);
        expect(ids()).toHaveLength(run - 1);
        await jest.advanceTimersByTimeAsync(1);
        await expect(running).resolves.toEqual({ lagSeconds: 0 });
      }
      expect(ids()).toEqual(['bitcoin', 'bitcoin']);
      expect(log.entries.map((entry) => entry.fields.error)).toEqual(
        Array(2).fill('no list of the assets within 1000 ms'),
      );
      // The second run waited for the read of the first one.
      expect(writer.sources).toHaveBeenCalledTimes(1);
      answerList([BTC, ETH]);
      await jest.advanceTimersByTimeAsync(0);
      await job(QUOTE_JOB).run();
      expect(ids()[2]).toBe('bitcoin,ethereum');
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('logs an answer that is left to the interval, and none whose start only comes a little later', async () => {
    const answer = { bitcoin: every(88_000), ethereum: every(3000) };
    const { writer, job, log, retry } = setup(() => answer, undefined, { sources: [BTC, ETH] });
    await job(QUOTE_JOB).run();
    await job(ASSET_QUOTE_JOB).run();
    // The start comes while the run already stores the answer.
    retry.mockImplementationOnce(() => undefined);
    await job(QUOTE_JOB).run();
    const start = (id: number) => async () => {
      job(ASSET_QUOTE_JOB).triggered!({ name: QUOTE_ANSWER_EVENT, at: id });
      return new Date(NOW);
    };
    writer.saveQuotes.mockImplementationOnce(start(2));
    await job(ASSET_QUOTE_JOB).run();
    await job(ASSET_QUOTE_JOB).run();
    expect(log.entries).toEqual([]);
    // It never comes, but that of the next answer while this one is stored.
    retry.mockImplementationOnce(() => undefined);
    await job(QUOTE_JOB).run();
    writer.saveQuotes.mockImplementationOnce(start(4));
    await job(ASSET_QUOTE_JOB).run();
    expect(writer.saveQuotes).toHaveBeenLastCalledWith([expect.objectContaining({ asset: 'ETH' })]);
    expect(log.entries).toEqual([
      { level: 'warn', message: 'price answer event missed', fields: { job: ASSET_QUOTE_JOB } },
    ]);
  });

  it('hands the prices of the other assets to a job of their own, which stores the newest answer once', async () => {
    let price = 1;
    const answer = () => ({ bitcoin: every(88_000), ethereum: every(price) });
    const { client, writer, job, retry } = setup(answer, undefined, { sources: [BTC, ETH] });
    // Nothing to do before the first answer.
    await job(ASSET_QUOTE_JOB).run();
    await job(QUOTE_JOB).run();
    price = 2;
    await job(QUOTE_JOB).run();
    expect(retry.mock.calls).toEqual([1, 2].map((at) => [ASSET_QUOTE_JOB, 0, { name: QUOTE_ANSWER_EVENT, at }]));
    expect(writer.saveQuotes.mock.calls.map(([prices]) => prices.map(({ asset }) => asset))).toEqual([
      ['btc'],
      ['btc'],
    ]);
    await job(ASSET_QUOTE_JOB).run();
    await job(ASSET_QUOTE_JOB).run();
    expect(writer.saveQuotes).toHaveBeenCalledTimes(3);
    const [eth] = writer.saveQuotes.mock.calls[2][0];
    expect([eth.asset, eth.quotes[0].price]).toEqual(['ETH', 2]);
    expect(client.getJson).toHaveBeenCalledTimes(2);
  });

  it('leaves a malformed point out of the history of another asset, and logs it', async () => {
    const days = Array.from({ length: 20 }, (_, index) => NOW_S - (20 - index) * 86_400);
    const { prices } = chart(days);
    const { writer, job, log } = setup(() => ({ prices: [[1_700_000_000, 1], ...prices] }), only('all'), {
      sources: [ETH],
    });
    await job(ASSET_HISTORY_JOB).run();
    const points = days.map((time, index) => ({ time, price: index + 1 }));
    expect(writer.addPoints).toHaveBeenCalledTimes(3);
    expect(writer.addPoints).toHaveBeenLastCalledWith('ETH', 'usd', 'all', points, 86_400);
    expect(log.entries[0]).toMatchObject({
      message: 'malformed points of a price history left out',
      fields: { asset: 'ETH', currency: 'chf', period: 'all', leftOut: 1 },
    });
  });

  it('stores nothing of a history with too many malformed points, and rests as after a failed request', async () => {
    let now = NOW;
    const answer = { prices: [[1_700_000_000, 1], ...chart([NOW_S - 86_400]).prices] };
    const clock = () => now;
    const stored = only('all', undefined, clock);
    const { client, writer, job, log } = setup(() => answer, stored, { sources: [ETH], clock });
    await job(ASSET_HISTORY_JOB).run();
    expect(writer.addPoints).not.toHaveBeenCalled();
    expect(log.entries.map((entry) => entry.fields.error)).toEqual(Array(3).fill('malformed price history'));
    now += FAILED_RETRY_MS - 1;
    await job(ASSET_HISTORY_JOB).run();
    expect(client.getJson).toHaveBeenCalledTimes(3);
    now += 1;
    await job(ASSET_HISTORY_JOB).run();
    expect(client.getJson).toHaveBeenCalledTimes(6);
  });

  it('stores nothing of a history of Bitcoin with a time in seconds, and never a point ahead of the clock', async () => {
    let answer = { prices: [[1_700_000_000, 1], ...chart([NOW_S - 86_400]).prices] };
    let now = NOW;
    const { writer, job } = setup(() => answer, undefined, { clock: () => now });
    await expect(job('price-history-all').run()).rejects.toThrow('malformed price history');
    expect(writer.addPoints).not.toHaveBeenCalled();
    // As before this range: the point ahead is ignored and the others are stored.
    answer = chart([NOW_S - 86_400, NOW_S + 10 * 86_400]);
    now += HISTORY_INTERVAL_MS;
    await job('price-history-all').run();
    expect(writer.addPoints).toHaveBeenLastCalledWith(
      'btc',
      'usd',
      'all',
      [{ time: NOW_S - 86_400, price: 1 }],
      86_400,
    );
  });

  it('fails when the database refuses the prices of Bitcoin', async () => {
    const { writer, job } = setup(() => ({ bitcoin: every(88_000) }));
    writer.saveQuotes.mockRejectedValue(new Error('check constraint'));
    await expect(job(QUOTE_JOB).run()).rejects.toThrow('check constraint');
  });

  it('drops the points of the other source before it looks for the holes of a series', async () => {
    const { writer, job } = setup(() => chart([NOW_S - 86_400]), undefined, { sources: [BTC, ETH] });
    await job(ASSET_HISTORY_JOB).run();
    expect(writer.dropOtherSource.mock.calls).toEqual(
      ['1d', '1w', '1m', '1y', 'all'].flatMap((period) =>
        ['chf', 'eur', 'usd'].map((currency) => ['ETH', currency, period]),
      ),
    );
    expect(writer.dropOtherSource.mock.invocationCallOrder[0]).toBeLessThan(writer.series.mock.invocationCallOrder[0]);
  });

  it.each([
    ['a malformed price', { bitcoin: { chf: -1 } }],
    ['a price without a time', { bitcoin: { chf: 1 } }],
    ['a null price', { bitcoin: { chf: 1, eur: null, usd: 3 } }],
    ['no price', {}],
  ])('stores nothing for %s of bitcoin and fails', async (_case, answer) => {
    const { writer, job } = setup(() => answer);
    await expect(job(QUOTE_JOB).run()).rejects.toThrow('malformed price answer');
    expect(writer.saveQuotes).not.toHaveBeenCalled();
  });

  it('asks for the prices of every asset in one request and stores each at its own time', async () => {
    const { client, writer, runQuotes, log } = setup(
      () => ({
        ethereum: { ...every(3000), last_updated_at: NOW_S - 90 },
        bitcoin: { ...every(88_000), last_updated_at: NOW_S - 10 },
      }),
      undefined,
      { sources: [BTC, ETH] },
    );
    // The lag is that of Bitcoin.
    await expect(runQuotes()).resolves.toEqual({ lagSeconds: 10 });
    expect(client.getJson).toHaveBeenCalledTimes(1);
    expect(client.getJson.mock.calls[0][0].searchParams.get('ids')).toBe('bitcoin,ethereum');
    const quotes = (price: number) => ['chf', 'eur', 'usd'].map((currency) => ({ currency, price }));
    // Bitcoin first and on its own.
    expect(writer.saveQuotes.mock.calls).toEqual([
      [[{ asset: 'btc', quotes: quotes(88_000), sourceTime: new Date(NOW - 10_000), readAt: new Date(NOW) }]],
      [[{ asset: 'ETH', quotes: quotes(3000), sourceTime: new Date(NOW - 90_000), readAt: new Date(NOW) }]],
    ]);
    expect(log.entries).toEqual([]);
  });

  it('stores the prices of an asset that has none in one currency, and logs that once', async () => {
    const answer = { bitcoin: every(88_000), ethereum: { ...every(3000), eur: null } };
    const { writer, runQuotes, log } = setup(() => answer, undefined, { sources: [BTC, ETH] });
    await runQuotes();
    await runQuotes();
    expect(writer.saveQuotes).toHaveBeenLastCalledWith([
      expect.objectContaining({
        asset: 'ETH',
        quotes: [
          { currency: 'chf', price: 3000 },
          { currency: 'usd', price: 3000 },
        ],
      }),
    ]);
    expect(log.entries.map((entry) => entry.fields)).toEqual([
      { asset: 'ETH', error: 'the price source has no price in eur' },
    ]);
  });

  it('keeps the other prices when an asset has none or a malformed one, and logs each trouble once', async () => {
    let answer: Record<string, unknown> = { bitcoin: every(88_000), 'the-graph': { usd: -1 } };
    const { writer, runQuotes, log } = setup(() => answer, undefined, { sources: [BTC, ETH, GRT] });
    await runQuotes();
    await runQuotes();
    expect(writer.saveQuotes).toHaveBeenLastCalledWith([expect.objectContaining({ asset: 'btc' })]);
    expect(log.entries.map((entry) => entry.fields)).toEqual([
      { asset: 'ETH', error: 'the price source has no price' },
      { asset: 'GRT', error: 'malformed price answer' },
    ]);
    // Once it has a price again, the next trouble is a new one.
    answer = { bitcoin: every(88_000), ethereum: every(1) };
    await runQuotes();
    answer = { bitcoin: every(88_000) };
    await runQuotes();
    expect(log.entries.map((entry) => entry.fields.asset)).toEqual(['ETH', 'GRT', 'GRT', 'ETH']);
    // Bitcoin without a price fails the job, and the others are stored all the same.
    answer = { ethereum: every(2) };
    await expect(runQuotes()).rejects.toThrow('malformed price answer');
    expect(writer.saveQuotes).toHaveBeenLastCalledWith([expect.objectContaining({ asset: 'ETH' })]);
  });

  it('asks for Bitcoin alone while the configured URLs name no coin', async () => {
    const using = { ...config, historyTemplate: 'https://prices.example/{currency}/{days}' };
    const answer = (url: URL) => (url.pathname.endsWith('price') ? { bitcoin: every(1) } : chart([NOW_S - 600]));
    const { client, job, retry } = setup(answer, undefined, { sources: [BTC, ETH], using });
    await job(QUOTE_JOB).run();
    expect(client.getJson.mock.calls[0][0].searchParams.get('ids')).toBe('bitcoin');
    expect(retry).not.toHaveBeenCalled();
    await job('price-history-all').run();
    await expect(job(ASSET_HISTORY_JOB).run()).resolves.toEqual({ leftOut: 0 });
    expect(client.getJson).toHaveBeenCalledTimes(1 + 3);
  });

  it('asks the source nothing while a series has no hole, and drops what is older than the period', async () => {
    const { client, writer, job } = setup(
      () => ({}),
      () => covered('1d', 289),
    );
    await expect(job('price-history-1d').run()).resolves.toEqual({ lagSeconds: 0 });
    expect(client.getJson).not.toHaveBeenCalled();
    expect(writer.addPoints).not.toHaveBeenCalled();
    expect(writer.prune.mock.invocationCallOrder[0]).toBeLessThan(writer.series.mock.invocationCallOrder[0]);
    expect(writer.prune.mock.calls).toEqual([
      ['btc', 'chf', '1d', NOW_S - 86_400, 900],
      ['btc', 'eur', '1d', NOW_S - 86_400, 900],
      ['btc', 'usd', '1d', NOW_S - 86_400, 900],
    ]);
  });

  it('reports the lag of the stalest currency', async () => {
    // eur ends 20 minutes back (an end the source cannot fill): its lag shows, not that of the fresh currencies.
    const { job } = setup(
      () => chart([NOW_S - 86_400 - 1200]),
      (currency) =>
        covered('1d', 289).map((point) => ({ ...point, time: point.time - (currency === 'eur' ? 1200 : 0) })),
    );
    await expect(job('price-history-1d').run()).resolves.toEqual({ lagSeconds: 1200 });
  });

  it('fills an empty series of every currency from the source and reports the lag of its newest point', async () => {
    const { client, writer, job } = setup(() => chart([NOW_S - 86_400 * 2, NOW_S - 86_400]));
    await expect(job('price-history-all').run()).resolves.toEqual({ lagSeconds: 86_400 });
    expect(client.getJson.mock.calls.map(([url]) => (url as URL).toString())).toEqual([
      'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency=chf&days=max',
      'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency=eur&days=max',
      'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency=usd&days=max',
    ]);
    expect(client.getJson.mock.calls[0][1]).toBe(config.access);
    expect(client.getJson.mock.calls[0][2]).toBe(HISTORY_MAX_BYTES);
    expect(writer.prune).not.toHaveBeenCalled();
    expect(writer.addPoints).toHaveBeenCalledWith(
      'btc',
      'usd',
      'all',
      [
        { time: NOW_S - 86_400 * 2, price: 1 },
        { time: NOW_S - 86_400, price: 2 },
      ],
      86_400,
    );
  });

  it.each([
    ['1d', '1'],
    ['1w', '7'],
    ['1m', '30'],
    ['1y', '365'],
  ])('asks period %s as days=%s', async (period, days) => {
    const { client, job } = setup(() => chart([NOW_S - 86_400 * 400]));
    await job(`price-history-${period}`).run();
    expect((client.getJson.mock.calls[0][0] as URL).searchParams.get('days')).toBe(days);
  });

  it('asks again for a hole the source could not fill only once the hole changes', async () => {
    let stored = covered('1w', 100);
    let now = NOW;
    const { client, job } = setup(
      () => chart([NOW_S - 3600]),
      () => stored,
      { clock: () => now },
    );
    // The series starts 100 hours back; the week before stays open, the source has nothing older.
    await job('price-history-1w').run();
    now += HISTORY_INTERVAL_MS;
    await job('price-history-1w').run();
    expect(client.getJson).toHaveBeenCalledTimes(3);
    stored = covered('1w', 101);
    await job('price-history-1w').run();
    expect(client.getJson).toHaveBeenCalledTimes(6);
  });

  it('asks for a stale end on every run, and prunes and reads the series again after a fill', async () => {
    const stale = covered('1d', 289).map((point) => ({ ...point, time: point.time - 1200 }));
    let now = NOW;
    const { client, writer, job } = setup(
      () => chart([NOW_S - 600]),
      () => stale,
      { clock: () => now },
    );
    await job('price-history-1d').run();
    now += HISTORY_INTERVAL_MS;
    await job('price-history-1d').run();
    expect(client.getJson).toHaveBeenCalledTimes(6);
    expect(writer.addPoints).toHaveBeenLastCalledWith('btc', 'usd', '1d', [{ time: NOW_S - 600, price: 1 }], 300);
    expect(writer.prune).toHaveBeenCalledTimes(12);
    expect(writer.series).toHaveBeenCalledTimes(12);
  });

  it('reports no lag while no series holds a point, and asks again for it on the next run', async () => {
    let now = NOW;
    const { client, writer, job } = setup(() => chart([NOW_S]), undefined, { clock: () => now });
    await expect(job('price-history-all').run()).resolves.toEqual({});
    expect(writer.addPoints).toHaveBeenCalledWith('btc', 'chf', 'all', [], 86_400);
    now += HISTORY_INTERVAL_MS;
    await job('price-history-all').run();
    expect(client.getJson).toHaveBeenCalledTimes(6);
    expect(['empty', 'after 1', 'before 1', '1-2'].map(isAskedEveryRun)).toEqual([true, true, false, false]);
  });

  it('keeps the other currencies when one fails and then reports the failure', async () => {
    const { writer, job } = setup((url) => {
      if (url.searchParams.get('vs_currency') === 'eur') {
        throw new Error('prices.example answered 429');
      }
      return chart([NOW_S - 600]);
    });
    writer.addPoints.mockImplementationOnce(async () => {
      throw 'deadlock';
    });
    await expect(job('price-history-1d').run()).rejects.toThrow(
      'price history 1d not synced (chf: deadlock; eur: prices.example answered 429)',
    );
    expect(writer.addPoints).toHaveBeenCalledTimes(2);
    expect(writer.addPoints).toHaveBeenLastCalledWith('btc', 'usd', '1d', [{ time: NOW_S - 600, price: 1 }], 300);
  });

  it('fills the series of every other asset from its own coin, and none of Bitcoin', async () => {
    const { writer, job, paths } = setup(() => chart([NOW_S - 86_400]), only('1y'), { sources: [BTC, GRT, ETH] });
    await job(ASSET_HISTORY_JOB).run();
    expect(paths()).toEqual(
      ['the-graph', 'ethereum'].flatMap((coin) =>
        ['chf', 'eur', 'usd'].map((currency) => `${coin}?vs_currency=${currency}&days=365`),
      ),
    );
    expect(writer.series).not.toHaveBeenCalledWith('btc', expect.anything(), expect.anything());
    expect(writer.addPoints).toHaveBeenLastCalledWith('ETH', 'usd', '1y', [{ time: NOW_S - 86_400, price: 1 }], 86_400);
  });

  it('asks once a day for a series the source has no points for, which is no failure', async () => {
    let now = NOW;
    const clock = () => now;
    const stored = only('1d', undefined, clock);
    const { client, job, log } = setup(() => ({ prices: [] }), stored, { sources: [GRT], clock });
    await expect(job(ASSET_HISTORY_JOB).run()).resolves.toEqual({ leftOut: 0 });
    now += UNFILLED_RETRY_MS - 1;
    await job(ASSET_HISTORY_JOB).run();
    expect(client.getJson).toHaveBeenCalledTimes(3);
    now += 1;
    await job(ASSET_HISTORY_JOB).run();
    expect(client.getJson).toHaveBeenCalledTimes(6);
    expect(log.entries).toEqual([]);
  });

  it('logs a failing asset, keeps the job and the other assets, and asks for it again after an hour', async () => {
    let now = NOW;
    const clock = () => now;
    // A gap in the middle: such a hole is asked for again after a failure as well.
    const gap = (currency: string) =>
      covered('1w', 200).filter((_, index) => currency !== 'usd' || index < 9 || index > 19);
    const { client, job, log } = setup(
      () => {
        throw new Error('prices.example answered 500');
      },
      only('1w', gap, clock),
      { sources: [BTC, ETH], clock },
    );
    await expect(job(ASSET_HISTORY_JOB).run()).resolves.toEqual({ leftOut: 0 });
    expect(log.entries.map((entry) => entry.fields)).toEqual([
      { asset: 'ETH', currency: 'usd', period: '1w', error: 'prices.example answered 500' },
    ]);
    await job(ASSET_HISTORY_JOB).run();
    expect(client.getJson).toHaveBeenCalledTimes(1);
    now += FAILED_RETRY_MS;
    await job(ASSET_HISTORY_JOB).run();
    expect(client.getJson).toHaveBeenCalledTimes(2);
  });

  it('doubles the rest of a failing series up to six hours, and starts again after an answer', async () => {
    let now = NOW;
    let fails = true;
    const { client, job } = setup(
      () => {
        if (fails) {
          throw new Error('prices.example answered 503');
        }
        return { prices: [] };
      },
      only('1d', undefined, () => now),
      { sources: [ETH], clock: () => now },
    );
    /** Runs the job every ten minutes until it asks again; answers the hours since the last request. */
    const restHours = async () => {
      const [start, calls] = [now, client.getJson.mock.calls.length];
      while (client.getJson.mock.calls.length === calls) {
        now += HISTORY_INTERVAL_MS;
        await job(ASSET_HISTORY_JOB).run();
      }
      return (now - start) / 3_600_000;
    };
    await job(ASSET_HISTORY_JOB).run();
    const rests: number[] = [];
    for (let index = 0; index < 5; index++) {
      rests.push(await restHours());
    }
    expect(rests).toEqual([1, 2, 4, 6, 6]);
    expect(FAILED_RETRY_MAX_MS).toBe(6 * FAILED_RETRY_MS);
    fails = false;
    expect(await restHours()).toBe(6);
    fails = true;
    // The answer had no points, which counts as no failure: a day, and then an hour again.
    expect(await restHours()).toBe(24);
    expect(await restHours()).toBe(1);
  });

  it('asks no more for a coin the source does not have, in no period, and logs it once', async () => {
    let now = NOW;
    const { client, job, log } = setup(
      () => {
        throw new CoinNotFoundError('prices.example answered 404: coin not found');
      },
      undefined,
      { sources: [GRT], clock: () => now },
    );
    await job(ASSET_HISTORY_JOB).run();
    now += 30 * 86_400_000;
    await job(ASSET_HISTORY_JOB).run();
    expect(client.getJson).toHaveBeenCalledTimes(1);
    expect(log.entries.map((entry) => [entry.message, entry.fields])).toEqual([
      [
        'the price source has no history of an asset',
        { asset: 'GRT', error: 'prices.example answered 404: coin not found' },
      ],
    ]);
  });

  it('fails for a Bitcoin the source does not have, and asks for it again', async () => {
    let now = NOW;
    const { client, job } = setup(
      () => {
        throw new CoinNotFoundError('prices.example answered 404: coin not found');
      },
      undefined,
      { clock: () => now },
    );
    await expect(job('price-history-1d').run()).rejects.toThrow('coin not found');
    now += HISTORY_INTERVAL_MS;
    await expect(job('price-history-1d').run()).rejects.toThrow('coin not found');
    expect(client.getJson).toHaveBeenCalledTimes(6);
  });

  it.each<[BudgetAnswer, number]>([
    ['minute', 1],
    ['day', 0],
  ])('sends no request the budget of the %s refuses, and comes back for the minute only', async (by, retries) => {
    const take = jest.fn(async (): Promise<BudgetAnswer> => (take.mock.calls.length > 1 ? by : 'granted'));
    const { client, job, log, retry, writer } = setup(() => chart([NOW_S - 600]), only('1d'), {
      sources: [BTC, ETH, GRT],
      budget: { take },
    });
    // Five series of two assets are left out: the result says it, and one log entry.
    await expect(job(ASSET_HISTORY_JOB).run()).resolves.toEqual({ leftOut: 5 });
    expect(log.entries.map((entry) => entry.fields)).toEqual([{ budget: by, assets: 2, series: 5 }]);
    // One series of ETH has the grant; after the refusal none is asked for, all are pruned.
    expect(take).toHaveBeenCalledTimes(2);
    expect(client.getJson).toHaveBeenCalledTimes(1);
    expect(writer.prune).toHaveBeenCalledWith('GRT', 'usd', '1d', NOW_S - 86_400, 900);
    expect(retry.mock.calls).toEqual(Array(retries).fill([ASSET_HISTORY_JOB, BUDGET_RETRY_MS]));
    // The history of Bitcoin asks for no grant.
    await job('price-history-1d').run();
    expect(take).toHaveBeenCalledTimes(2);
    expect(client.getJson).toHaveBeenCalledTimes(4);
  });

  /** The history requests for 36 assets without a stored point, per UTC day; the budget of the database, in memory. */
  async function requestsPerDay(days: number, everyMs: number, answer: () => unknown) {
    const DAY = 86_400_000;
    const start = Math.floor(NOW / DAY) * DAY;
    let now = start;
    const used = Array<number>(days).fill(0);
    const day = () => Math.floor((now - start) / DAY);
    const filled = new Set<string>();
    const counted: number[] = Array(days).fill(0);
    const takeRequest = async (perDay: number): Promise<BudgetAnswer> => {
      if (used[day()] >= perDay) {
        return 'day';
      }
      used[day()] += 1;
      return 'granted';
    };
    const { job } = setup(
      (url) => {
        counted[day()] += 1;
        const body = answer();
        filled.add(
          `${url.pathname.split('/')[4]}/${url.searchParams.get('vs_currency')}/${url.searchParams.get('days')}`,
        );
        return body;
      },
      (currency, period, asset) =>
        filled.has(`${asset}/${currency}/${HISTORY_DAYS[period as PricePeriod]}`)
          ? covered(period as PricePeriod, FULL[period as PricePeriod], now / 1000)
          : [],
      {
        sources: Array.from({ length: 36 }, (_, index) => ({
          asset: `coin-${index}`,
          marketId: `coin-${index}`,
          simulatedUsd: 1,
        })),
        budget: historyBudget({ takeRequest }),
        clock: () => now,
      },
    );
    for (; now < start + days * DAY; now += everyMs) {
      await job(ASSET_HISTORY_JOB).run();
    }
    return counted;
  }

  it('never sends more than the limit of a day while a first fill fails, on no day', async () => {
    const failing = () => {
      throw new Error('prices.example answered 503');
    };
    await expect(requestsPerDay(3, HISTORY_INTERVAL_MS, failing)).resolves.toEqual([360, 360, 360]);
  });

  it('ends the first fill on the second day, and asks for nothing after it', async () => {
    const answers = () => chart([NOW_S - 30 * 86_400]);
    await expect(requestsPerDay(3, 6 * 3_600_000, answers)).resolves.toEqual([360, 180, 0]);
  });

  it('ends the history of the other assets when the service stops', async () => {
    const { client, job } = setup(() => chart([NOW_S - 600]), undefined, {
      sources: [ETH, GRT],
      stopping: () => client.getJson.mock.calls.length === 2,
    });
    await expect(job(ASSET_HISTORY_JOB).run()).resolves.toBeUndefined();
    expect(client.getJson).toHaveBeenCalledTimes(2);
  });

  /**
   * The price jobs in the runner of the sync service for 30 minutes, on a clock of their own: when Bitcoin is asked for,
   * what `sync_job_state` gets of its jobs, and what `/health` says after every minute.
   */
  async function halfHour(
    sources: PriceSource[],
    broken: () => Promise<never> = () => Promise.reject(new Error('another asset')),
  ) {
    let now = NOW;
    let tasks: { at: number; callback: () => void }[] = [];
    const timers = {
      setTimeout: (callback: () => void, ms: number) => {
        const task = { at: now + ms, callback };
        tasks.push(task);
        return task;
      },
      clearTimeout: (handle: unknown) => {
        tasks = tasks.filter((task) => task !== handle);
      },
    };
    const requests: string[] = [];
    const { jobs, writer, retry } = setup(
      (url) => {
        if (url.pathname.endsWith('price')) {
          requests.push(`${now - NOW} quotes`);
          return { bitcoin: every(88_000), ethereum: every(3000), 'the-graph': every(1) };
        }
        if (!url.pathname.includes('bitcoin')) {
          return broken();
        }
        requests.push(`${now - NOW} ${url.search}`);
        return chart([NOW_S - 600]);
      },
      undefined,
      { sources, clock: () => now },
    );
    writer.saveQuotes.mockImplementation(async ([{ asset }]) => (asset === 'btc' ? undefined : broken()));
    const db = new RecordingDb(() => []);
    const log = new MemoryLogger();
    const clock = () => now;
    const runner = new JobRunner(jobs, new JobStateStore(db), new SyncMetrics(), log, 60_000, clock, timers);
    retry.mockImplementation((job: string, afterMs: number, event?: JobEvent) =>
      timers.setTimeout(() => runner.trigger(job, event), afterMs),
    );
    runner.start();
    const health = [];
    for (let minute = 0; minute <= 30; minute++) {
      const until = NOW + minute * 60_000;
      for (;;) {
        const [due] = tasks.filter((task) => task.at <= until).sort((a, b) => a.at - b.at);
        if (!due) {
          break;
        }
        tasks = tasks.filter((task) => task !== due);
        now = due.at;
        due.callback();
        await settle();
      }
      now = until;
      health.push(runner.health());
    }
    const states = health[0].map(({ job }) => db.calls.filter((call) => call.params[0] === job).map((c) => c.params));
    return { requests, states, health };
  }

  it.each<[string, () => Promise<never>]>([
    ['never answer', () => new Promise<never>(() => undefined)],
    ['fail', () => Promise.reject(new Error('down'))],
  ])('keeps Bitcoin exactly on schedule for 30 minutes while the other assets %s', async (_case, broken) => {
    const alone = await halfHour([BTC]);
    // The same requests at the same times, the same results and the same health.
    await expect(halfHour([BTC, ETH, GRT], broken)).resolves.toEqual(alone);
    // The price every 30 s, each of the 15 series every 10 minutes.
    expect(alone.requests.filter((request) => request.endsWith('quotes'))).toHaveLength(61);
    expect(alone.requests).toHaveLength(61 + 4 * 15);
    expect(alone.health.flat().every((job) => job.healthy)).toBe(true);
  });

  /** Runs one job in the runner of the sync service, by hand, and shows what `/health` says of it. */
  function inRunner(job: SyncJob, clock: () => number) {
    const timers = new ManualTimers();
    const db = new RecordingDb(() => []);
    const log = new MemoryLogger();
    const runner = new JobRunner([job], new JobStateStore(db), new SyncMetrics(), log, 60_000, clock, timers);
    runner.start();
    return async () => {
      runner.trigger(job.name);
      await timers.fire();
      const [{ lastSuccessAt, lastError, healthy }] = runner.health();
      return { lastSuccessAt: lastSuccessAt && Date.parse(lastSuccessAt), lastError, healthy };
    };
  }

  it('keeps the quote job failed while only the other assets have a price', async () => {
    let now = NOW;
    let answer: Record<string, unknown> = { bitcoin: every(88_000), ethereum: every(3000) };
    const { writer, job } = setup(() => answer, undefined, { sources: [BTC, ETH], clock: () => now });
    const run = inRunner(job(QUOTE_JOB), () => now);
    expect(await run()).toEqual({ lastSuccessAt: NOW, lastError: null, healthy: true });
    answer = { bitcoin: { ...every(88_000), eur: null }, ethereum: every(3000) };
    for (let index = 0; index < 3; index++) {
      now += QUOTE_INTERVAL_MS;
      expect(await run()).toMatchObject({ lastSuccessAt: NOW, lastError: 'malformed price answer' });
      await job(ASSET_QUOTE_JOB).run();
      expect(writer.saveQuotes).toHaveBeenLastCalledWith([expect.objectContaining({ asset: 'ETH' })]);
    }
    answer = { bitcoin: every(88_000) };
    expect(await run()).toEqual({ lastSuccessAt: now, lastError: null, healthy: true });
  });

  it('asks no more for a hole the source could not fill after a request for another hole failed', async () => {
    let now = NOW;
    let down = false;
    let stored = [{ time: NOW_S - 600, price: 1 }];
    const { client, job } = setup(
      () => {
        if (down) {
          throw new Error('prices.example answered 502');
        }
        return chart([NOW_S - 600]);
      },
      () => stored,
      { clock: () => now },
    );
    // The source has nothing before the first point.
    await job('price-history-1d').run();
    down = true;
    now += HISTORY_INTERVAL_MS;
    await expect(job('price-history-1d').run()).rejects.toThrow('answered 502');
    expect(client.getJson).toHaveBeenCalledTimes(6);
    // The stale end is closed, and the start is the only hole left.
    stored = Array.from({ length: 7 }, (_, index) => ({ time: NOW_S - 600 + index * 300, price: 1 }));
    now += HISTORY_INTERVAL_MS;
    await expect(job('price-history-1d').run()).resolves.toEqual({ lagSeconds: 0 });
    expect(client.getJson).toHaveBeenCalledTimes(6);
  });

  it('reads the current time by default', async () => {
    const bitcoin = { ...every(1), last_updated_at: Math.floor(Date.now() / 1000) };
    const client = { getJson: jest.fn(async () => ({ bitcoin })) };
    const writer = {
      sources: jest.fn(async () => [BTC]),
      saveQuotes: jest.fn(async () => undefined),
      series: jest.fn(),
      addPoints: jest.fn(),
      prune: jest.fn(),
      dropOtherSource: jest.fn(),
    };
    const tools = { budget: UNLIMITED, requests: new MemoryRequests(), log: new MemoryLogger(), retry: jest.fn() };
    const [quotes] = priceJobs(config, client, writer, tools);
    await expect(quotes.run()).resolves.toEqual({ lagSeconds: expect.any(Number) });
  });
});

describe('the budget of the history requests', () => {
  it('is 10 a minute and 360 a day, whatever they are for', async () => {
    const takeRequest = jest.fn(async (): Promise<BudgetAnswer> => 'day');
    await expect(historyBudget({ takeRequest }).take()).resolves.toBe('day');
    expect(takeRequest.mock.calls).toEqual([[360, 10]]);
  });

  it('holds the holes of a stop of two days with a margin, and the first fill within two days', () => {
    const series = 36 * PRICE_CURRENCIES.length;
    // The periods in which such a stop leaves a hole.
    const holed = PRICE_PERIODS.filter((period) => 2 * 86_400 > GAP_STEPS * PERIOD_STEP_SECONDS[period]);
    expect(holed).toEqual(['1d', '1w', '1m']);
    expect(HISTORY_REQUESTS_PER_DAY).toBeGreaterThan(series * holed.length);
    expect(2 * HISTORY_REQUESTS_PER_DAY).toBeGreaterThan(series * PRICE_PERIODS.length);
  });

  it('gives the bounds of docs/asset-prices.md, for a source that answers and for one that fails', () => {
    const DAY = 86_400_000;
    const bitcoin = (PRICE_CURRENCIES.length * PRICE_PERIODS.length * DAY) / HISTORY_INTERVAL_MS;
    const history = bitcoin + HISTORY_REQUESTS_PER_DAY;
    expect([bitcoin, history]).toEqual([2160, 2520]);
    // The cache of the pricing proxy holds an answer for a minute, and no failure.
    const [answers, fails] = [DAY / 60_000 + history, DAY / QUOTE_INTERVAL_MS + history];
    expect([answers, fails]).toEqual([3960, 5400]);
    expect([30 * answers, 30 * fails, 30 * HISTORY_REQUESTS_PER_DAY]).toEqual([118_800, 162_000, 10_800]);
    // With the reloads of all accounts, whose share is never more than this.
    const all = [answers, fails].map((requests) => requests + RELOAD_REQUESTS_PER_DAY);
    expect(all).toEqual([4200, 5640]);
    expect([...all, RELOAD_REQUESTS_PER_DAY].map((requests) => 30 * requests)).toEqual([126_000, 169_200, 7200]);
  });

  it('has no limit for the simulator', async () => {
    await expect(UNLIMITED.take()).resolves.toBe('granted');
    await expect(Promise.all([UNLIMITED_RELOADS.quotes(), UNLIMITED_RELOADS.history()])).resolves.toEqual([true, true]);
  });
});

describe('pricesModule', () => {
  const BTC_ROW = { asset: 'btc', market_id: 'bitcoin', simulated_usd: 88_000 };
  function context(env: Record<string, string | undefined>, environment = 'loc', listed = [BTC_ROW]) {
    const log = new MemoryLogger();
    type Rows = { rows: Record<string, unknown>[] };
    // Whether the migrations of the asset prices have run: what the catalog answers.
    const schema = { migrated: true };
    const answer = (sql: string): Record<string, unknown>[] => {
      if (sql.includes('pg_attribute')) {
        return schema.migrated ? [{}] : [];
      }
      if (sql.includes('SELECT now()')) {
        return [{ now: new Date() }];
      }
      if (sql.includes('"price_source_request"')) {
        // The record of the requests notes each one and answers the time of the database.
        return [{ asked_at: new Date().toISOString(), read_at: new Date() }];
      }
      return sql.includes('"price_source"') ? listed : [];
    };
    const query = jest.fn(async (sql: string, _params?: readonly unknown[]): Promise<Rows> => ({ rows: answer(sql) }));
    // A transaction runs on a connection of the pool, which answers as the pool does.
    const connect = jest.fn(async () => ({ query, release: jest.fn() }));
    const db = new SyncDatabase({ query, connect, end: jest.fn() } as never);
    const trigger = jest.fn();
    return {
      log,
      query,
      schema,
      trigger,
      value: { env, config: { environment }, db, log, trigger } as unknown as SyncContext,
    };
  }

  it('runs the history job of the other assets again a minute after the budget of the minute stopped it', async () => {
    jest.useFakeTimers();
    try {
      jest.spyOn(PriceWriter.prototype, 'takeRequest').mockResolvedValue('minute');
      const { value, trigger } = context(ENV, 'prd', [{ asset: 'ETH', market_id: 'ethereum', simulated_usd: 3000 }]);
      const { jobs } = await pricesModule(value);
      await jobs.find((job) => job.name === ASSET_HISTORY_JOB)!.run();
      jest.advanceTimersByTime(BUDGET_RETRY_MS - 1);
      expect(trigger).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(trigger.mock.calls).toEqual([[ASSET_HISTORY_JOB]]);
    } finally {
      jest.useRealTimers();
      jest.restoreAllMocks();
    }
  });

  it.each([
    ['a listed HTTPS host', ENV],
    ['the price proxy', PROXY_ENV],
  ])('runs the price jobs when the source is configured on %s', async (_case, env) => {
    const { value } = context(env, 'prd');
    const module = await pricesModule(value);
    expect(module.jobs.map((job) => job.name)).toEqual([
      'price-quotes',
      'price-history-1d',
      'price-history-1w',
      'price-history-1m',
      'price-history-1y',
      'price-history-all',
      'price-quotes-assets',
      'price-history-assets',
      'price-contracts',
      'price-reload',
    ]);
  });

  it('sends no further request for the other assets once the service stops', async () => {
    const getJson = jest.spyOn(HttpJsonClient.prototype, 'getAnswer');
    const { value } = context(ENV, 'prd', [{ asset: 'ETH', market_id: 'ethereum', simulated_usd: 3000 }]);
    const { jobs, stopping } = await pricesModule(value);
    stopping!();
    await jobs.find((job) => job.name === ASSET_HISTORY_JOB)!.run();
    expect(getJson).not.toHaveBeenCalled();
    getJson.mockRestore();
  });

  it.each([
    ['a configured source', ENV, 'prd', ['price-contracts', 'price-reload']],
    ['the simulator', {}, 'dev', ['price-simulated-marks', 'price-reload']],
  ])(
    'before the migration writes Bitcoin as before it with %s, and every job of the new schema waits',
    async (_case, env, environment, others) => {
      const bitcoin = { chf: 1, eur: 2, usd: 3, last_updated_at: Math.floor(Date.now() / 1000) };
      jest.spyOn(HttpJsonClient.prototype, 'getAnswer').mockResolvedValue({ body: { bitcoin }, cache: 'fresh' });
      try {
        const { value, query, schema, log } = context(env, environment);
        schema.migrated = false;
        const { jobs } = await pricesModule(value);
        const job = (name: string) => jobs.find((entry) => entry.name === name)!;
        const waits = ['price-quotes-assets', 'price-history-assets', ...others];
        for (const name of waits) {
          await expect(job(name).run()).resolves.toEqual({ partial: true });
        }
        // Nothing but the catalog was read, and nothing written.
        expect(query.mock.calls.every(([sql]) => sql.includes('pg_attribute'))).toBe(true);
        expect(log.entries.filter((entry) => entry.message.includes('waits for the migration'))).toHaveLength(4);
        await job(QUOTE_JOB).run();
        const written = query.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('INSERT INTO'));
        expect(written.length).toBeGreaterThan(0);
        // No statement names what the migration adds: its tables, and the mark of a point.
        const sent = query.mock.calls.map(([sql]) => sql).filter((sql) => !sql.includes('pg_attribute'));
        const added = /h\."simulated"|price_source|price_contract_quote|price_request_day|asset_reload/;
        expect(sent.filter((sql) => added.test(sql))).toEqual([]);
        // Once the schema is there, the jobs run without a restart.
        schema.migrated = true;
        await expect(job('price-history-assets').run()).resolves.toEqual({ leftOut: 0 });
        await job(QUOTE_JOB).run();
        expect(query.mock.calls.some(([sql]) => sql.includes('h."simulated"'))).toBe(true);
      } finally {
        jest.restoreAllMocks();
      }
    },
  );

  it.each(['loc', 'prd'])('only ends the reloads, and warns, without a source on %s', async (environment) => {
    const { value, log } = context({}, environment);
    const { jobs } = await pricesModule(value);
    expect(jobs.map((job) => job.name)).toEqual(['price-reload']);
    expect(log.messages('warn')).toEqual([
      'price sync not configured: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset',
    ]);
  });

  describe.each(['dev', 'stg'])('on %s', (environment) => {
    afterEach(() => jest.restoreAllMocks());

    it('runs the price jobs on the simulator without a source, and says so', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
      const { value, log } = context({}, environment);
      const saveQuotes = jest.spyOn(PriceWriter.prototype, 'saveQuotes').mockResolvedValue(undefined);
      const { jobs } = await pricesModule(value);
      expect(jobs.map((job) => job.name)).toEqual([
        'price-quotes',
        'price-history-1d',
        'price-history-1w',
        'price-history-1m',
        'price-history-1y',
        'price-history-all',
        'price-quotes-assets',
        'price-history-assets',
        'price-simulated-marks',
        'price-reload',
      ]);
      expect(log.messages('warn')).toEqual([
        'prices are simulated: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset',
      ]);
      await jobs[0].run();
      expect(saveQuotes).toHaveBeenCalledWith([
        {
          asset: 'btc',
          quotes: ['chf', 'eur', 'usd'].map((currency) => ({ currency, price: expect.any(Number) })),
          sourceTime: expect.any(Date),
          readAt: expect.any(Date),
        },
      ]);
      expect(saveQuotes.mock.contexts[0]).toHaveProperty('simulated', true);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('marks the points of Bitcoin the previous build stored without a mark, and no real one', async () => {
      const { value, query } = context({}, environment);
      const point = (currency: 'chf' | 'usd', time: number, price: number) => ({
        currency,
        resolution: '1d',
        time: String(time),
        price,
      });
      const NOW_S = NOW / 1000;
      const real = point('usd', NOW_S, 1);
      const rows = [real, point('chf', NOW_S - 300, simulatedPrice('chf', NOW_S - 300))];
      query.mockImplementation(async (sql) => ({
        rows: sql.includes('pg_attribute') ? [{}] : sql.includes('NOT "simulated"') ? rows : [],
      }));
      const { jobs } = await pricesModule(value);
      const marks = jobs.find((job) => job.name === SIMULATED_MARKS_JOB)!;
      await marks.run();
      const updates = () => query.mock.calls.filter(([sql]) => sql.includes('UPDATE "price_point"'));
      expect(updates().map(([, params]) => params)).toEqual([[['btc'], ['chf'], ['1d'], [NOW_S - 300]]]);
      // Nothing left to mark, nothing written.
      rows.pop();
      await marks.run();
      expect(updates()).toHaveLength(1);
    });

    it('stores the prices of a configured source as real ones', async () => {
      const bitcoin = { chf: 1, eur: 2, usd: 3, last_updated_at: Math.floor(Date.now() / 1000) };
      jest.spyOn(HttpJsonClient.prototype, 'getAnswer').mockResolvedValue({ body: { bitcoin }, cache: 'fresh' });
      const saveQuotes = jest.spyOn(PriceWriter.prototype, 'saveQuotes').mockResolvedValue(undefined);
      const { jobs } = await pricesModule(context(ENV, environment).value);
      await jobs[0].run();
      expect(saveQuotes).toHaveBeenCalledTimes(1);
      expect(saveQuotes.mock.contexts[0]).toHaveProperty('simulated', false);
    });

    it('asks a configured source instead of the simulator', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
      const { value, log } = context(ENV, environment);
      const { jobs } = await pricesModule(value);
      await expect(jobs[0].run()).rejects.toThrow('no network');
      expect(fetchSpy).toHaveBeenCalledWith(ASKED_QUOTE_URL, expect.anything());
      expect(log.messages('warn')).toEqual([]);
    });

    it('refuses one price URL without the other', () => {
      const { value } = context({ ...ENV, WALLET_PRICE_URL: undefined }, environment);
      expect(() => pricesModule(value)).toThrow('must be set together');
    });
  });

  it('still refuses one price URL without the other on prd', () => {
    const quoteOnly = { ...ENV, WALLET_PRICE_HISTORY_URL: undefined };
    expect(() => pricesModule(context(quoteOnly, 'prd').value)).toThrow(
      'WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL must be set together',
    );
  });
});
