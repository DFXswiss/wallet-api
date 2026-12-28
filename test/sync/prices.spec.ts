import { SyncDatabase } from '../../src/sync/database';
import { HttpJsonClient, SYNC_USER_AGENT, discard } from '../../src/sync/prices/http-json';
import {
  PriceAccess,
  checkPriceUrl,
  historyUrl,
  isAllowedPriceUrl,
  isPrivateIpv4,
  parsePriceHosts,
  parsePriceProxyOrigin,
  readPriceSyncConfig,
} from '../../src/sync/prices/price-config';
import { SeriesPoint, parseMarketChart, parseSimplePrice } from '../../src/sync/prices/price-parsers';
import {
  PERIOD_STEP_SECONDS,
  headWrite,
  isAskedEveryRun,
  keepFrom,
  mergeSeries,
  missingPoints,
  seriesHoles,
  stepOf,
} from '../../src/sync/prices/price-series';
import { PriceWriter } from '../../src/sync/prices/price-writer';
import {
  HISTORY_DAYS,
  HISTORY_INTERVAL_MS,
  HISTORY_MAX_BYTES,
  QUOTE_INTERVAL_MS,
  QUOTE_JOB,
  QUOTE_MAX_BYTES,
  priceJobs,
  pricesModule,
} from '../../src/sync/prices/prices.module';
import { SyncContext } from '../../src/sync/sync-app';
import { MemoryLogger, RecordingDb } from './support/fakes';

const QUOTE_URL = 'https://prices.example/api/v3/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd';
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
});

