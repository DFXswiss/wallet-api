import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { PriceHistoryController } from '../src/prices/price-history.controller';
import { PriceHistoryService } from '../src/prices/price-history.service';
import { PriceStore } from '../src/prices/price.store';
import { PricesController } from '../src/prices/prices.controller';
import { PricesService } from '../src/prices/prices.service';
import { pricePoints, priceStore } from './price-history.fixtures';

const error = (statusCode: number, code: string) => ({ statusCode, code, message: code });

// GET /v1/wallet/prices and GET /v1/wallet/prices/btc/history over HTTP with the real services over a stubbed
// PriceStore (the database), and the same global ValidationPipe and filter as src/main.ts. The routes are public.
describe('price routes over HTTP', () => {
  let app: INestApplication;
  let baseUrl: string;
  let store: ReturnType<typeof priceStore>;

  async function start(stub: ReturnType<typeof priceStore>) {
    await app?.close();
    store = stub;
    const moduleRef = await Test.createTestingModule({
      controllers: [PricesController, PriceHistoryController],
      providers: [PricesService, PriceHistoryService, { provide: PriceStore, useValue: stub }],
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
    const response = await fetch(`${baseUrl}/v1/wallet/prices${path}`);
    return {
      status: response.status,
      cacheControl: response.headers.get('cache-control'),
      lastModified: response.headers.get('last-modified'),
      body: await response.json(),
    };
  }

  describe('GET btc/history', () => {
    it('answers the downsampled series, its sync time, and lets the CDN cache it while fresh', async () => {
      const syncedAt = new Date(stopClock() - 60_000);
      await start(priceStore({ points: pricePoints(500), syncedAt }));
      const response = await get('/btc/history?currency=chf&period=1d');
      expect(response.status).toBe(200);
      expect(response.cacheControl).toBe('public, max-age=240');
      expect(response.lastModified).toBe(syncedAt.toUTCString());
      expect(response.body).toHaveLength(120);
      expect(response.body[0]).toEqual({ time: 1_700_000_000, price: 100 });
      expect(response.body[119]).toEqual({ time: 1_700_000_000 + 499 * 300, price: 599 });
      expect(store.series).toHaveBeenCalledWith('chf', '1d');
    });

    it('answers a stale series with no-cache', async () => {
      const syncedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await start(priceStore({ points: pricePoints(2), syncedAt }));
      const response = await get('/btc/history?currency=usd&period=1y');
      expect(response).toMatchObject({ status: 200, cacheControl: 'no-cache', lastModified: syncedAt.toUTCString() });
    });

    it.each<[string, string]>([
      ['', 'CurrencyInvalid'],
      ['?period=1d', 'CurrencyInvalid'],
      ['?currency=gbp&period=1d', 'CurrencyInvalid'],
      ['?currency=CHF&period=1d', 'CurrencyInvalid'],
      ['?currency=chf&currency=eur&period=1d', 'CurrencyInvalid'],
      ['?currency=chf', 'PeriodInvalid'],
      ['?currency=chf&period=3d', 'PeriodInvalid'],
    ])('answers 400 for "%s" with no-store and no database read', async (query, code) => {
      await start(priceStore({ points: pricePoints(2), syncedAt: new Date() }));
      await expect(get(`/btc/history${query}`)).resolves.toEqual({
        status: 400,
        cacheControl: 'no-store',
        lastModified: null,
        body: error(400, code),
      });
      expect(store.series).not.toHaveBeenCalled();
    });

    it('answers 503 PricesNotSynced while the series is not in the database', async () => {
      await start(priceStore(null));
      await expect(get('/btc/history?currency=chf&period=1d')).resolves.toEqual({
        status: 503,
        cacheControl: 'no-store',
        lastModified: null,
        body: error(503, 'PricesNotSynced'),
      });
    });
  });

  describe('GET /', () => {
    it('answers the stored prices with their freshness', async () => {
      const syncedAt = new Date(stopClock() - 10_000);
      const chf = { currency: 'chf', price: 72_000, sourceTime: syncedAt, syncedAt, simulated: false };
      await start(priceStore(null, [chf]));
      const response = await get('');
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        bitcoin: { chf: 72_000 },
        sourceTime: syncedAt.toISOString(),
        syncedAt: syncedAt.toISOString(),
        stale: false,
      });
      expect(response.body.ageSeconds).toBe(10);
    });

    it('answers 503 PricesNotSynced without rows', async () => {
      await start(priceStore(null, []));
      await expect(get('')).resolves.toMatchObject({ status: 503, body: error(503, 'PricesNotSynced') });
    });
  });
});
