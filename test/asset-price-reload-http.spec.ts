import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { configureWalletApp } from '../src/app-setup';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { walletError } from '../src/common/wallet-error';
import { AssetPriceService } from '../src/prices/asset-price.service';
import { AssetReloadController } from '../src/prices/asset-reload.controller';
import { AssetReload, AssetReloadStore } from '../src/prices/asset-reload.store';
import { AssetReloadService } from '../src/prices/asset-reload.service';
import { PriceStore } from '../src/prices/price.store';
import { PricesModule } from '../src/prices/prices.module';
import { assetStore } from './price-history.fixtures';

const ACCOUNTS: Record<string, string> = {
  first: '00000000-0000-4000-8000-0000000000e1',
  second: '00000000-0000-4000-8000-0000000000e2',
};
const RELOAD = '/v1/wallet/assets/ETH/price/reload';
const ASK = `${RELOAD}?currency=chf&period=1w`;
const AT = new Date('2027-01-01T06:10:00.000Z');
const DONE = new Date('2027-01-01T06:10:01.000Z');
const RUNNING = {
  asset: 'ETH',
  currency: 'chf',
  period: '1w',
  state: 'running',
  reason: null,
  requestedAt: AT.toISOString(),
  doneAt: null,
};

// The real service over a stubbed database. What its statements and triggers do is in test/sync/asset-reload.db-spec.ts.
describe('/v1/wallet/assets/:asset/price/reload', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function start(listed = true) {
    const requireAccountId = jest.fn(async (token: string) => {
      if (!ACCOUNTS[token]) {
        throw walletError(401, 'SessionInvalid');
      }
      return ACCOUNTS[token];
    });
    const reloads = new Map<string, AssetReload>();
    const spent = new Set<string>();
    /** Accounts whose lock is not free: the database ends their request, or holds it until `release` is called. */
    const locked = new Map<string, Promise<void> | null>();
    const query = jest.fn(async (sql: string, [account, asset, currency, period]: string[]) => {
      const key = `${account}/${asset}`;
      if (sql.includes('INSERT')) {
        if (locked.has(account)) {
          await locked.get(account);
          throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
        }
        if (spent.has(account)) {
          return [];
        }
        reloads.set(key, {
          currency,
          period,
          requestedAt: AT,
          doneAt: null,
          result: null,
          reason: null,
        } as AssetReload);
      }
      return reloads.has(key) ? [reloads.get(key)] : [];
    });
    const moduleRef = await Test.createTestingModule({
      controllers: [AssetReloadController],
      providers: [
        { provide: SessionAccountService, useValue: { requireAccountId } },
        { provide: DataSource, useValue: { query } },
        { provide: PriceStore, useValue: assetStore(listed ? {} : null) },
        AssetPriceService,
        AssetReloadService,
        AssetReloadStore,
        SessionGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', undefined);
    await app.listen(0, '127.0.0.1');
    const baseUrl = await app.getUrl();
    const send = async (method: string, path: string, token: string | null = 'first') => {
      const headers = token ? { authorization: `Bearer ${token}` } : {};
      const response = await fetch(`${baseUrl}${path}`, { method, headers });
      return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
    };
    return { send, query, reloads, spent, locked, baseUrl };
  }

  it('is a route of the prices module', () => {
    expect(Reflect.getMetadata('controllers', PricesModule)).toContain(AssetReloadController);
  });

  it('needs a live session, before the query and the database', async () => {
    const { send, query } = await start();
    for (const [method, path] of [
      ['POST', RELOAD],
      ['GET', RELOAD],
    ]) {
      expect(await send(method, path, null)).toMatchObject({ status: 401, body: { code: 'SessionRequired' } });
      expect(await send(method, path, 'ended')).toMatchObject({ status: 401, body: { code: 'SessionInvalid' } });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it.each(Object.keys(ACCOUNTS))('lets the %s account ask for a reload and follow it to its end', async (token) => {
    const { send, query, reloads } = await start();
    const other = Object.keys(ACCOUNTS).find((name) => name !== token);
    const none = { ...RUNNING, state: 'none', currency: null, period: null, requestedAt: null };
    expect(await send('GET', RELOAD, token)).toEqual({ status: 200, cache: 'no-store', body: none });
    expect(await send('POST', ASK, token)).toEqual({ status: 202, cache: 'no-store', body: RUNNING });
    expect(query.mock.lastCall[1]).toEqual([ACCOUNTS[token], 'ETH', 'chf', '1w']);
    expect(await send('GET', RELOAD, token)).toEqual({ status: 200, cache: 'no-store', body: RUNNING });
    expect((await send('GET', RELOAD, other)).body).toEqual(none);
    const row = reloads.get(`${ACCOUNTS[token]}/ETH`);
    for (const [result, reason] of [
      ['unchanged', null],
      ['changed', null],
      ['failed', 'source_failed'],
    ] as const) {
      Object.assign(row, { doneAt: DONE, result, reason });
      const body = { ...RUNNING, state: result, reason, doneAt: DONE.toISOString() };
      expect(await send('GET', RELOAD, token)).toEqual({ status: 200, cache: 'no-store', body });
    }
  });

  it('answers 429 to the account the database refuses, which still sees its progress', async () => {
    const { send, spent } = await start();
    await send('POST', ASK);
    spent.add(ACCOUNTS.first);
    const refused = { status: 429, cache: 'no-store', body: { code: 'AssetReloadRateLimited' } };
    expect(await send('POST', ASK)).toMatchObject(refused);
    expect((await send('GET', RELOAD)).body).toEqual(RUNNING);
    expect((await send('POST', ASK, 'second')).status).toBe(202);
  });

  it('answers 503 with Retry-After when a lock of the account is not free, and at once to a second request of it', async () => {
    const { send, query, locked, baseUrl } = await start();
    const ask = async (token: string) => {
      const headers = { authorization: `Bearer ${token}` };
      const response = await fetch(`${baseUrl}${ASK}`, { method: 'POST', headers });
      return { status: response.status, retry: response.headers.get('retry-after'), body: await response.json() };
    };
    const busy = { status: 503, retry: '1', body: { code: 'AssetReloadBusy', retryAfter: 1, retryable: true } };
    // The database ends the statement after its lock timeout (SQLSTATE 55P03).
    locked.set(ACCOUNTS.first, null);
    expect(await ask('first')).toMatchObject(busy);
    // While that statement waits, a second request of the account is not sent to the database.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    locked.set(ACCOUNTS.first, held);
    const waiting = ask('first');
    while (query.mock.calls.length < 2) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await ask('first')).toMatchObject(busy);
    expect(query).toHaveBeenCalledTimes(2);
    // Another account is served meanwhile, and the progress of the first one is still read.
    expect((await send('POST', ASK, 'second')).status).toBe(202);
    expect((await send('GET', RELOAD)).status).toBe(200);
    release();
    expect(await waiting).toMatchObject(busy);
    // Free again once the statement has ended.
    locked.delete(ACCOUNTS.first);
    expect((await send('POST', ASK)).status).toBe(202);
  });

  it.each([
    ['CurrencyInvalid', ''],
    ['CurrencyInvalid', '?currency=CHF&period=1w'],
    ['PeriodInvalid', '?currency=chf'],
    ['PeriodInvalid', '?currency=chf&period=1h'],
  ])('answers 400 %s for the query "%s", before the asset', async (code, query) => {
    const { send, query: sql } = await start(false);
    expect(await send('POST', `${RELOAD}${query}`)).toMatchObject({ status: 400, cache: 'no-store', body: { code } });
    expect(sql).not.toHaveBeenCalled();
  });

  it('answers 404 for an asset that is not listed', async () => {
    const { send, query } = await start(false);
    for (const [method, path] of [
      ['POST', ASK],
      ['GET', RELOAD],
    ]) {
      const answer = await send(method, path);
      expect(answer).toMatchObject({ status: 404, cache: 'no-store', body: { code: 'AssetNotFound' } });
    }
    expect(query).not.toHaveBeenCalled();
  });
});