describe('price parsers', () => {
  it('reads the wallet currencies of a simple price answer and its time', () => {
    expect(
      parseSimplePrice({ bitcoin: { chf: 72_000, eur: 77_000, usd: 90_000, gbp: 1, last_updated_at: 1_764_288_000 } }),
    ).toEqual({
      quotes: [
        { currency: 'chf', price: 72_000 },
        { currency: 'eur', price: 77_000 },
        { currency: 'usd', price: 90_000 },
      ],
      sourceTime: new Date(1_764_288_000_000),
    });
    expect(parseSimplePrice({ bitcoin: { usd: 1.5 } })).toEqual({
      quotes: [{ currency: 'usd', price: 1.5 }],
      sourceTime: null,
    });
  });

  it.each<[string, unknown]>([
    ['no object', null],
    ['an array', []],
    ['no bitcoin', { ethereum: { chf: 1 } }],
    ['bitcoin as an array', { bitcoin: [] }],
    ['bitcoin as a number', { bitcoin: 1 }],
    ['no wallet currency', { bitcoin: { gbp: 1 } }],
    ['a string price', { bitcoin: { chf: '1' } }],
    ['a zero price', { bitcoin: { chf: 0 } }],
    ['an infinite price', { bitcoin: { chf: Infinity } }],
    ['a string time', { bitcoin: { chf: 1, last_updated_at: '1' } }],
    ['a negative time', { bitcoin: { chf: 1, last_updated_at: -1 } }],
    ['a time that is not finite', { bitcoin: { chf: 1, last_updated_at: NaN } }],
  ])('refuses a simple price answer with %s', (_case, body) => {
    expect(() => parseSimplePrice(body)).toThrow('malformed price answer');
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
    ).toEqual([
      { time: 1_700_000_000, price: 2 },
      { time: 1_700_000_600, price: 3 },
    ]);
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
  ])('refuses a market chart with %s', (_case, body) => {
    expect(() => parseMarketChart(body)).toThrow('malformed price history');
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
    return { writer: new PriceWriter(db as never, simulated), db, tx, transaction };
  }
  const verbs = (calls: readonly { sql: string }[]) =>
    calls.map((call) => call.sql.trim().split(/\s+/).slice(0, 2).join(' '));

  it('stores the quotes and extends every series with them in one transaction', async () => {
    const { writer, tx, transaction } = writerWith((sql) =>
      sql.includes('DISTINCT ON')
        ? [
            { currency: 'chf', resolution: '1d', time: String(T + 60) },
            { currency: 'chf', resolution: '1w', time: T + 200 },
            { currency: 'chf', resolution: '1m', time: T - 3600 },
            { currency: 'chf', resolution: '1y', time: T + 120 },
            { currency: 'usd', resolution: '1d', time: T - 300 },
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
      'SELECT DISTINCT',
      'DELETE FROM',
      'INSERT INTO',
    ]);
    expect(tx.calls[1].sql).toContain('ON CONFLICT ("asset", "currency") DO UPDATE');
    expect(tx.calls[1].params).toEqual(['btc', ['chf', 'usd'], [1, 2], sourceTime, false]);
    // Every current price is kept for good at its source time; a source time already stored stays.
    expect(tx.calls[2].sql).toContain('INSERT INTO "price_tick"');
    expect(tx.calls[2].sql).toContain('ON CONFLICT ("asset", "currency", "time") DO NOTHING');
    expect(tx.calls[2].params).toEqual(['btc', ['chf', 'usd'], [1, 2], sourceTime]);
    expect(tx.calls[3].params).toEqual(['btc', ['chf', 'usd']]);
    // chf 1d: the newest point is in the same step and gives way; 1w has a newer point and stays; a series without a
    // point (chf all, usd but 1d) is left to the history job.
    expect(tx.calls[4].params).toEqual(['btc', ['chf'], ['1d'], [T + 60]]);
    // A point at a source time it already holds keeps its price, like price_quote and price_tick.
    expect(tx.calls[5].sql).toContain('DO UPDATE SET "synced_at" = EXCLUDED."synced_at"');
    expect(tx.calls[5].sql).not.toContain('"price" = EXCLUDED."price"');
    expect(tx.calls[5].params).toEqual([
      'btc',
      ['chf', 'chf', 'chf', 'usd'],
      ['1d', '1m', '1y', '1d'],
      Array(4).fill(T + 120),
      [1, 1, 1, 2],
    ]);
  });

  it('marks the current prices of the simulator as simulated', async () => {
    const { writer, tx } = writerWith(undefined, undefined, true);
    const sourceTime = new Date(T * 1000);
    await writer.saveQuotes([{ currency: 'chf', price: 1 }], sourceTime);
    expect(tx.calls[1].sql).toContain('INSERT INTO "price_quote"');
    expect(tx.calls[1].params).toEqual(['btc', ['chf'], [1], sourceTime, true]);
  });

  it("takes a source time ahead of the database's clock as its now, for the price, the tick and the series", async () => {
    const { writer, tx } = writerWith(
      (sql) => (sql.includes('DISTINCT ON') ? [{ currency: 'chf', resolution: '1d', time: T - 300 }] : []),
      new Date(T * 1000 + 500),
    );
    await writer.saveQuotes([{ currency: 'chf', price: 1 }], new Date((T + 3600) * 1000));
    expect(tx.calls[1].params[3]).toEqual(new Date(T * 1000 + 500));
    expect(tx.calls[2].params[3]).toEqual(new Date(T * 1000 + 500));
    expect(tx.calls[4].params[3]).toEqual([T]);
  });

  it('takes the clock as a string, as a driver may give it', async () => {
    const { writer, tx } = writerWith(() => [], new Date(T * 1000).toISOString());
    await writer.saveQuotes([{ currency: 'chf', price: 1 }], new Date((T + 60) * 1000));
    expect(tx.calls[1].params[3]).toEqual(new Date(T * 1000));
  });

  it('writes no series point when every series has a newer one', async () => {
    const { writer, tx } = writerWith((sql) =>
      sql.includes('DISTINCT ON')
        ? ['1d', '1w', '1m', '1y', 'all'].map((resolution) => ({ currency: 'eur', resolution, time: T + 1 }))
        : [],
    );
    await writer.saveQuotes([{ currency: 'eur', price: 3 }], new Date(T * 1000));
    expect(verbs(tx.calls)).toEqual(['SELECT now()', 'INSERT INTO', 'INSERT INTO', 'SELECT DISTINCT']);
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
    const { writer, db } = writerWith();
    await writer.addPoints('usd', '1y', [], 86_400);
    expect(db.calls).toHaveLength(0);
    await writer.addPoints(
      'usd',
      '1y',
      [
        { time: 10, price: 1 },
        { time: 20, price: 2 },
      ],
      86_400,
    );
    expect(db.calls[0].sql).toContain('ON CONFLICT ("asset", "currency", "resolution", "time") DO NOTHING');
    expect(db.calls[0].sql).toContain('WHERE NOT EXISTS (');
    expect(db.calls[0].params).toEqual(['btc', 'usd', '1y', [10, 20], [1, 2], 86_400]);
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
  const covered = (period: '1d' | '1w', count: number) =>
    Array.from({ length: count }, (_, index) => ({
      time: NOW_S - (count - 1 - index) * (period === '1d' ? 300 : 3600),
      price: 1,
    }));

  function setup(
    answer: (url: URL) => unknown,
    stored: (currency: string, period: string) => SeriesPoint[] = () => [],
  ) {
    const client = {
      getJson: jest.fn(async (url: URL, _access: PriceAccess, _maxBytes: number) => answer(url)),
    };
    const writer = {
      saveQuotes: jest.fn(async () => undefined),
      series: jest.fn(async (currency: string, period: string) => stored(currency, period)),
      addPoints: jest.fn(async () => undefined),
      prune: jest.fn(async () => undefined),
    };
    const jobs = priceJobs(config, client, writer, () => NOW);
    const job = (name: string) => jobs.find((entry) => entry.name === name)!;
    return { client, writer, jobs, job };
  }

  it('has a quote job and one history job per period; the quote keeps every series fresh', () => {
    const { jobs } = setup(() => ({}));
    expect(jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      [QUOTE_JOB, QUOTE_INTERVAL_MS],
      ['price-history-1d', HISTORY_INTERVAL_MS],
      ['price-history-1w', HISTORY_INTERVAL_MS],
      ['price-history-1m', HISTORY_INTERVAL_MS],
      ['price-history-1y', HISTORY_INTERVAL_MS],
      ['price-history-all', HISTORY_INTERVAL_MS],
    ]);
    // Read twice within the shortest freshness limit of a price (60 s) and of a series (5 min).
    expect(QUOTE_INTERVAL_MS * 2).toBeLessThanOrEqual(60_000);
    expect(HISTORY_DAYS).toEqual({ '1d': '1', '1w': '7', '1m': '30', '1y': '365', all: 'max' });
  });

  it('hands a source time ahead of the clock to the writer, which bounds it, with no lag', async () => {
    const { writer, job } = setup(() => ({ bitcoin: { chf: 72_000, last_updated_at: NOW_S + 3600 } }));
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 0 });
    expect(writer.saveQuotes).toHaveBeenCalledWith(
      [{ currency: 'chf', price: 72_000 }],
      new Date((NOW_S + 3600) * 1000),
    );
  });

  it('stores the current price with the time of the source and reports its lag', async () => {
    const { client, writer, job } = setup(() => ({ bitcoin: { chf: 72_000, last_updated_at: NOW_S - 30 } }));
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 30 });
    expect(client.getJson).toHaveBeenCalledWith(config.quoteUrl, config.access, QUOTE_MAX_BYTES);
    expect(writer.saveQuotes).toHaveBeenCalledWith([{ currency: 'chf', price: 72_000 }], new Date(NOW - 30_000));
  });

  it('takes the sync time when the source sends none', async () => {
    const { writer, job } = setup(() => ({ bitcoin: { usd: 1 } }));
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 0 });
    expect(writer.saveQuotes).toHaveBeenCalledWith([{ currency: 'usd', price: 1 }], new Date(NOW));
  });

  it('stores nothing for a malformed price answer', async () => {
    const { writer, job } = setup(() => ({ bitcoin: { chf: -1 } }));
    await expect(job(QUOTE_JOB).run()).rejects.toThrow('malformed price answer');
    expect(writer.saveQuotes).not.toHaveBeenCalled();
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
      ['chf', '1d', NOW_S - 86_400, 900],
      ['eur', '1d', NOW_S - 86_400, 900],
      ['usd', '1d', NOW_S - 86_400, 900],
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
    const { client, job } = setup(
      () => chart([NOW_S - 3600]),
      () => stored,
    );
    // The series starts 100 hours back; the week before stays open, the source has nothing older.
    await job('price-history-1w').run();
    await job('price-history-1w').run();
    expect(client.getJson).toHaveBeenCalledTimes(3);
    stored = covered('1w', 101);
    await job('price-history-1w').run();
    expect(client.getJson).toHaveBeenCalledTimes(6);
  });

  it('asks for a stale end on every run, and prunes and reads the series again after a fill', async () => {
    const stale = covered('1d', 289).map((point) => ({ ...point, time: point.time - 1200 }));
    const { client, writer, job } = setup(
      () => chart([NOW_S - 600]),
      () => stale,
    );
    await job('price-history-1d').run();
    await job('price-history-1d').run();
    expect(client.getJson).toHaveBeenCalledTimes(6);
    expect(writer.addPoints).toHaveBeenLastCalledWith('usd', '1d', [{ time: NOW_S - 600, price: 1 }], 300);
    expect(writer.prune).toHaveBeenCalledTimes(12);
    expect(writer.series).toHaveBeenCalledTimes(12);
  });

  it('reports no lag while no series holds a point, and asks again for it on the next run', async () => {
    const { client, writer, job } = setup(() => chart([NOW_S]));
    await expect(job('price-history-all').run()).resolves.toEqual({});
    expect(writer.addPoints).toHaveBeenCalledWith('chf', 'all', [], 86_400);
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
    expect(writer.addPoints).toHaveBeenLastCalledWith('usd', '1d', [{ time: NOW_S - 600, price: 1 }], 300);
  });

  it('reads the current time by default', async () => {
    const client = { getJson: jest.fn(async () => ({ bitcoin: { chf: 1 } })) };
    const writer = {
      saveQuotes: jest.fn(async () => undefined),
      series: jest.fn(),
      addPoints: jest.fn(),
      prune: jest.fn(),
    };
    const [quotes] = priceJobs(config, client, writer);
    await expect(quotes.run()).resolves.toEqual({ lagSeconds: expect.any(Number) });
  });
});

