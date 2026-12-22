import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { ConfigService } from '@nestjs/config';
import { BalanceHistoryLimiter } from '../src/bitcoin/balance-history-limiter';
import { BitcoinBalanceHistoryController } from '../src/bitcoin/bitcoin-balance-history.controller';
import { BALANCE_HISTORY_REQUESTS_PER_WINDOW } from '../src/bitcoin/bitcoin-limits';
import { BitcoinFamilyGuard } from '../src/bitcoin/bitcoin-family.guard';
import { ChainBalanceHistoryService } from '../src/bitcoin/chain/chain-balance-history.service';
import { ChainStore } from '../src/bitcoin/chain/chain.store';
import { walletError } from '../src/common/wallet-error';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../src/common/wallet-exception.filter';
import { WalletFamilies } from '../src/config/wallet-families';
import { CHANGE, RECEIVE } from './bitcoin-service.fixtures';
import { allFamiliesOff, allFamiliesOn } from './wallet-families.fixtures';
import { errorBody } from './wallet-error.fixtures';
import { WalletNetworks } from '../src/config/wallet-networks';
import { allNetworksOn } from './wallet-networks.fixtures';

const VALID_TOKEN = 'valid-session-token';

const error = errorBody;

/**
 * The real ChainBalanceHistoryService on a fake database: a synced tip, CHANGE synced with 2500 sats and RECEIVE
 * with none, no transactions, and one stored price of 50 000. The service itself is tested on Postgres in
 * test/chain/chain-balance-history.db-spec.ts.
 */
function databaseService() {
  const answer = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('"price_point"')) {
      return [{ time: 1, price: 50_000, synced_at: new Date(0) }];
    }
    if (sql.includes('FROM "btc_chain_tip"')) {
      return [{ height: 100, hash: 'ab'.repeat(32), node_height: 100, synced_at: new Date() }];
    }
    if (sql.includes('FROM "btc_watched_address" w WHERE')) {
      return (params[1] as string[]).map((address) => ({
        address,
        status: 'synced',
        confirmed_balance: address === CHANGE ? '2500' : '0',
        unconfirmed_balance: '0',
        tx_count: '0',
      }));
    }
    if (sql.includes('AS "unknown"')) {
      return [{ requested: '0', unknown: '0' }];
    }
    return [];
  };
  const runner = { connect: async () => undefined, release: async () => undefined, query: jest.fn(answer) };
  const db = {
    query: jest.fn(answer),
    createQueryRunner: () => runner,
    transaction: (work: (manager: unknown) => Promise<unknown>) => work(db),
  };
  const config = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService;
  const service = new ChainBalanceHistoryService(config, new ChainStore(db));
  return { service, queries: () => db.query.mock.calls.length + runner.query.mock.calls.length };
}

async function launch(families: WalletFamilies, service: unknown, accounts: unknown): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    controllers: [BitcoinBalanceHistoryController],
    providers: [
      { provide: WalletFamilies, useValue: families },
      { provide: WalletNetworks, useValue: allNetworksOn(families) },
      { provide: SessionAccountService, useValue: accounts },
      { provide: ChainBalanceHistoryService, useValue: service },
      BalanceHistoryLimiter,
      SessionGuard,
      BitcoinFamilyGuard,
    ],
  }).compile();
  const app = moduleRef.createNestApplication({ bodyParser: false });
  const filter = new WalletExceptionFilter();
  app.use(json({ limit: '1mb' }));
  app.use(walletParserErrorMiddleware(filter));
  app.setGlobalPrefix('v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  app.useGlobalFilters(filter);
  await app.listen(0, '127.0.0.1');
  return app;
}

