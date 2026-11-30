import { SafeFetchService } from '../src/outbound/safe-fetch.service';
import {
  MAX_HISTORY_POINTS,
  PRICE_HISTORY_MAX_BYTES,
  downsample,
  fillHistoryTemplate,
  parseMarketChart,
  priceAt,
} from '../src/prices/price-history';
import { PriceHistoryService } from '../src/prices/price-history.service';
import { walletCode, walletCodeAsync } from './bitcoin-fixtures';
import { historyConfig, historyService, marketChart } from './price-history.fixtures';

const NOW_MS = 1_800_000_000_000;

describe('price history helpers', () => {
  it('fills both placeholders, in the query and in the path', () => {
    expect(fillHistoryTemplate('https://p.example/c?vs={currency}&days={days}', 'eur', '365')).toBe(
      'https://p.example/c?vs=eur&days=365',
    );
    expect(fillHistoryTemplate('https://p.example/{currency}/{days}/{currency}', 'chf', 'max')).toBe(
      'https://p.example/chf/max/chf',
    );
  });

  it.each<[string, string | undefined]>([
    ['an unset template', undefined],
    ['an empty template', '  '],
    ['a template without {currency}', 'https://p.example/c?days={days}'],
    ['a template without {days}', 'https://p.example/c?vs={currency}'],
  ])('answers 503 PriceSourceNotConfigured for %s', (_case, template) => {
    expect(walletCode(() => fillHistoryTemplate(template, 'usd', '1'))).toEqual({
      status: 503,
      code: 'PriceSourceNotConfigured',
    });
  });

  it('parses a market chart into seconds, oldest first, one point per second', () => {
    const body = {
      prices: [
        [1_700_000_600_000, 3],
        [1_700_000_000_000, 1],
        [1_700_000_000_999, 2],
      ],
    };
    expect(parseMarketChart(body)).toEqual([
      { time: 1_700_000_000, price: 2 },
      { time: 1_700_000_600, price: 3 },
    ]);
  });

  it.each<[string, unknown]>([
    ['no object', []],
    ['no prices', {}],
    ['an empty series', { prices: [] }],
    ['an entry that is no pair', { prices: [[1_700_000_000_000]] }],
    ['a string price', { prices: [[1_700_000_000_000, '1']] }],
    ['a zero price', { prices: [[1_700_000_000_000, 0]] }],
    ['a negative price', { prices: [[1_700_000_000_000, -1]] }],
    ['a non-finite time', { prices: [[null, 1]] }],
    ['one bad entry among good ones', { prices: [[1_700_000_000_000, 1], 'x'] }],
  ])('answers 502 OutboundRequestFailed for %s', (_case, body) => {
    expect(walletCode(() => parseMarketChart(body))).toEqual({ status: 502, code: 'OutboundRequestFailed' });
  });

  it('downsamples evenly to at most 120 points and keeps the first and the last', () => {
    const items = Array.from({ length: 1000 }, (_, index) => index);
    const result = downsample(items);
    expect(result).toHaveLength(MAX_HISTORY_POINTS);
    expect(result[0]).toBe(0);
    expect(result[result.length - 1]).toBe(999);
    expect([...result].sort((a, b) => a - b)).toEqual(result);
    expect(new Set(result).size).toBe(MAX_HISTORY_POINTS);
  });

  it('keeps a short series as it is', () => {
    expect(downsample([1, 2, 3])).toEqual([1, 2, 3]);
    expect(downsample([])).toEqual([]);
    expect(downsample(Array.from({ length: 121 }, (_, index) => index))).toHaveLength(120);
  });

  it('takes the price at or before a time, and the first price before the series', () => {
    const points = [
      { time: 100, price: 1 },
      { time: 200, price: 2 },
      { time: 300, price: 3 },
    ];
    expect(priceAt(points, 50)).toBe(1);
    expect(priceAt(points, 100)).toBe(1);
    expect(priceAt(points, 199)).toBe(1);
    expect(priceAt(points, 200)).toBe(2);
    expect(priceAt(points, 1000)).toBe(3);
  });
});

