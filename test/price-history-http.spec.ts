import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { PriceHistoryController } from '../src/prices/price-history.controller';
import { PriceHistoryService } from '../src/prices/price-history.service';
import { historyService, marketChart } from './price-history.fixtures';

const error = (statusCode: number, code: string) => ({ statusCode, code, message: code });

// GET /v1/wallet/prices/btc/history over HTTP with the real PriceHistoryService (stubbed source) and the same global
// ValidationPipe and filter as src/main.ts. The route is public: no session guard runs.
describe('GET /v1/wallet/prices/btc/history', () => {
  let app: INestApplication;
  let baseUrl: string;
  const fetchJson = jest.fn();
  let service: PriceHistoryService;

  async function start(values: Record<string, string | undefined> = {}) {
    await app?.close();
    service = historyService(fetchJson, values);
    const moduleRef = await Test.createTestingModule({
      controllers: [PriceHistoryController],
      providers: [{ provide: PriceHistoryService, useValue: service }],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  beforeEach(async () => {
    fetchJson.mockReset();
    await start();
  });

  afterAll(async () => {
    await app?.close();
  });

  async function get(query: string) {
    const response = await fetch(`${baseUrl}/v1/wallet/prices/btc/history${query}`);
    return {
      status: response.status,
      cacheControl: response.headers.get('cache-control'),
      body: await response.json(),
    };
  }

  it('answers the downsampled series without a session and lets the CDN cache it', async () => {
    fetchJson.mockResolvedValue(marketChart(500));
    const response = await get('?currency=chf&period=1d');
    expect(response.status).toBe(200);
    expect(response.cacheControl).toMatch(/^public, max-age=(299|300)$/);
    expect(response.body).toHaveLength(120);
    expect(response.body[0]).toEqual({ time: 1_700_000_000, price: 100 });
    expect(response.body[119]).toEqual({ time: 1_700_000_000 + 499 * 300, price: 599 });
  });

  it('caches a period of one month or longer for an hour', async () => {
    fetchJson.mockResolvedValue(marketChart(2));
    const response = await get('?currency=usd&period=1y');
    expect(response.cacheControl).toMatch(/^public, max-age=(3599|3600)$/);
    await get('?currency=usd&period=1y');
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });

  it.each<[string, string]>([
    ['', 'CurrencyInvalid'],
    ['?period=1d', 'CurrencyInvalid'],
    ['?currency=gbp&period=1d', 'CurrencyInvalid'],
    ['?currency=CHF&period=1d', 'CurrencyInvalid'],
    ['?currency=chf&currency=eur&period=1d', 'CurrencyInvalid'],
    ['?currency=chf', 'PeriodInvalid'],
    ['?currency=chf&period=3d', 'PeriodInvalid'],
  ])('answers 400 for "%s" with no-store and no source request', async (query, code) => {
    await expect(get(query)).resolves.toEqual({ status: 400, cacheControl: 'no-store', body: error(400, code) });
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it('answers 503 PriceSourceNotConfigured while WALLET_PRICE_HISTORY_URL is unset', async () => {
    await start({ WALLET_PRICE_HISTORY_URL: undefined });
    await expect(get('?currency=chf&period=1d')).resolves.toEqual({
      status: 503,
      cacheControl: 'no-store',
      body: error(503, 'PriceSourceNotConfigured'),
    });
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it('answers 502 OutboundRequestFailed when the source fails', async () => {
    fetchJson.mockRejectedValue(new Error('timeout'));
    await expect(get('?currency=eur&period=1w')).resolves.toEqual({
      status: 502,
      cacheControl: 'no-store',
      body: error(502, 'OutboundRequestFailed'),
    });
  });
});