describe('pricesModule', () => {
  function context(env: Record<string, string | undefined>, environment = 'loc') {
    const log = new MemoryLogger();
    const db = new SyncDatabase({ query: jest.fn(), connect: jest.fn(), end: jest.fn() });
    return {
      log,
      value: { env, config: { environment }, db, log } as unknown as SyncContext,
    };
  }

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
    ]);
  });

  it.each(['loc', 'prd'])('has no jobs and warns without a source on %s', async (environment) => {
    const { value, log } = context({}, environment);
    await expect(pricesModule(value)).toEqual({ jobs: [] });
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
      ]);
      expect(log.messages('warn')).toEqual([
        'prices are simulated: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset',
      ]);
      await jobs[0].run();
      expect(saveQuotes).toHaveBeenCalledWith(
        ['chf', 'eur', 'usd'].map((currency) => ({ currency, price: expect.any(Number) })),
        expect.any(Date),
      );
      expect(saveQuotes.mock.contexts[0]).toHaveProperty('simulated', true);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('stores the prices of a configured source as real ones', async () => {
      jest.spyOn(HttpJsonClient.prototype, 'getJson').mockResolvedValue({ bitcoin: { chf: 1, eur: 2, usd: 3 } });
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
      expect(fetchSpy).toHaveBeenCalledWith(QUOTE_URL, expect.anything());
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
