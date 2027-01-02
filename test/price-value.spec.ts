import { HttpException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../src/config/wallet-feature.guard';
import { WalletFeatures } from '../src/config/wallet-features';
import { MAX_SATS, decimalOf, fiatValue, parseSats } from '../src/prices/fiat-value';
import { PriceQuoteRow, PriceStore } from '../src/prices/price.store';
import { PriceValueController } from '../src/prices/price-value.controller';
import { PriceValueService } from '../src/prices/price-value.service';
import { PricesModule } from '../src/prices/prices.module';
import { ConfigService } from '@nestjs/config';
import { featuresWith } from './wallet-features.fixtures';

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const error = (statusCode: number, code: string) => ({ statusCode, code, message: code });

function quote(currency: string, price: number, syncedAgoMs = 5_000, now = NOW): PriceQuoteRow {
  const syncedAt = new Date(now - syncedAgoMs);
  return { currency, price, sourceTime: new Date(syncedAt.getTime() - 2_000), syncedAt, simulated: false };
}

// Stops the clock the service reads: the age of a price stays the same, however long the test takes (A38).
function stopClock(): number {
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now);
  return now;
}

afterEach(() => jest.restoreAllMocks());

function codeOf(work: () => unknown): string | undefined {
  try {
    work();
  } catch (caught) {
    return ((caught as HttpException).getResponse() as { code: string }).code;
  }
  return undefined;
}

describe('the fiat value of sats', () => {
  it.each<[bigint, number, string]>([
    [100_000_000n, 72_514.31, '72514.31'],
    [0n, 72_514.31, '0.00'],
    [1n, 72_514.31, '0.00'],
    [12_345n, 84_000, '10.37'],
    [40_000n, 72_514.31, '29.01'],
    [MAX_SATS, 72_514.31, '1522800510000.00'],
    // Exactly half a cent rounds up: 1.005 where binary floating point gives 1.00.
    [100_500_000n, 1, '1.01'],
    // A price whose binary neighbour lies below half a cent: 1.005 is stored as 1.00499999999999989...
    [100_000_000n, 1.005, '1.01'],
    [100_000_000n, 72_514.315, '72514.32'],
    [50n, 10_000, '0.01'],
    [49n, 10_000, '0.00'],
    // 0.1 + 0.2 style traps: the price is its shortest decimal, never its binary neighbour.
    [100_000_000n, 0.1 + 0.2, '0.30'],
    [150_000n, 1e21, '1500000000000000000.00'],
    [100_000_000n, 1.5e-7, '0.00'],
    [100_000_000_000n, 1.25e-5, '0.01'],
  ])('values %s sats at %s as %s', (sats, price, value) => {
    expect(fiatValue(sats, price)).toBe(value);
  });

  it('takes a price as its shortest decimal, also in exponent notation', () => {
    expect(decimalOf(72_514.31)).toEqual({ digits: 7_251_431n, scale: 2 });
    expect(decimalOf(90_000)).toEqual({ digits: 90_000n, scale: 0 });
    expect(decimalOf(1e21)).toEqual({ digits: 10n ** 21n, scale: 0 });
    expect(decimalOf(1.5e-7)).toEqual({ digits: 15n, scale: 8 });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses %s as a price', (price) => {
    expect(() => decimalOf(price)).toThrow(`Not a price: ${price}`);
  });

  it.each(['0', '1', '150000', '2100000000000000'])('reads %s sats', (raw) => {
    expect(parseSats(raw)).toBe(BigInt(raw));
  });

  it.each<[unknown]>([
    [undefined],
    [''],
    ['01'],
    ['00'],
    ['-1'],
    ['+1'],
    ['1.5'],
    ['1e3'],
    [' 1'],
    ['1 '],
    ['2100000000000001'],
    ['9999999999999999'],
    ['10000000000000000'],
    [12],
    [['1', '2']],
  ])('refuses %p with 400 SatsInvalid', (raw) => {
    expect(codeOf(() => parseSats(raw))).toBe('SatsInvalid');
  });
});

