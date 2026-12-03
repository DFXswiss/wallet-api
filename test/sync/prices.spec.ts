import { SyncDatabase } from '../../src/sync/database';
import { HttpJsonClient, SYNC_USER_AGENT, discard } from '../../src/sync/prices/http-json';
import { checkPriceUrl, historyUrl, parsePriceHosts, readPriceSyncConfig } from '../../src/sync/prices/price-config';
import { parseMarketChart, parseSimplePrice } from '../../src/sync/prices/price-parsers';
import { PriceWriter } from '../../src/sync/prices/price-writer';
import {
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
const NOW = 1_800_000_000_000;

describe('price sync configuration', () => {
  it('reads the source of wallet-api from the same variables', () => {
    expect(readPriceSyncConfig(ENV)).toEqual({
      quoteUrl: new URL(QUOTE_URL),
      historyTemplate: HISTORY_TEMPLATE,
      hosts: new Set(['prices.example']),
    });
    expect(readPriceSyncConfig({ ...ENV, WALLET_PRICE_HOSTS: ' Prices.Example , other.example ' })?.hosts).toEqual(
      new Set(['prices.example', 'other.example']),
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
  ])('refuses %s without echoing the value', (_case, env, message) => {
    expect(() => readPriceSyncConfig(env)).toThrow(message);
    expect(() => readPriceSyncConfig(env)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('secret') }),
    );
  });

  it('has helpers for hosts, URLs, and the template', () => {
    expect(parsePriceHosts('a.example')).toEqual(new Set(['a.example']));
    expect(checkPriceUrl('https://A.example/x', 'X', new Set(['a.example'])).hostname).toBe('a.example');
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
  const hosts = new Set(['prices.example']);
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

  it.each([
    ['an http URL', 'http://prices.example/x'],
    ['a host that is not listed', 'https://other.example/x'],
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
  it('upserts the quotes with one source time and the sync time of the database', async () => {
    const db = new RecordingDb();
    const writer = new PriceWriter(Object.assign(db, { transaction: jest.fn() }));
    const sourceTime = new Date(NOW);
    await writer.saveQuotes(
      [
        { currency: 'chf', price: 1 },
        { currency: 'usd', price: 2 },
      ],
      sourceTime,
    );
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toContain('INSERT INTO "price_quote"');
    expect(db.calls[0].sql).toContain('ON CONFLICT ("asset", "currency") DO UPDATE');
    expect(db.calls[0].params).toEqual(['btc', ['chf', 'usd'], [1, 2], sourceTime]);
  });

  it('replaces a series in one transaction', async () => {
    const tx = new RecordingDb();
    const transaction = jest.fn(async (work: (q: RecordingDb) => Promise<unknown>) => work(tx));
    const writer = new PriceWriter(Object.assign(new RecordingDb(), { transaction }) as never);
    await writer.replaceSeries('eur', '1w', [
      { time: 10, price: 1 },
      { time: 20, price: 2 },
    ]);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(tx.calls.map((call) => call.sql.split('"')[0].trim() + ' ' + call.sql.split('"')[1])).toEqual([
      'DELETE FROM price_point',
      'INSERT INTO price_point',
    ]);
    expect(tx.calls[0].params).toEqual(['btc', 'eur', '1w']);
    expect(tx.calls[1].params).toEqual(['btc', 'eur', '1w', [10, 20], [1, 2]]);
  });
});

describe('price jobs', () => {
  const config = readPriceSyncConfig(ENV)!;
  const chart = (lastSeconds: number) => ({
    prices: [
      [(lastSeconds - 60) * 1000, 1],
      [lastSeconds * 1000, 2],
    ],
  });

  function setup(answer: (url: URL) => unknown) {
    const client = {
      getJson: jest.fn(async (url: URL, _hosts: ReadonlySet<string>, _maxBytes: number) => answer(url)),
    };
    const writer = { saveQuotes: jest.fn(async () => undefined), replaceSeries: jest.fn(async () => undefined) };
    const jobs = priceJobs(config, client, writer, () => NOW);
    const job = (name: string) => jobs.find((entry) => entry.name === name)!;
    return { client, writer, jobs, job };
  }

  it('has a quote job and one history job per period, each read twice within its limit', () => {
    const { jobs } = setup(() => ({}));
    expect(jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      [QUOTE_JOB, QUOTE_INTERVAL_MS],
      ['price-history-1d', HISTORY_INTERVAL_MS['1d']],
      ['price-history-1w', HISTORY_INTERVAL_MS['1w']],
      ['price-history-1m', HISTORY_INTERVAL_MS['1m']],
      ['price-history-1y', HISTORY_INTERVAL_MS['1y']],
      ['price-history-all', HISTORY_INTERVAL_MS.all],
    ]);
    expect(QUOTE_INTERVAL_MS * 2).toBeLessThanOrEqual(60_000);
    expect(HISTORY_INTERVAL_MS['1d'] * 2).toBeLessThanOrEqual(5 * 60_000);
    expect(HISTORY_INTERVAL_MS['1w'] * 2).toBeLessThanOrEqual(15 * 60_000);
    expect(HISTORY_INTERVAL_MS.all * 2).toBeLessThanOrEqual(60 * 60_000);
  });

  it('stores the current price with the time of the source and reports its lag', async () => {
    const { client, writer, job } = setup(() => ({ bitcoin: { chf: 72_000, last_updated_at: NOW / 1000 - 30 } }));
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 30 });
    expect(client.getJson).toHaveBeenCalledWith(config.quoteUrl, config.hosts, QUOTE_MAX_BYTES);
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

  it('replaces the series of every currency and reports the lag of the newest point', async () => {
    const { client, writer, job } = setup(() => chart(NOW / 1000 - 120));
    await expect(job('price-history-all').run()).resolves.toEqual({ lagSeconds: 120 });
    expect(client.getJson.mock.calls.map(([url]) => (url as URL).toString())).toEqual([
      'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency=chf&days=max',
      'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency=eur&days=max',
      'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency=usd&days=max',
    ]);
    expect(client.getJson.mock.calls[0][1]).toBe(config.hosts);
    expect(client.getJson.mock.calls[0][2]).toBe(HISTORY_MAX_BYTES);
    expect(writer.replaceSeries).toHaveBeenCalledWith('usd', 'all', [
      { time: NOW / 1000 - 180, price: 1 },
      { time: NOW / 1000 - 120, price: 2 },
    ]);
  });

  it.each([
    ['1d', '1'],
    ['1w', '7'],
    ['1m', '30'],
    ['1y', '365'],
  ])('asks period %s as days=%s', async (period, days) => {
    const { client, job } = setup(() => chart(NOW / 1000));
    await job(`price-history-${period}`).run();
    expect((client.getJson.mock.calls[0][0] as URL).searchParams.get('days')).toBe(days);
  });

  it('keeps the other currencies when one fails and then reports the failure', async () => {
    const { writer, job } = setup((url) => {
      if (url.searchParams.get('vs_currency') === 'eur') {
        throw new Error('prices.example answered 429');
      }
      return chart(NOW / 1000);
    });
    writer.replaceSeries.mockImplementationOnce(async () => {
      throw 'deadlock';
    });
    await expect(job('price-history-1d').run()).rejects.toThrow(
      'price history 1d not synced (chf: deadlock; eur: prices.example answered 429)',
    );
    expect(writer.replaceSeries).toHaveBeenCalledTimes(2);
    expect(writer.replaceSeries).toHaveBeenLastCalledWith('usd', '1d', expect.any(Array));
  });

  it('reads the current time by default', async () => {
    const client = { getJson: jest.fn(async () => ({ bitcoin: { chf: 1 } })) };
    const writer = { saveQuotes: jest.fn(async () => undefined), replaceSeries: jest.fn() };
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

  it('runs the price jobs when the source is configured', async () => {
    const { value } = context(ENV, 'prd');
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

  it.each(['loc', 'dev', 'stg', 'prd'])('has no jobs and warns without a source on %s', async (environment) => {
    const { value, log } = context({}, environment);
    await expect(pricesModule(value)).toEqual({ jobs: [] });
    expect(log.messages('warn')).toEqual([
      'price sync not configured: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset',
    ]);
  });

  it('still refuses one price URL without the other on prd', () => {
    const quoteOnly = { ...ENV, WALLET_PRICE_HISTORY_URL: undefined };
    expect(() => pricesModule(context(quoteOnly, 'prd').value)).toThrow(
      'WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL must be set together',
    );
  });
});
