import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { configureWalletApp } from '../src/app-setup';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { walletError } from '../src/common/wallet-error';
import { ASSET_PRICE_RELOAD_CHANNEL } from '../src/migrations/1799561300000-AssetPriceReload';
import { PriceReloadController } from '../src/prices/price-reload.controller';
import { PRICE_RELOAD_ADVISORY_LOCK, PriceReloadStore } from '../src/prices/price-reload.store';

const ACCOUNTS: Record<string, string> = {
  first: '00000000-0000-4000-8000-0000000000f1',
  second: '00000000-0000-4000-8000-0000000000f2',
};
const RELOAD = '/v1/wallet/prices/reload';
const NOW = Date.parse('2026-12-31T00:00:30.000Z');

describe('/v1/wallet/prices/reload', () => {
  let app: INestApplication | undefined;

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await app?.close();
    app = undefined;
  });

  async function start() {
    const requireAccountId = jest.fn(async (token: string) => {
      if (!ACCOUNTS[token]) {
        throw walletError(401, 'SessionInvalid');
      }
      return ACCOUNTS[token];
    });
    // The reload table by account: every request sets its time and clears the end, and returns no row for an account that
    // has spent its budget, as its statement does (price-reload.db-spec.ts).
    const reloads = new Map<string, { requested_at: Date; done_at: Date | null }>();
    const spent = new Set<string>();
    const query = jest.fn(async (sql: string, params: string[] = []) => {
      const [account] = params;
      if (sql.includes('INSERT') && spent.has(account)) {
        return [];
      }
      if (sql.includes('INSERT')) {
        reloads.set(account, { requested_at: new Date(Date.now()), done_at: null });
      }
      return reloads.has(account) ? [reloads.get(account)] : [];
    });
    const moduleRef = await Test.createTestingModule({
      controllers: [PriceReloadController],
      providers: [
        { provide: SessionAccountService, useValue: { requireAccountId } },
        { provide: DataSource, useValue: { query } },
        PriceReloadStore,
        SessionGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', undefined);
    await app.listen(0, '127.0.0.1');
    const baseUrl = await app.getUrl();
    const send = async (method: string, token: string | null = 'first') => {
      const headers = token ? { authorization: `Bearer ${token}` } : {};
      const response = await fetch(`${baseUrl}${RELOAD}`, { method, headers });
      const body = (await response.json()) as any;
      return { status: response.status, cache: response.headers.get('cache-control'), body };
    };
    const get = (token?: string | null) => send('GET', token);
    const post = (token?: string | null) => send('POST', token);
    return { get, post, query, reloads, spent };
  }

  it.each(['GET', 'POST'])(
    'refuses %s without a session and with an unknown one, before any statement',
    async (method) => {
      const { get, post, query } = await start();
      const send = method === 'GET' ? get : post;
      expect((await send(null)).status).toBe(401);
      expect(await send('nobody')).toMatchObject({ status: 401, body: { code: 'SessionInvalid' } });
      expect(query).not.toHaveBeenCalled();
    },
  );

  it.each(Object.keys(ACCOUNTS))(
    'takes the request of the %s account at once and shows its progress',
    async (token) => {
      const { get, post, query, reloads } = await start();
      const other = Object.keys(ACCOUNTS).find((name) => name !== token);
      const answer = (status: number, requestedAt: string | null, doneAt: string | null) => ({
        status,
        cache: 'no-store',
        body: { requestedAt, doneAt },
      });
      const at = (ms: number) => new Date(NOW + ms).toISOString();
      expect(await get(token)).toEqual(answer(200, null, null));
      expect(await post(token)).toEqual(answer(202, at(0), null));
      // One statement writes the row and wakes the sync service on the channel of the prices; nothing else is asked.
      expect(query).toHaveBeenCalledTimes(2);
      const [sql, params] = query.mock.calls.at(-1)!;
      expect(params).toEqual([ACCOUNTS[token], ASSET_PRICE_RELOAD_CHANNEL]);
      expect(sql).toContain(`pg_advisory_xact_lock(${PRICE_RELOAD_ADVISORY_LOCK}::bigint)`);
      expect(sql).toContain('INSERT INTO "asset_price_reload"');
      expect(sql).toContain('pg_notify($2,');
      // A second request, of another device or after a lost connection, joins the reload that runs: the last one counts.
      jest.setSystemTime(NOW + 1_000);
      expect(await post(token)).toEqual(answer(202, at(1_000), null));
      expect(await get(token)).toEqual(answer(200, at(1_000), null));
      expect(await get(other)).toEqual(answer(200, null, null));
      reloads.get(ACCOUNTS[token])!.done_at = new Date(NOW + 2_000);
      expect(await get(token)).toEqual(answer(200, at(1_000), at(2_000)));
      jest.setSystemTime(NOW + 3_000);
      expect(await post(token)).toEqual(answer(202, at(3_000), null));
    },
  );

  it.each(Object.keys(ACCOUNTS))('answers 429 to the %s account the database refuses, not to others', async (token) => {
    const { get, post, query, spent } = await start();
    const other = Object.keys(ACCOUNTS).find((name) => name !== token);
    const reload = await post(token);
    expect(reload.status).toBe(202);
    spent.add(ACCOUNTS[token]);
    query.mockClear();
    const refused = { status: 429, cache: 'no-store', body: { code: 'PriceReloadRateLimited' } };
    expect(await post(token)).toMatchObject(refused);
    // One statement asks and is refused: nothing else could wake the sync service.
    expect(query).toHaveBeenCalledTimes(1);
    // Following the reload is not limited, and shows the one asked for before.
    expect(await get(token)).toEqual({ ...reload, status: 200 });
    expect((await post(other)).status).toBe(202);
    // The service keeps no count of its own: the account asks again as soon as the database lets it.
    spent.clear();
    expect((await post(token)).status).toBe(202);
  });
});
