import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { AssetPriceController } from '../src/prices/asset-price.controller';
import { AssetPriceService } from '../src/prices/asset-price.service';
import { PriceStore } from '../src/prices/price.store';
import { assetStore, pricePoints } from './price-history.fixtures';

const error = (statusCode: number, code: string) => ({ statusCode, code, message: code });

// GET /v1/wallet/assets/:asset/price and .../price/history over HTTP with the real service over a stubbed PriceStore
// (the database), and the same global ValidationPipe and filter as src/main.ts. The routes are public.
describe('asset price routes over HTTP', () => {
  let app: INestApplication | undefined;
  let baseUrl: string;

  async function start(store: ReturnType<typeof assetStore>) {
    await app?.close();
    const moduleRef = await Test.createTestingModule({
      controllers: [AssetPriceController],
      providers: [AssetPriceService, { provide: PriceStore, useValue: store }],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app?.close();
  });

  // Stops the clock the routes read: the age of a price stays the same, however long the test takes (A38).
  function stopClock(): number {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    return now;
  }

  async function get(path: string) {
    const response = await fetch(`${baseUrl}/v1/wallet/assets/${path}`);
    return {
      status: response.status,
      cacheControl: response.headers.get('cache-control'),
      lastModified: response.headers.get('last-modified'),
      body: await response.json(),
    };
  }

  it('answers a known price and lets the CDN cache it while it is fresh', async () => {
    const time = new Date(stopClock() - 10_000);
    const usd = { currency: 'usd', price: 3000, sourceTime: time, syncedAt: time, simulated: false };
    const store = assetStore({}, { quotes: [usd] });
    await start(store);
    await expect(get('ETH/price')).resolves.toMatchObject({
      status: 200,
      cacheControl: 'public, max-age=50',
      body: { asset: 'ETH', state: 'known', chf: null, usd: 3000, syncedAt: time.toISOString() },
    });
    expect(store.source).toHaveBeenCalledWith('ETH');
  });

  it('answers an unknown price with no-cache, also for the key of a test asset', async () => {
    const store = assetStore({ testValue: true });
    await start(store);
    for (const path of ['test:BTC/price', 'test%3ABTC/price']) {
      await expect(get(path)).resolves.toMatchObject({
        status: 200,
        cacheControl: 'no-cache',
        body: { asset: 'test:BTC', state: 'unknown', reason: 'not_synced', chf: null, eur: null, usd: null },
      });
    }
    expect(store.source).toHaveBeenLastCalledWith('test:BTC');
  });

  it('answers a history without a Last-Modified and lets the CDN cache it while it is fresh', async () => {
    const syncedAt = new Date(stopClock() - 60_000);
    const chf = { currency: 'chf', price: 1, sourceTime: syncedAt, syncedAt, simulated: false };
    await start(assetStore({}, { series: { points: pricePoints(500), syncedAt }, quotes: [chf] }));
    const response = await get('ETH/price/history?currency=chf&period=1d');
    expect(response).toMatchObject({
      status: 200,
      cacheControl: 'public, max-age=240',
      lastModified: null,
      body: { asset: 'ETH', currency: 'chf', period: '1d', state: 'known' },
    });
    expect(response.body.points).toHaveLength(120);
  });

  it('answers a conditional request with 304 only while the state is the same', async () => {
    const now = stopClock();
    const syncedAt = new Date(now - 60_000);
    // Two minutes later its source time is more than an hour old; the series has no new point.
    const chf = { currency: 'chf', price: 1, sourceTime: new Date(now - 59 * 60_000), syncedAt, simulated: false };
    await start(assetStore({}, { series: { points: pricePoints(2), syncedAt }, quotes: [chf] }));
    const url = `${baseUrl}/v1/wallet/assets/ETH/price/history?currency=chf&period=1d`;
    // Without a Cache-Control of its own `fetch` would add `no-cache`, which never gets a 304.
    const conditional = (headers: Record<string, string>) =>
      fetch(url, { headers: { 'cache-control': 'max-age=0', ...headers } });
    const first = await fetch(url);
    await expect(first.json()).resolves.toMatchObject({ state: 'known' });
    const ifNoneMatch = { 'if-none-match': first.headers.get('etag')! };
    expect((await conditional(ifNoneMatch)).status).toBe(304);

    jest.spyOn(Date, 'now').mockReturnValue(now + 120_000);
    for (const headers of [ifNoneMatch, { 'if-modified-since': new Date(now + 120_000).toUTCString() }]) {
      const response = await conditional(headers);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ state: 'stale' });
    }
  });

  it('answers a stale history and one without points with no-cache', async () => {
    const syncedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await start(assetStore({}, { series: { points: pricePoints(2), syncedAt } }));
    await expect(get('ETH/price/history?currency=chf&period=1d')).resolves.toMatchObject({
      status: 200,
      cacheControl: 'no-cache',
      lastModified: null,
      body: { state: 'stale' },
    });
    // Written a moment ago, but the source has no newer price for two hours.
    const now = new Date();
    const chf = { currency: 'chf', price: 1, sourceTime: syncedAt, syncedAt: now, simulated: false };
    await start(assetStore({}, { series: { points: pricePoints(2), syncedAt: now }, quotes: [chf] }));
    for (const path of ['ETH/price', 'ETH/price/history?currency=chf&period=1d']) {
      await expect(get(path)).resolves.toMatchObject({ cacheControl: 'no-cache', body: { state: 'stale' } });
    }
    await start(assetStore({}));
    await expect(get('ETH/price/history?currency=chf&period=1d')).resolves.toMatchObject({
      status: 200,
      cacheControl: 'no-cache',
      lastModified: null,
      body: { state: 'unknown', reason: 'not_synced', points: [], change: null },
    });
  });

  it.each([
    ['XYZ/price', 404, 'AssetNotFound'],
    ['XYZ/price/history?currency=chf&period=1d', 404, 'AssetNotFound'],
    ['XYZ/price/history?period=1d', 400, 'CurrencyInvalid'],
    ['XYZ/price/history?currency=chf&currency=eur&period=1d', 400, 'CurrencyInvalid'],
    ['XYZ/price/history?currency=chf&period=3d', 400, 'PeriodInvalid'],
  ])('answers %s with %i %s and no-store', async (path, status, code) => {
    await start(assetStore(null));
    await expect(get(path)).resolves.toEqual({
      status,
      cacheControl: 'no-store',
      lastModified: null,
      body: error(status, code),
    });
  });
});