describe('PriceValueService', () => {
  const service = (rows: PriceQuoteRow[]) => {
    const store = { quotes: jest.fn(async () => rows) };
    return { values: new PriceValueService(store as unknown as PriceStore), store };
  };

  it('values the amount and the fee of a payment in every stored currency, with the oldest freshness', async () => {
    const chf = quote('chf', 72_514.31, 10_000);
    const usd = quote('usd', 90_233.5, 130_000);
    const { values } = service([chf, usd]);
    await expect(values.paymentFiat(40_000, 282, 'Bitcoin', NOW)).resolves.toEqual({
      chf: { amount: '29.01', fee: '0.20' },
      usd: { amount: '36.09', fee: '0.25' },
      sourceTime: usd.sourceTime.toISOString(),
      stale: true,
      testValue: false,
    });
    const fresh = service([chf]);
    await expect(fresh.values.paymentFiat(40_000, 282, 'Bitcoin', NOW)).resolves.toEqual({
      chf: { amount: '29.01', fee: '0.20' },
      sourceTime: chf.sourceTime.toISOString(),
      stale: false,
      testValue: false,
    });
  });

  it.each([
    ['Bitcoin', false],
    ['BitcoinTestnet4', true],
    ['BitcoinRegtest', true],
  ])('marks the values of a payment on %s as test values: %s', async (blockchain, testValue) => {
    const { values } = service([quote('chf', 72_514.31)]);
    await expect(values.paymentFiat(40_000, 282, blockchain, NOW)).resolves.toMatchObject({
      chf: { amount: '29.01', fee: '0.20' },
      testValue,
    });
  });

  it('leaves out prices it cannot value with, and answers nothing without a usable price', async () => {
    const rows = [quote('gbp', 60_000), quote('eur', Number.POSITIVE_INFINITY), quote('usd', Number.NaN)];
    await expect(service(rows).values.paymentFiat(40_000, 282, 'Bitcoin', NOW)).resolves.toBeUndefined();
    await expect(service([]).values.paymentFiat(40_000, 282, 'Bitcoin', NOW)).resolves.toBeUndefined();
    await expect(
      service([...rows, quote('chf', 72_514.31)]).values.paymentFiat(40_000, 282, 'Bitcoin', NOW),
    ).resolves.toMatchObject({ chf: { amount: '29.01' } });
  });

  it('values real bitcoin with no simulated price, only coins of a test network', async () => {
    const simulated = { ...quote('chf', 72_514.31), simulated: true };
    const { values } = service([simulated, quote('eur', 77_810.2)]);
    // The app asks the value of one bitcoin to turn a fiat amount into sats: refused, also without a blockchain.
    for (const blockchain of ['Bitcoin', undefined]) {
      await expect(values.btcValue('100000000', 'chf', blockchain, NOW)).rejects.toMatchObject({
        response: error(503, 'PricesNotSynced'),
      });
      await expect(values.btcValue('100000000', 'eur', blockchain, NOW)).resolves.toMatchObject({
        body: { value: '77810.20' },
      });
    }
    await expect(values.btcValue('100000000', 'chf', 'BitcoinMutinynet', NOW)).resolves.toMatchObject({
      body: { value: '72514.31', testValue: true },
    });
    const real = await values.paymentFiat(40_000, 282, 'Bitcoin', NOW);
    expect(real).toMatchObject({ eur: { amount: '31.12' } });
    expect(real).not.toHaveProperty('chf');
    await expect(values.paymentFiat(40_000, 282, 'BitcoinMutinynet', NOW)).resolves.toMatchObject({
      chf: { amount: '29.01' },
      testValue: true,
    });
    await expect(service([simulated]).values.paymentFiat(40_000, 282, 'Bitcoin', NOW)).resolves.toBeUndefined();
  });

  it('reads the clock by default, and values without a blockchain as no test value', async () => {
    const { values } = service([quote('chf', 72_514.31, 5_000, stopClock())]);
    await expect(values.paymentFiat(1, 1, 'Bitcoin')).resolves.toMatchObject({ stale: false });
    await expect(values.btcValue('1', 'chf')).resolves.toMatchObject({ body: { stale: false, testValue: false } });
  });

  it('checks the currency, then the sats, then the blockchain, all before the database', async () => {
    const { values, store } = service([quote('chf', 72_514.31)]);
    await expect(values.btcValue('x', 'gbp', 'nope')).rejects.toMatchObject({ response: { code: 'CurrencyInvalid' } });
    await expect(values.btcValue('x', 'chf', 'nope')).rejects.toMatchObject({ response: { code: 'SatsInvalid' } });
    await expect(values.btcValue('1', 'chf', 'nope')).rejects.toMatchObject({
      response: { code: 'EsploraNotConfigured' },
    });
    expect(store.quotes).not.toHaveBeenCalled();
  });

  it('knows BitcoinRegtest only on loc, and Mutinynet in every environment, as a test network', async () => {
    const rows = [quote('chf', 72_514.31)];
    const config = (environment: string) => ({ get: () => environment }) as unknown as ConfigService;
    const store = { quotes: jest.fn(async () => rows) } as unknown as PriceStore;
    await expect(
      new PriceValueService(store, config('loc')).btcValue('1', 'chf', 'BitcoinRegtest', NOW),
    ).resolves.toMatchObject({ body: { testValue: true } });
    for (const values of [
      new PriceValueService(store, config('prd')),
      new PriceValueService(store, config('stg')),
      new PriceValueService(store, config('dev')),
      new PriceValueService(store),
    ]) {
      await expect(values.btcValue('1', 'chf', 'BitcoinRegtest', NOW)).rejects.toMatchObject({
        response: { code: 'EsploraNotConfigured' },
      });
      await expect(values.btcValue('1', 'chf', 'BitcoinMutinynet', NOW)).resolves.toMatchObject({
        body: { testValue: true },
      });
      await expect(values.btcValue('1', 'chf', 'Bitcoin', NOW)).resolves.toMatchObject({
        body: { testValue: false },
      });
    }
  });
});

