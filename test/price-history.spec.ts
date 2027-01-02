import { DataSource } from 'typeorm';
import { priceFreshness } from '../src/prices/price-freshness';
import { MAX_HISTORY_POINTS, downsample, priceAt } from '../src/prices/price-history';
import { PERIOD_FRESH_MS, QUOTE_FRESH_MS, isPriceCurrency } from '../src/prices/price-periods';
import { PriceStore } from '../src/prices/price.store';
import { PricesService } from '../src/prices/prices.service';
import { walletCodeAsync } from './bitcoin-fixtures';
import { historyService, pricePoints, priceStore } from './price-history.fixtures';

const NOW_MS = 1_800_000_000_000;

describe('price history helpers', () => {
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
    expect(downsample([1, 2, 3], 1)).toEqual([3]);
    expect(downsample([], 0)).toEqual([]);
    expect(downsample([], -1)).toEqual([]);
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

  it('knows the currencies of the price sync', () => {
    expect(isPriceCurrency('chf')).toBe(true);
    expect(isPriceCurrency('CHF')).toBe(false);
    expect(isPriceCurrency(1)).toBe(false);
  });

  it('names the age of a price and whether it is past its limit', () => {
    const synced = new Date(NOW_MS - 121_000);
    expect(priceFreshness(synced, QUOTE_FRESH_MS, NOW_MS)).toEqual({
      syncedAt: synced.toISOString(),
      ageSeconds: 121,
      stale: true,
      maxAgeSeconds: 0,
    });
    // The limit of a current price is 120 s, to the millisecond. Behind the 60 s cache of the pricing proxy the next
    // answer of the source is stored up to 90 s after this one, and a read in between renews nothing: fresh all the way.
    expect(QUOTE_FRESH_MS).toBe(120_000);
    for (const [age, stale] of [
      [30_000, false],
      [60_001, false],
      [90_000, false],
      [120_000, false],
      [120_001, true],
    ] as const) {
      expect(priceFreshness(new Date(NOW_MS - age), QUOTE_FRESH_MS, NOW_MS).stale).toBe(stale);
    }
    expect(priceFreshness(new Date(NOW_MS - 100_500), PERIOD_FRESH_MS['1d'], NOW_MS)).toMatchObject({
      ageSeconds: 100,
      stale: false,
      maxAgeSeconds: 199,
    });
    // A clock behind the database counts as age 0, never negative.
    expect(priceFreshness(new Date(NOW_MS + 5000), QUOTE_FRESH_MS, NOW_MS)).toMatchObject({
      ageSeconds: 0,
      stale: false,
      maxAgeSeconds: 120,
    });
    expect(priceFreshness(new Date(NOW_MS - 5000), QUOTE_FRESH_MS)).toMatchObject({ stale: false });
  });
});

describe('PriceHistoryService (database only)', () => {
  const syncedAt = new Date(NOW_MS - 60_000);

  it('answers the downsampled stored series with its freshness', async () => {
    const store = priceStore({ points: pricePoints(288), syncedAt });
    const result = await historyService(store).history('chf', '1d', NOW_MS);
    expect(store.series).toHaveBeenCalledWith('chf', '1d');
    expect(result.points).toHaveLength(120);
    expect(result.points[0]).toEqual({ time: 1_700_000_000, price: 100 });
    expect(result.points[119]).toEqual({ time: 1_700_000_000 + 287 * 300, price: 387 });
    expect(result.freshness).toEqual({
      syncedAt: syncedAt.toISOString(),
      ageSeconds: 60,
      stale: false,
      maxAgeSeconds: 240,
    });
  });

  it.each([
    ['1d', 5 * 60],
    ['1w', 15 * 60],
    ['1m', 60 * 60],
    ['1y', 60 * 60],
    ['all', 60 * 60],
  ])('keeps period %s fresh for %i seconds', async (period, seconds) => {
    const store = priceStore({ points: pricePoints(2), syncedAt: new Date(NOW_MS) });
    const result = await historyService(store).history('usd', period, NOW_MS);
    expect(result.freshness.maxAgeSeconds).toBe(seconds);
    const late = await historyService(store).history('usd', period, NOW_MS + seconds * 1000 + 1);
    expect(late.freshness).toMatchObject({ stale: true, maxAgeSeconds: 0 });
  });

  it.each<[string, unknown, unknown, string]>([
    ['an upper-case currency', 'CHF', '1d', 'CurrencyInvalid'],
    ['an unknown currency', 'gbp', '1d', 'CurrencyInvalid'],
    ['a missing currency', undefined, '1d', 'CurrencyInvalid'],
    ['a repeated currency', ['chf', 'eur'], '1d', 'CurrencyInvalid'],
    ['an unknown period', 'chf', '2d', 'PeriodInvalid'],
    ['a missing period', 'chf', undefined, 'PeriodInvalid'],
  ])('answers 400 for %s before any database read', async (_case, currency, period, code) => {
    const store = priceStore({ points: pricePoints(2), syncedAt });
    await expect(walletCodeAsync(() => historyService(store).history(currency, period))).resolves.toEqual({
      status: 400,
      code,
    });
    expect(store.series).not.toHaveBeenCalled();
  });

  it('answers 503 PricesNotSynced while the sync service has not written the series', async () => {
    const store = priceStore(null);
    await expect(walletCodeAsync(() => historyService(store).history('eur', '1w'))).resolves.toEqual({
      status: 503,
      code: 'PricesNotSynced',
    });
  });
});