async function post(app: INestApplication, path: string, body: unknown, token: string | null = VALID_TOKEN) {
  const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) {
    headers.authorization = `Bearer ${token}`;
  }
  const response = await fetch(`${baseUrl}/v1/wallet/bitcoin/${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    body: await response.json(),
  };
}

// POST /v1/wallet/bitcoin/:blockchain/balance-history over HTTP with the real service (fake database), the same guards
// as the other Bitcoin routes, and the global ValidationPipe and filter of src/main.ts.
describe('POST /v1/wallet/bitcoin/:blockchain/balance-history', () => {
  let app: INestApplication;
  let sessions = 0;
  // Every request comes from another account, so the per-account limit (tested below) never answers here.
  const accounts = {
    requireAccountId: jest.fn(async (token: string) => {
      if (token !== VALID_TOKEN) {
        throw walletError(401, 'SessionInvalid');
      }
      sessions += 1;
      return `account-${sessions}`;
    }),
  };
  const context = databaseService();

  beforeAll(async () => {
    app = await launch(allFamiliesOn(), context.service, accounts);
  });

  afterAll(async () => {
    await app?.close();
  });

  const body = (overrides: Record<string, unknown> = {}) => ({
    addresses: [RECEIVE, CHANGE],
    currency: 'eur',
    period: '1m',
    ...overrides,
  });

  it('answers the balance history with a session and forbids caching it', async () => {
    const response = await post(app, 'BitcoinRegtest/balance-history', body());
    expect(response.status).toBe(200);
    expect(response.cacheControl).toBe('no-store');
    expect(response.body).toMatchObject({
      blockchain: 'BitcoinRegtest',
      currency: 'eur',
      period: '1m',
      testValue: true,
      complete: true,
      // The fake series was written in 1970: answered, and flagged as too old.
      pricesSyncedAt: '1970-01-01T00:00:00.000Z',
      pricesStale: true,
    });
    expect(response.body.points).toHaveLength(120);
    expect(response.body.points[119]).toMatchObject({ btc: '2500', fiat: 1.25 });
    expect(accounts.requireAccountId).toHaveBeenCalledWith(VALID_TOKEN);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['no address', { addresses: [] }, 'AddressInvalid'],
    ['a mainnet address', { addresses: ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'] }, 'AddressInvalid'],
    ['an unknown currency', { currency: 'btc' }, 'CurrencyInvalid'],
    ['an upper-case currency', { currency: 'EUR' }, 'CurrencyInvalid'],
    ['an unknown period', { period: '6m' }, 'PeriodInvalid'],
  ])('answers 400 for %s', async (_case, overrides, code) => {
    await expect(post(app, 'BitcoinRegtest/balance-history', body(overrides))).resolves.toMatchObject({
      status: 400,
      body: error(400, code),
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['a missing currency', { currency: undefined }],
    ['a missing period', { period: undefined }],
    ['a numeric currency', { currency: 1 }],
    ['a null period', { period: null }],
    ['addresses that are no array', { addresses: RECEIVE }],
  ])('answers 400 BadRequest for %s', async (_case, overrides) => {
    const response = await post(app, 'BitcoinRegtest/balance-history', body(overrides));
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ statusCode: 400, code: 'BadRequest' });
    expect(Array.isArray(response.body.message)).toBe(true);
  });

  it('answers 404 EsploraNotConfigured for an unknown blockchain', async () => {
    await expect(post(app, 'Litecoin/balance-history', body())).resolves.toMatchObject({
      status: 404,
      body: error(404, 'EsploraNotConfigured'),
    });
  });

  it('answers 401 SessionRequired without a session', async () => {
    const before = context.queries();
    await expect(post(app, 'BitcoinRegtest/balance-history', body(), null)).resolves.toMatchObject({
      status: 401,
      body: error(401, 'SessionRequired'),
    });
    expect(context.queries()).toBe(before);
  });

  it('answers 401 SessionInvalid for an invalid session', async () => {
    await expect(post(app, 'BitcoinRegtest/balance-history', body(), 'not-a-session')).resolves.toMatchObject({
      status: 401,
      body: error(401, 'SessionInvalid'),
    });
  });
});

describe('POST /v1/wallet/bitcoin/:blockchain/balance-history per-account limit', () => {
  let app: INestApplication;
  const accounts = {
    requireAccountId: jest.fn(async (token: string) => token),
  };
  const service = { balanceHistory: jest.fn(async () => ({ points: [] })) };

  beforeAll(async () => {
    app = await launch(allFamiliesOn(), service, accounts);
  });

  afterAll(async () => {
    await app?.close();
  });

  const request = { addresses: [RECEIVE], currency: 'chf', period: '1d' };

  it('answers 429 BalanceHistoryRateLimited to an account over its budget and serves another account', async () => {
    for (let index = 0; index < BALANCE_HISTORY_REQUESTS_PER_WINDOW; index += 1) {
      await expect(post(app, 'BitcoinRegtest/balance-history', request, 'account-a')).resolves.toMatchObject({
        status: 200,
      });
    }
    const refused = await post(app, 'BitcoinRegtest/balance-history', request, 'account-a');
    expect(refused).toMatchObject({ status: 429, body: error(429, 'BalanceHistoryRateLimited') });
    expect(service.balanceHistory).toHaveBeenCalledTimes(BALANCE_HISTORY_REQUESTS_PER_WINDOW);
    await expect(post(app, 'BitcoinRegtest/balance-history', request, 'account-b')).resolves.toMatchObject({
      status: 200,
    });
  });

  it('does not use the budget for a body that fails the type check', async () => {
    for (let index = 0; index < BALANCE_HISTORY_REQUESTS_PER_WINDOW + 1; index += 1) {
      await expect(
        post(app, 'BitcoinRegtest/balance-history', { ...request, period: null }, 'account-c'),
      ).resolves.toMatchObject({ status: 400 });
    }
    await expect(post(app, 'BitcoinRegtest/balance-history', request, 'account-c')).resolves.toMatchObject({
      status: 200,
    });
  });
});

describe('POST /v1/wallet/bitcoin/:blockchain/balance-history with the bitcoin family off', () => {
  let app: INestApplication;
  const accounts = { requireAccountId: jest.fn(async () => 'account') };
  const service = { balanceHistory: jest.fn(async () => ({})) };

  beforeAll(async () => {
    app = await launch(allFamiliesOff(), service, accounts);
  });

  afterAll(async () => {
    await app?.close();
  });

  const request = { addresses: [RECEIVE], currency: 'chf', period: '1d' };

  it.each([VALID_TOKEN, null, 'not-a-session'])('answers 403 before the session check (token %s)', async (token) => {
    const response = await post(app, 'BitcoinRegtest/balance-history', request, token);
    expect(response).toMatchObject({ status: 403, body: error(403, 'WalletFamilyDisabled') });
    expect(accounts.requireAccountId).not.toHaveBeenCalled();
    expect(service.balanceHistory).not.toHaveBeenCalled();
  });
});