describe('PriceHistoryService', () => {
  let now: number;

  beforeEach(() => {
    now = NOW_MS;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('asks the configured source with the allow-list, the content type, and a larger size limit', async () => {
    const fetchJson = jest.fn(async () => marketChart(3));
    const service = historyService(fetchJson);
    await expect(service.history('eur', '1y')).resolves.toEqual({
      points: [
        { time: 1_700_000_000, price: 100 },
        { time: 1_700_000_300, price: 101 },
        { time: 1_700_000_600, price: 102 },
      ],
      maxAgeSeconds: 3600,
    });
    expect(fetchJson).toHaveBeenCalledTimes(1);
    const [url, options] = fetchJson.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(url).toBe('https://prices.example.com/market_chart?vs_currency=eur&days=365');
    expect(options.allowedContentTypes).toEqual(['application/json']);
    expect((options.allowedHosts as ReadonlySet<string>).has('prices.example.com')).toBe(true);
    expect(options.maxBytes).toBe(PRICE_HISTORY_MAX_BYTES);
  });

  it.each([
    ['1d', '1'],
    ['1w', '7'],
    ['1m', '30'],
    ['1y', '365'],
    ['all', 'max'],
  ])('asks period %s as days=%s', async (period, days) => {
    const fetchJson = jest.fn(async () => marketChart(2));
    await historyService(fetchJson).history('usd', period);
    const [url] = fetchJson.mock.calls[0] as unknown as [string];
    expect(url).toBe(`https://prices.example.com/market_chart?vs_currency=usd&days=${days}`);
  });

  it('downsamples a long series to 120 points', async () => {
    const fetchJson = jest.fn(async () => marketChart(288));
    const { points } = await historyService(fetchJson).history('chf', '1d');
    expect(points).toHaveLength(120);
    expect(points[0]).toEqual({ time: 1_700_000_000, price: 100 });
    expect(points[119]).toEqual({ time: 1_700_000_000 + 287 * 300, price: 387 });
  });

  it.each<[string, unknown, unknown, string]>([
    ['an upper-case currency', 'CHF', '1d', 'CurrencyInvalid'],
    ['an unknown currency', 'gbp', '1d', 'CurrencyInvalid'],
    ['a missing currency', undefined, '1d', 'CurrencyInvalid'],
    ['a repeated currency', ['chf', 'eur'], '1d', 'CurrencyInvalid'],
    ['an unknown period', 'chf', '2d', 'PeriodInvalid'],
    ['a missing period', 'chf', undefined, 'PeriodInvalid'],
  ])('answers 400 for %s before any request', async (_case, currency, period, code) => {
    const fetchJson = jest.fn();
    await expect(walletCodeAsync(() => historyService(fetchJson).history(currency, period))).resolves.toEqual({
      status: 400,
      code,
    });
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, string | undefined>]>([
    ['WALLET_PRICE_HISTORY_URL unset', { WALLET_PRICE_HISTORY_URL: undefined }],
    ['a host outside WALLET_PRICE_HOSTS', { WALLET_PRICE_HOSTS: 'other.example.com' }],
    ['no WALLET_PRICE_HOSTS', { WALLET_PRICE_HOSTS: undefined }],
    ['an http URL', { WALLET_PRICE_HISTORY_URL: 'http://prices.example.com/c?vs={currency}&d={days}' }],
    ['credentials in the URL', { WALLET_PRICE_HISTORY_URL: 'https://u:p@prices.example.com/{currency}/{days}' }],
    ['a template without placeholders', { WALLET_PRICE_HISTORY_URL: 'https://prices.example.com/c' }],
  ])('answers 503 PriceSourceNotConfigured for %s without a request', async (_case, values) => {
    const fetchJson = jest.fn();
    const service = historyService(fetchJson, values);
    await expect(walletCodeAsync(() => service.history('chf', '1d'))).resolves.toEqual({
      status: 503,
      code: 'PriceSourceNotConfigured',
    });
    expect(() => service.assertConfigured('chf', '1d')).toThrow();
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it('caches each (currency, period) separately for its TTL', async () => {
    const fetchJson = jest.fn(async () => marketChart(2));
    const service = historyService(fetchJson);
    await service.history('chf', '1d');
    await service.history('chf', '1d');
    expect(fetchJson).toHaveBeenCalledTimes(1);

    await service.history('eur', '1d');
    await service.history('chf', '1w');
    expect(fetchJson).toHaveBeenCalledTimes(3);

    now += 100_000;
    await expect(service.history('chf', '1d')).resolves.toMatchObject({ maxAgeSeconds: 200 });
    expect(fetchJson).toHaveBeenCalledTimes(3);

    now = NOW_MS + 5 * 60 * 1000;
    await expect(service.history('chf', '1d')).resolves.toMatchObject({ maxAgeSeconds: 300 });
    expect(fetchJson).toHaveBeenCalledTimes(4);
  });

  it('keeps a period of one month or longer for an hour', async () => {
    const fetchJson = jest.fn(async () => marketChart(2));
    const service = historyService(fetchJson);
    await service.history('usd', '1m');
    now += 59 * 60 * 1000;
    await service.history('usd', '1m');
    expect(fetchJson).toHaveBeenCalledTimes(1);
    now += 60 * 1000;
    await service.history('usd', '1m');
    expect(fetchJson).toHaveBeenCalledTimes(2);
  });

  it('shares one source request between concurrent requests', async () => {
    let release: (value: unknown) => void = () => undefined;
    const fetchJson = jest.fn(() => new Promise((resolve) => (release = resolve)));
    const service = historyService(fetchJson);
    const requests = [service.history('chf', '1d'), service.history('chf', '1d'), service.series('chf', '1d')];
    await Promise.resolve();
    expect(fetchJson).toHaveBeenCalledTimes(1);
    release(marketChart(2));
    const [first, second, series] = await Promise.all(requests);
    expect(first).toEqual(second);
    expect((series as { points: unknown[] }).points).toEqual((first as { points: unknown[] }).points);
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });

  it('shares a failure between concurrent requests and does not cache it', async () => {
    let fail: (error: unknown) => void = () => undefined;
    const fetchJson = jest
      .fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockResolvedValueOnce(marketChart(2));
    const service = historyService(fetchJson);
    const requests = [service.history('chf', '1d'), service.history('chf', '1d')].map((request) =>
      walletCodeAsync(() => request),
    );
    await Promise.resolve();
    fail(new Error('socket hang up'));
    await expect(Promise.all(requests)).resolves.toEqual([
      { status: 502, code: 'OutboundRequestFailed' },
      { status: 502, code: 'OutboundRequestFailed' },
    ]);
    await expect(service.history('chf', '1d')).resolves.toMatchObject({ points: expect.any(Array) });
    expect(fetchJson).toHaveBeenCalledTimes(2);
  });

  it('answers 502 for a malformed source answer and returns no partial series', async () => {
    const fetchJson = jest.fn(async () => ({
      prices: [
        [1_700_000_000_000, 1],
        [1_700_000_300_000, 'x'],
      ],
    }));
    await expect(walletCodeAsync(() => historyService(fetchJson).history('chf', '1d'))).resolves.toEqual({
      status: 502,
      code: 'OutboundRequestFailed',
    });
  });

  describe('over the real SafeFetchService', () => {
    function realService(request: jest.Mock): PriceHistoryService {
      const resolver = { resolve: jest.fn(async () => ['8.8.8.8']) };
      const safeFetch = new SafeFetchService({ request } as any, resolver as any);
      return new PriceHistoryService(historyConfig(), safeFetch);
    }

    it('reads a JSON answer', async () => {
      const request = jest.fn(async (_request: unknown) => ({
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: Buffer.from(JSON.stringify(marketChart(2))),
      }));
      await expect(realService(request).history('chf', '1d')).resolves.toMatchObject({
        points: [
          { time: 1_700_000_000, price: 100 },
          { time: 1_700_000_300, price: 101 },
        ],
      });
      expect(request.mock.calls[0][0]).toMatchObject({ maxBytes: PRICE_HISTORY_MAX_BYTES });
    });

    it.each<[string, Record<string, unknown>]>([
      ['a 500 answer', { status: 500, headers: {}, body: Buffer.from('oops') }],
      ['an HTML answer', { status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<html>') }],
      [
        'a redirect onto a host outside the allow-list',
        { status: 302, headers: { location: 'https://other.example/chart' }, body: Buffer.alloc(0) },
      ],
    ])('answers 502 OutboundRequestFailed for %s', async (_case, answer) => {
      const request = jest.fn(async () => answer);
      await expect(walletCodeAsync(() => realService(request).history('chf', '1d'))).resolves.toEqual({
        status: 502,
        code: 'OutboundRequestFailed',
      });
    });
  });
});