describe('PricesService (database only)', () => {
  const quote = (currency: string, price: number, ageMs: number, sourceAgeMs = ageMs + 10_000) => ({
    currency,
    price,
    sourceTime: new Date(NOW_MS - sourceAgeMs),
    syncedAt: new Date(NOW_MS - ageMs),
    simulated: false,
  });

  it('answers no simulated price: 503 PricesNotSynced with nothing else, only the real ones otherwise', async () => {
    const simulated = { ...quote('chf', 70_000, 5_000), simulated: true };
    const only = new PricesService(priceStore(null, [simulated]) as unknown as PriceStore);
    await expect(walletCodeAsync(() => only.prices(NOW_MS))).resolves.toEqual({ status: 503, code: 'PricesNotSynced' });
    const mixed = new PricesService(
      priceStore(null, [simulated, quote('eur', 77_000, 5_000)]) as unknown as PriceStore,
    );
    expect((await mixed.prices(NOW_MS)).bitcoin).toEqual({ eur: 77_000 });
  });

  it('answers the stored prices with the age of the oldest', async () => {
    const store = priceStore(null, [
      quote('chf', 72_000, 5_000),
      quote('eur', 77_000, 20_000),
      quote('usd', 90_000, 1),
    ]);
    const service = new PricesService(store as unknown as PriceStore);
    await expect(service.prices(NOW_MS)).resolves.toEqual({
      bitcoin: { chf: 72_000, eur: 77_000, usd: 90_000 },
      sourceTime: new Date(NOW_MS - 30_000).toISOString(),
      syncedAt: new Date(NOW_MS - 20_000).toISOString(),
      ageSeconds: 20,
      stale: false,
    });
  });

  it('marks prices older than 120 seconds as stale and still answers them', async () => {
    const store = priceStore(null, [quote('chf', 72_000, 121_000)]);
    await expect(new PricesService(store as unknown as PriceStore).prices(NOW_MS)).resolves.toMatchObject({
      bitcoin: { chf: 72_000 },
      ageSeconds: 121,
      stale: true,
    });
  });

  it('answers the prices as fresh from one answer of the source to the next behind the cache of the proxy', async () => {
    // Read at 0 from the source, at 30 s from the cache (nothing renewed), at 90 s from the source again.
    for (const age of [30_000, 60_001, 90_000, 119_999]) {
      const store = priceStore(null, [quote('chf', 72_000, age)]);
      await expect(new PricesService(store as unknown as PriceStore).prices(NOW_MS)).resolves.toMatchObject({
        ageSeconds: Math.floor(age / 1000),
        stale: false,
      });
    }
  });

  it('answers 503 PricesNotSynced without rows', async () => {
    const service = new PricesService(priceStore(null, []) as unknown as PriceStore);
    await expect(walletCodeAsync(() => service.prices())).resolves.toEqual({ status: 503, code: 'PricesNotSynced' });
  });
});

describe('PriceStore', () => {
  function store(rows: unknown[]) {
    const query = jest.fn(async () => rows);
    return { query, store: new PriceStore({ query } as unknown as DataSource) };
  }

  it('reads the quotes of BTC', async () => {
    const { query, store: prices } = store([
      {
        currency: 'chf',
        price: 72_000.5,
        source_time: '2026-12-01T10:00:00Z',
        synced_at: new Date(NOW_MS),
        simulated: true,
      },
    ]);
    await expect(prices.quotes()).resolves.toEqual([
      {
        currency: 'chf',
        price: 72_000.5,
        sourceTime: new Date('2026-12-01T10:00:00Z'),
        syncedAt: new Date(NOW_MS),
        simulated: true,
      },
    ]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM "price_quote"'), ['btc']);
  });

  it('reads one series, oldest first, with the time its newest point was written', async () => {
    const { query, store: prices } = store([
      { time: '1700000000', price: 1, synced_at: new Date(NOW_MS - 1000) },
      { time: 1_700_000_300, price: 2, synced_at: new Date(NOW_MS) },
      { time: 1_700_000_600, price: 3, synced_at: new Date(NOW_MS - 2000) },
    ]);
    await expect(prices.series('eur', '1m')).resolves.toEqual({
      points: [
        { time: 1_700_000_000, price: 1 },
        { time: 1_700_000_300, price: 2 },
        { time: 1_700_000_600, price: 3 },
      ],
      // A fill of an older point (synced last) does not make the series fresh.
      syncedAt: new Date(NOW_MS - 2000),
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM "price_point"'), ['btc', 'eur', '1m']);
  });

  it('answers null for a series without rows', async () => {
    await expect(store([]).store.series('chf', '1d')).resolves.toBeNull();
  });
});