// GET /v1/wallet/prices/btc/value over HTTP with the real controller, service, and feature guard over a stubbed
// PriceStore (the database), with the filter of src/main.ts. Public: no session.
describe('GET /v1/wallet/prices/btc/value', () => {
  let app: INestApplication | undefined;
  let baseUrl: string;
  let store: { quotes: jest.Mock };

  async function start(fiatValues: boolean, rows: PriceQuoteRow[], environment = 'loc') {
    await app?.close();
    store = { quotes: jest.fn(async () => rows) };
    const moduleRef = await Test.createTestingModule({
      controllers: [PriceValueController],
      providers: [
        PriceValueService,
        WalletFeatureGuard,
        { provide: PriceStore, useValue: store },
        { provide: WalletFeatures, useValue: featuresWith({ fiatValues }) },
        {
          provide: ConfigService,
          useValue: { get: (key: string) => (key === 'ENVIRONMENT' ? environment : undefined) },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  afterAll(async () => {
    await app?.close();
  });

  async function get(query: string) {
    const response = await fetch(`${baseUrl}/v1/wallet/prices/btc/value${query}`);
    return {
      status: response.status,
      cacheControl: response.headers.get('cache-control'),
      body: await response.json(),
    };
  }

  it('is a route of the price module', () => {
    expect(PricesModule).toBeDefined();
  });

  it.each(['?sats=150000&currency=chf', '', '?sats=01&currency=gbp'])(
    'answers 403 WalletFeatureDisabled with no-store for "%s" while the feature is off, before the query and the database',
    async (query) => {
      await start(false, [quote('chf', 72_514.31, 5_000, Date.now())]);
      await expect(get(query)).resolves.toEqual({
        status: 403,
        cacheControl: 'no-store',
        body: error(403, 'WalletFeatureDisabled'),
      });
      expect(store.quotes).not.toHaveBeenCalled();
    },
  );

  it.each<[string, boolean]>([
    ['&blockchain=Bitcoin', false],
    ['&blockchain=BitcoinTestnet4', true],
    ['&blockchain=BitcoinRegtest', true],
    ['', false],
  ])('answers testValue for the blockchain "%s": %s', async (query, testValue) => {
    await start(true, [quote('chf', 72_514.31, 5_000, Date.now())]);
    await expect(get(`?sats=150000&currency=chf${query}`)).resolves.toMatchObject({
      status: 200,
      body: { value: '108.77', testValue },
    });
  });

  it.each<[string, string]>([
    ['stg', '&blockchain=Litecoin'],
    ['stg', '&blockchain='],
    ['stg', '&blockchain=bitcoin'],
    ['stg', '&blockchain=Bitcoin&blockchain=BitcoinTestnet4'],
    ['prd', '&blockchain=BitcoinRegtest'],
  ])(
    'answers 404 EsploraNotConfigured with no-store on %s for "%s", before the database',
    async (environment, query) => {
      await start(true, [quote('chf', 72_514.31, 5_000, Date.now())], environment);
      // The code is in the catalog of the payment routes, so it also carries its userMessage and retryable.
      await expect(get(`?sats=150000&currency=chf${query}`)).resolves.toMatchObject({
        status: 404,
        cacheControl: 'no-store',
        body: error(404, 'EsploraNotConfigured'),
      });
      expect(store.quotes).not.toHaveBeenCalled();
    },
  );

  it('answers the value from the stored price while the feature is on, cacheable while fresh', async () => {
    const now = stopClock();
    const chf = quote('chf', 72_514.31, 5_000, now);
    await start(true, [quote('eur', 77_810.2, 5_000, now), chf]);
    const response = await get('?sats=150000&currency=chf');
    expect(response.status).toBe(200);
    expect(response.cacheControl).toBe('public, max-age=115');
    expect(response.body).toEqual({
      sats: '150000',
      currency: 'chf',
      value: '108.77',
      sourceTime: chf.sourceTime.toISOString(),
      stale: false,
      testValue: false,
    });
  });

  it('answers a stale price with no-cache and stale true', async () => {
    await start(true, [quote('usd', 90_233.5, 130_000, Date.now())]);
    await expect(get('?sats=0&currency=usd')).resolves.toMatchObject({
      status: 200,
      cacheControl: 'no-cache',
      body: { sats: '0', currency: 'usd', value: '0.00', stale: true },
    });
  });

  it.each<[string, string]>([
    ['?sats=150000', 'CurrencyInvalid'],
    ['?sats=150000&currency=CHF', 'CurrencyInvalid'],
    ['?sats=150000&currency=chf&currency=eur', 'CurrencyInvalid'],
    ['?currency=chf', 'SatsInvalid'],
    ['?sats=&currency=chf', 'SatsInvalid'],
    ['?sats=01&currency=chf', 'SatsInvalid'],
    ['?sats=1.5&currency=chf', 'SatsInvalid'],
    ['?sats=2100000000000001&currency=chf', 'SatsInvalid'],
    ['?sats=1&sats=2&currency=chf', 'SatsInvalid'],
  ])('answers 400 for "%s" with no-store and no database read', async (query, code) => {
    await start(true, [quote('chf', 72_514.31, 5_000, Date.now())]);
    await expect(get(query)).resolves.toEqual({ status: 400, cacheControl: 'no-store', body: error(400, code) });
    expect(store.quotes).not.toHaveBeenCalled();
  });

  it.each<[string, PriceQuoteRow[]]>([
    ['no price', []],
    ['only other currencies', [quote('eur', 77_810.2)]],
    ['a price that is not finite', [quote('chf', Number.POSITIVE_INFINITY)]],
  ])('answers 503 PricesNotSynced with %s', async (_case, rows) => {
    await start(true, rows);
    await expect(get('?sats=150000&currency=chf')).resolves.toEqual({
      status: 503,
      cacheControl: 'no-store',
      body: error(503, 'PricesNotSynced'),
    });
  });
});
