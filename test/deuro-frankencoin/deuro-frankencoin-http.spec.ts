import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource, QueryFailedError } from 'typeorm';
import { configureWalletApp } from '../../src/app-setup';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { walletError } from '../../src/common/wallet-error';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletNetworkGuard } from '../../src/config/wallet-network.guard';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { AccountStateStore } from '../../src/deuro-frankencoin/account-state.store';
import { ContractStateStore } from '../../src/deuro-frankencoin/contract-state.store';
import { DeuroFrankencoinController } from '../../src/deuro-frankencoin/deuro-frankencoin.controller';
import { AccountStateDto, ContractStateDto } from '../../src/deuro-frankencoin/deuro-frankencoin.dto';
import { DeuroFrankencoinModule } from '../../src/deuro-frankencoin/deuro-frankencoin.module';
import { DeuroFrankencoinService } from '../../src/deuro-frankencoin/deuro-frankencoin.service';
import { ReloadStore } from '../../src/deuro-frankencoin/reload.store';
import { EXCHANGE_RISKS } from '../../src/deuro-frankencoin/risks';
import { accruedInterest } from '../../src/deuro-frankencoin/savings';
import { pollUntil } from '../support/poll';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';

// The sessions of two accounts. Real sessions of a PRF and of a password account use the routes in
// test/sync/evm/deuro-frankencoin-accounts.http.db-spec.ts.
const ACCOUNTS: Record<string, string> = {
  first: '00000000-0000-4000-8000-0000000000e1',
  second: '00000000-0000-4000-8000-0000000000e2',
};
const BASE = '/v1/wallet/deuro-frankencoin';
const RATES = `${BASE}/savings/rates`;
const ACCOUNT = `${BASE}/account`;
const RELOAD = `${BASE}/reload`;
const ONE = 10n ** 18n;
const quotePath = (query: Record<string, string>) => `${BASE}/exchange/quote?${new URLSearchParams(query)}`;
const PURCHASE = quotePath({ route: 'zchfToFps', amount: (1000n * ONE).toString() });

const NOW = Date.parse('2026-12-31T00:00:30.000Z');
const BLOCK_TIME = new Date(NOW - 20_000);
const seconds = (ms: number) => Math.floor(ms / 1000);

// Ethereum mainnet at block 26744281 (exchange-quote.spec.ts), as the tables hold it.
const EQUITY = {
  equity: '3749470758246899516121859',
  total_supply: '8495386643587633223381',
  height: '26744281',
  block_time: BLOCK_TIME,
};
const savingsRow = (version: string, changes = {}) => ({
  version,
  current_rate_ppm: 70_000,
  next_rate_ppm: 70_000,
  next_change: '1700000000',
  apply_change_fails: false,
  height: '26744281',
  block_time: BLOCK_TIME,
  ...changes,
});
const V2_ROW = savingsRow('v2', {
  current_rate_ppm: 100_000,
  next_rate_ppm: 0,
  next_change: '1786415591',
  apply_change_fails: true,
});
/** The rows of a state read at a block of `ageMs` ago. */
const rowsAged = (ageMs: number) => {
  const block_time = new Date(NOW - ageMs);
  return { equity: [{ ...EQUITY, block_time }], savings: [savingsRow('v3', { block_time })] };
};

type Switches = { evm?: boolean; ethereum?: boolean; feature?: boolean };
type Rows = { equity?: object[]; savings?: object[]; account?: object[] };

const ADDRESS = '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed';
const CHECKSUMMED = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
/** The row of an address that was read at the block of the contract state and holds nothing. */
const accountRow = (changes = {}) => ({
  address: ADDRESS,
  height: '26744281',
  block_time: BLOCK_TIME,
  can_redeem: true,
  holding_duration: '1798650419',
  balances_at: new Date(NOW - 5_000),
  fps: '0',
  wfps: '0',
  fps_since: [],
  are_current: true,
  savings: [],
  ...changes,
});
/** FPS that are held for 5379108 of the 7776000 seconds the contract asks for, as of one address on mainnet. */
const HELD_TOO_SHORT = { fps: '100', can_redeem: false, holding_duration: '5379108' };
const afterBlock = (added: number) => new Date(BLOCK_TIME.getTime() + added * 1000).toISOString();
const DAY = 86_400;
const daysFromNow = (days: number) => new Date(NOW + days * DAY * 1000);
/** FPS received and sent so many days after now. */
const movedAt = (days: number, received: string, sent = '0') => ({ received, sent, at: seconds(NOW) + days * DAY });
/** The address held FPS for 60 of the 90 days when its state was read 40 days ago: since 100 days before now. */
const READ_LONG_AGO = { block_time: daysFromNow(-40), can_redeem: false, holding_duration: String(60 * DAY) };

describe('/v1/wallet/deuro-frankencoin', () => {
  let app: INestApplication | undefined;

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await app?.close();
    app = undefined;
  });

  async function start({ evm = true, ethereum = true, feature = true }: Switches = {}, rows: Rows = {}) {
    const requireAccountId = jest.fn(async (token: string) => {
      if (!ACCOUNTS[token]) {
        throw walletError(401, 'SessionInvalid');
      }
      return ACCOUNTS[token];
    });
    // The reload table by account: every request sets its time and clears the end, and returns no row for an account that
    // has spent its budget, as its statement does (deuro-frankencoin-store.db-spec.ts).
    const reloads = new Map<string, { requested_at: Date; done_at: Date | null }>();
    const spent = new Set<string>();
    // What the database answers the request of an account with, instead of its row.
    const failures = new Map<string, Error>();
    // What the request of an account waits for in the database, as for a lock on its row.
    const locks = new Map<string, Promise<void>>();
    const query = jest.fn(async (sql: string, params: string[] = []) => {
      if (sql.includes('"deuro_frankencoin_reload"')) {
        const [account] = params;
        if (sql.includes('INSERT')) {
          await locks.get(account);
        }
        if (sql.includes('INSERT') && failures.has(account)) {
          throw failures.get(account);
        }
        if (sql.includes('INSERT') && spent.has(account)) {
          return [];
        }
        if (sql.includes('INSERT')) {
          reloads.set(account, { requested_at: new Date(Date.now()), done_at: null });
        }
        return reloads.has(account) ? [reloads.get(account)] : [];
      }
      if (sql.includes('"evm_account_address"')) {
        return rows.account ?? [];
      }
      return sql.includes('"frankencoin_state"')
        ? (rows.equity ?? [EQUITY])
        : (rows.savings ?? [V2_ROW, savingsRow('v3')]);
    });
    const families = new WalletFamilies({ bitcoin: true, spark: true, evm });
    const moduleRef = await Test.createTestingModule({
      controllers: [DeuroFrankencoinController],
      providers: [
        { provide: WalletNetworks, useValue: networksWith({ Ethereum: ethereum }, { families }) },
        { provide: WalletFeatures, useValue: featuresWith({ dEUROFrankencoin: feature }) },
        { provide: SessionAccountService, useValue: { requireAccountId } },
        { provide: DataSource, useValue: { query } },
        AccountStateStore,
        ContractStateStore,
        ReloadStore,
        DeuroFrankencoinService,
        SessionGuard,
        WalletFeatureGuard,
        WalletNetworkGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', undefined);
    await app.listen(0, '127.0.0.1');
    const baseUrl = await app.getUrl();
    const send = async (method: string, path: string, token: string | null = 'first') => {
      const headers = token ? { authorization: `Bearer ${token}` } : {};
      const response = await fetch(`${baseUrl}${path}`, { method, headers });
      const body = (await response.json()) as any;
      const retryAfter = response.headers.get('retry-after');
      const cache = response.headers.get('cache-control');
      return { status: response.status, cache, body, ...(retryAfter === null ? {} : { retryAfter }) };
    };
    const get = (path: string, token?: string | null) => send('GET', path, token);
    const post = (path: string, token?: string | null) => send('POST', path, token);
    return { get, post, query, reloads, spent, failures, locks, requireAccountId };
  }

  it('is a module of the service', () => {
    expect(Reflect.getMetadata('controllers', DeuroFrankencoinModule)).toEqual([DeuroFrankencoinController]);
    // AppModule is loaded only with a database (test/architecture/endpoints-offline.spec.ts has a case per route).
    expect(readFileSync(join(__dirname, '../../src/app.module.ts'), 'utf8')).toMatch(/^ {4}DeuroFrankencoinModule,$/m);
  });

  it.each<[string, Switches, string]>([
    ['the family evm is off', { evm: false }, 'WalletFamilyDisabled'],
    ['the family evm and the feature are off', { evm: false, feature: false }, 'WalletFamilyDisabled'],
    ['the network Ethereum is off', { ethereum: false }, 'WalletNetworkDisabled'],
    ['the feature is off', { feature: false }, 'WalletFeatureDisabled'],
  ])('answers 403 while %s, before the session, the query and the database', async (_case, switches, code) => {
    const { get, post, query, requireAccountId } = await start(switches);
    for (const token of [null, 'not-live', ...Object.keys(ACCOUNTS)]) {
      for (const path of [PURCHASE, quotePath({ route: 'nonsense' }), RATES, ACCOUNT, RELOAD]) {
        expect(await get(path, token)).toMatchObject({ status: 403, cache: 'no-store', body: { code } });
      }
      expect(await post(RELOAD, token)).toMatchObject({ status: 403, cache: 'no-store', body: { code } });
    }
    expect(requireAccountId).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('needs a live session', async () => {
    const { get, post, query } = await start();
    const paths = [PURCHASE, RATES, ACCOUNT, RELOAD];
    for (const send of [...paths.map((path) => get.bind(null, path)), post.bind(null, RELOAD)]) {
      expect(await send(null)).toMatchObject({ status: 401, body: { code: 'SessionRequired' } });
      expect(await send('not-live')).toMatchObject({ status: 401, body: { code: 'SessionInvalid' } });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it.each(Object.keys(ACCOUNTS))('lets the %s account ask for a reload and follow it', async (token) => {
    const { get, post, query, reloads } = await start();
    const other = Object.keys(ACCOUNTS).find((name) => name !== token);
    const answer = (status: number, requestedAt: string | null, doneAt: string | null) => ({
      status,
      cache: 'no-store',
      body: { requestedAt, doneAt },
    });
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    expect(await get(RELOAD, token)).toEqual(answer(200, null, null));
    expect(await post(RELOAD, token)).toEqual(answer(202, at(0), null));
    expect(query.mock.calls.at(-1)[1]).toEqual([ACCOUNTS[token], 'deuro_frankencoin_reload']);
    // A second request, of another device or after a lost connection, joins the reload that runs: the last one counts.
    jest.setSystemTime(NOW + 1_000);
    expect(await post(RELOAD, token)).toEqual(answer(202, at(1_000), null));
    expect(await get(RELOAD, token)).toEqual(answer(200, at(1_000), null));
    expect(await get(RELOAD, other)).toEqual(answer(200, null, null));
    reloads.get(ACCOUNTS[token]).done_at = new Date(NOW + 2_000);
    expect(await get(RELOAD, token)).toEqual(answer(200, at(1_000), at(2_000)));
    jest.setSystemTime(NOW + 3_000);
    expect(await post(RELOAD, token)).toEqual(answer(202, at(3_000), null));
  });

  it.each(Object.keys(ACCOUNTS))('answers 429 to the %s account the database refuses, not to others', async (token) => {
    const { get, post, query, spent } = await start();
    const other = Object.keys(ACCOUNTS).find((name) => name !== token);
    const reload = await post(RELOAD, token);
    expect(reload.status).toBe(202);
    spent.add(ACCOUNTS[token]);
    query.mockClear();
    const refused = { status: 429, cache: 'no-store', body: { code: 'ContractReloadRateLimited' } };
    expect(await post(RELOAD, token)).toMatchObject(refused);
    // One statement asks and is refused: nothing else could wake the sync service.
    expect(query).toHaveBeenCalledTimes(1);
    // Following the reload is not limited, and shows the one asked for before.
    expect(await get(RELOAD, token)).toEqual({ ...reload, status: 200 });
    expect((await post(RELOAD, other)).status).toBe(202);
    // The service keeps no count of its own: the account asks again as soon as the database lets it.
    spent.clear();
    expect((await post(RELOAD, token)).status).toBe(202);
  });

  it.each(Object.keys(ACCOUNTS))('answers 503 with Retry-After while the %s account is locked', async (token) => {
    const { get, post, failures } = await start();
    const account = ACCOUNTS[token];
    const failure = (code: string) => new QueryFailedError('INSERT', [], Object.assign(new Error('refused'), { code }));
    // The code Postgres ends a wait for a lock with that ran past `lock_timeout`, as TypeORM passes it on.
    failures.set(account, failure('55P03'));
    expect(await post(RELOAD, token)).toMatchObject({
      status: 503,
      cache: 'no-store',
      retryAfter: '1',
      body: { code: 'ContractReloadBusy', retryAfter: 1 },
    });
    expect((await get(RELOAD, token)).body).toEqual({ requestedAt: null, doneAt: null });
    // Every other failure of the database stays one.
    failures.set(account, failure('23505'));
    expect((await post(RELOAD, token)).status).toBe(500);
    failures.clear();
    expect((await post(RELOAD, token)).status).toBe(202);
  });

  it.each(Object.keys(ACCOUNTS))('takes one request of the %s account to the database at a time', async (token) => {
    const { post, query, locks } = await start();
    const other = Object.keys(ACCOUNTS).find((name) => name !== token);
    let release: () => void;
    locks.set(ACCOUNTS[token], new Promise((resolve) => (release = resolve)));
    const answers: Awaited<ReturnType<typeof post>>[] = [];
    const requests = Array.from({ length: 30 }, async () => answers.push(await post(RELOAD, token)));
    // All but one are answered while that one waits, so they hold no connection of the pool.
    await pollUntil(() => answers.length === 29);
    for (const answer of answers) {
      expect(answer).toMatchObject({
        status: 503,
        cache: 'no-store',
        retryAfter: '1',
        body: { code: 'ContractReloadBusy', retryAfter: 1 },
      });
    }
    expect((await post(RELOAD, other)).status).toBe(202);
    release();
    await Promise.all(requests);
    expect(answers.at(-1).status).toBe(202);
    expect(query.mock.calls.map(([, params]) => params[0])).toEqual([ACCOUNTS[token], ACCOUNTS[other]]);
    expect((await post(RELOAD, token)).status).toBe(202);
  });

  it.each(Object.keys(ACCOUNTS))('quotes a purchase of FPS to the %s account from one read', async (token) => {
    const { get, query } = await start();
    expect(await get(PURCHASE, token)).toEqual({
      status: 200,
      cache: 'no-store',
      body: {
        route: 'zchfToFps',
        amount: '1000000000000000000000',
        slippageBps: 50,
        quote: {
          expected: '752919581922014451',
          minimum: '749154984012404378',
          fee: '3000000000000000000',
          spotPrice: '1324061251906770474102',
          priceEffectPpm: '3098',
        },
        refusal: null,
        limits: { maxAmount: null, slippageBps: { min: 10, max: 500, default: 50 } },
        risks: EXCHANGE_RISKS.zchfToFps,
        state: { block: 26744281, readAt: BLOCK_TIME.toISOString(), ageSeconds: 20, stale: false },
      },
    });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each(['fpsToZchf', 'wfpsToZchf'])('quotes %s with its limit and the tolerance asked for', async (route) => {
    const { get } = await start();
    const { body } = await get(quotePath({ route, amount: ONE.toString(), slippageBps: '500' }));
    expect(body).toMatchObject({
      slippageBps: 500,
      quote: { expected: '1319934151445070688290', minimum: '1253937443872817153875', fee: '3000000000000000' },
      limits: { maxAmount: '8494386643587633223380' },
    });
    // The limit itself is still quoted, one unit more is not.
    const at = async (amount: bigint) => (await get(quotePath({ route, amount: amount.toString() }))).body.refusal;
    expect(await at(BigInt(body.limits.maxAmount))).toBeNull();
    expect(await at(BigInt(body.limits.maxAmount) + 1n)).toBe('amountTooLarge');
  });

  it.each(['fpsToWfps', 'wfpsToFps'])('quotes %s one to one', async (route) => {
    const { get } = await start();
    const { body } = await get(quotePath({ route, amount: '7' }));
    expect(body.quote).toEqual({ expected: '7', minimum: '7', fee: '0', spotPrice: null, priceEffectPpm: '0' });
    expect(body.limits.maxAmount).toBeNull();
  });

  it('answers a refusal of the contract with its reason and the limits', async () => {
    const { get } = await start({}, { equity: [{ ...EQUITY, equity: '0', total_supply: '0' }] });
    const sale = quotePath({ route: 'fpsToZchf', amount: '1' });
    expect(await get(sale)).toMatchObject({
      status: 200,
      body: { quote: null, refusal: 'reserveTooLow', limits: { maxAmount: '0' } },
    });
    expect((await get(quotePath({ route: 'fpsToZchf', amount: '0' }))).body.refusal).toBe('amountTooSmall');
  });

  it.each<[string, string]>([
    ['ExchangeRouteInvalid', '?amount=1'],
    ['ExchangeRouteInvalid', '?route=deuroToFps&amount=1'],
    ['ExchangeRouteInvalid', '?route=zchfToFps&route=fpsToZchf&amount=1'],
    ...['', '&amount=', '&amount=-1', '&amount=01', '&amount=1.5', '&amount=0x1', '&amount=1&amount=2'].map(
      (amount): [string, string] => ['ExchangeAmountInvalid', `?route=zchfToFps${amount}`],
    ),
    ['ExchangeAmountInvalid', `?route=zchfToFps&amount=${2n ** 256n}`],
    ...['', '9', '501', '050', '50.5', 'x', '50&slippageBps=60'].map((bps): [string, string] => [
      'ExchangeSlippageInvalid',
      `?route=zchfToFps&amount=1&slippageBps=${bps}`,
    ]),
  ])('answers 400 %s for %s, before the database', async (code, query) => {
    const { get, query: read } = await start();
    const refused = { status: 400, cache: 'no-store', body: { code } };
    expect(await get(`${BASE}/exchange/quote${query}`)).toMatchObject(refused);
    expect(read).not.toHaveBeenCalled();
  });

  it('takes the largest amount a contract can be given, and refuses it', async () => {
    const { get } = await start();
    for (const route of ['zchfToFps', 'fpsToZchf']) {
      const { status, body } = await get(quotePath({ route, amount: (2n ** 256n - 1n).toString() }));
      expect([status, body.refusal]).toEqual([200, 'amountTooLarge']);
    }
  });

  it('answers 503 while the state was never read', async () => {
    const { get } = await start({}, { equity: [], savings: [] });
    for (const path of [PURCHASE, RATES]) {
      expect(await get(path)).toMatchObject({ status: 503, body: { code: 'ContractStateNotSynced' } });
    }
  });

  it.each([
    [60_000, { ageSeconds: 60, stale: false }],
    // The clock of the node may be ahead: the age is never negative.
    [-3_000, { ageSeconds: 0, stale: false }],
  ])('quotes from a state that is %i ms old', async (ageMs, state) => {
    const { get } = await start({}, rowsAged(ageMs));
    const { status, body } = await get(PURCHASE);
    expect([status, body.quote.minimum]).toEqual([200, '749154984012404378']);
    expect(body.state).toMatchObject(state);
    expect((await get(RATES)).body.rates[0].state).toMatchObject(state);
  });

  it('answers no quote and no minimum from a state older than 60 seconds, and its rates as stale', async () => {
    const { get } = await start({}, rowsAged(60_001));
    for (const route of ['zchfToFps', 'fpsToZchf', 'wfpsToZchf', 'fpsToWfps', 'wfpsToFps']) {
      const { status, cache, body } = await get(quotePath({ route, amount: ONE.toString() }));
      expect([status, cache, body.code]).toEqual([503, 'no-store', 'ContractStateStale']);
      expect(body).not.toHaveProperty('quote');
    }
    const { status, body } = await get(RATES);
    expect([status, body.rates[0].state]).toMatchObject([200, { ageSeconds: 60, stale: true }]);
  });

  it.each(Object.keys(ACCOUNTS))('answers the rates of both savings contracts to the %s account', async (token) => {
    const { get, query } = await start();
    const state = { block: 26744281, readAt: BLOCK_TIME.toISOString(), ageSeconds: 20, stale: false };
    expect(await get(RATES, token)).toEqual({
      status: 200,
      cache: 'no-store',
      body: {
        rates: [
          {
            version: 'v2',
            ratePpm: 100_000,
            pendingRateChange: { ratePpm: 0, from: '2026-08-11T02:33:11.000Z', state: 'blocked' },
            takesDeposits: false,
            actions: ['withdraw', 'collect'],
            state,
          },
          {
            version: 'v3',
            ratePpm: 70_000,
            pendingRateChange: null,
            takesDeposits: true,
            actions: ['deposit', 'withdraw', 'collect', 'reinvest'],
            state,
          },
        ],
      },
    });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('judges a change to zero at the time of the request, not of the stored block', async () => {
    const change = (at: number) => savingsRow('v3', { next_rate_ppm: 0, next_change: String(at) });
    for (const [at, state, takesDeposits] of [
      // Both lie after the stored block; only the first has come by now.
      [seconds(NOW), 'due', false],
      [seconds(NOW) + 1, 'announced', true],
    ] as const) {
      const { get } = await start({}, { savings: [change(at)] });
      const { body } = await get(RATES);
      expect(body.rates).toMatchObject([{ pendingRateChange: { ratePpm: 0, state }, takesDeposits }]);
      await app.close();
    }
  });

  describe('GET account', () => {
    it.each(Object.keys(ACCOUNTS))('answers the %s account its savings and its shares', async (token) => {
      // A position of each contract on Ethereum mainnet at block 26744502 (deuro-frankencoin-accounts.fixtures.ts).
      const savings = [
        {
          version: 'v3',
          saved: '24998243000000000000',
          accrued: '27687076085544140',
          claimable: '315274547076671068',
          nonCompounding: true,
        },
        {
          version: 'v2',
          saved: '105273873497640008',
          accrued: '4291168183547789',
          claimable: '0',
          nonCompounding: false,
        },
      ];
      const row = accountRow({ savings, ...HELD_TOO_SHORT, wfps: '7' });
      const { get, query } = await start({}, { account: [row] });
      const { status, cache, body } = await get(ACCOUNT, token);
      const state = { block: 26744281, readAt: BLOCK_TIME.toISOString(), ageSeconds: 20, stale: false };
      expect([status, cache]).toEqual([200, 'no-store']);
      expect(body).toEqual({
        address: CHECKSUMMED,
        savings: [
          {
            version: 'v2',
            saved: '105273873497640008',
            interest: '4291168183547789',
            claimableInterest: '0',
            nonCompounding: false,
            rate: {
              version: 'v2',
              ratePpm: 100_000,
              pendingRateChange: { ratePpm: 0, from: '2026-08-11T02:33:11.000Z', state: 'blocked' },
              takesDeposits: false,
              actions: ['withdraw', 'collect'],
              state,
            },
          },
          {
            version: 'v3',
            saved: '24998243000000000000',
            interest: '27687076085544140',
            claimableInterest: '315274547076671068',
            nonCompounding: true,
            rate: {
              version: 'v3',
              ratePpm: 70_000,
              pendingRateChange: null,
              takesDeposits: true,
              actions: ['deposit', 'withdraw', 'collect', 'reinvest'],
              state,
            },
          },
        ],
        shares: {
          fps: '100',
          wfps: '7',
          balancesReadAt: new Date(NOW - 5_000).toISOString(),
          balancesCurrent: true,
          redeemable: false,
          redeemableFrom: afterBlock(7_776_000 - 5_379_108),
        },
        state,
      });
      // What the contract answered is what its pinned arithmetic gives at that block.
      for (const [index, ticks, currentTicks] of [
        [0, 4331950800000n, 5617419600000n],
        [1, 2034723120000n, 2069651160000n],
      ] as const) {
        const { saved, interest } = body.savings[index];
        const pinned = accruedInterest({ saved: BigInt(saved), ticks }, currentTicks, 82144488975368048719314n);
        expect(pinned).toEqual({ interest: BigInt(interest), uncovered: 0n });
      }
      expect(body.savings.map(({ rate }: { rate: object }) => rate)).toEqual((await get(RATES, token)).body.rates);
      expect(query.mock.calls[0][1]).toEqual([ACCOUNTS[token]]);
      // One read of the account, one of the rates, and that of the comparison above.
      expect(query).toHaveBeenCalledTimes(3);
    });

    it('answers both contracts with zero to an address without a position', async () => {
      const { get } = await start({}, { account: [accountRow()] });
      const { body } = await get(ACCOUNT);
      const none = { saved: '0', interest: '0', claimableInterest: '0', nonCompounding: false };
      expect(body.savings).toMatchObject([
        { version: 'v2', ...none },
        { version: 'v3', ...none },
      ]);
      // The contract says that an address without FPS can redeem; there is nothing to redeem.
      expect(body.shares).toMatchObject({ fps: '0', wfps: '0', redeemable: false, redeemableFrom: null });
    });

    it('answers nulls and no error without an EVM address, and before the address was read', async () => {
      const nothing = { savings: null as null, shares: null as null, state: null as null };
      const unread = {
        height: null as null,
        block_time: null as null,
        can_redeem: null as null,
        holding_duration: null as null,
      };
      for (const [account, address] of [
        [[], null],
        [[accountRow(unread)], CHECKSUMMED],
      ] as const) {
        const { get } = await start({}, { account: [...account] });
        expect(await get(ACCOUNT)).toEqual({ status: 200, cache: 'no-store', body: { address, ...nothing } });
        await app.close();
      }
    });

    it('answers the positions without a rate while the rates were never read', async () => {
      const { get } = await start({}, { account: [accountRow()], savings: [] });
      const { status, body } = await get(ACCOUNT);
      expect([status, body.savings.map(({ rate }: { rate: null }) => rate)]).toEqual([200, [null, null]]);
    });

    it.each([
      [60_000, { ageSeconds: 60, stale: false }],
      [60_001, { ageSeconds: 60, stale: true }],
    ])('answers a state that is %i ms old by the age rule of the quote', async (ageMs, state) => {
      const row = accountRow({ block_time: new Date(NOW - ageMs), fps: '1' });
      const { get } = await start({}, { account: [row] });
      const { status, body } = await get(ACCOUNT);
      expect([status, body.state]).toMatchObject([200, { block: 26744281, ...state }]);
      expect(body.shares).toMatchObject({ redeemable: true, redeemableFrom: null });
    });

    it.each<[string, object, object]>([
      ['the FPS it held', { fps: '100' }, { fps: '100', redeemable: null, redeemableFrom: null }],
      ['no FPS', {}, { fps: '0', redeemable: false, redeemableFrom: null }],
    ])('names no block once a reorg took it back, nor the redemption of %s', async (_case, changes, shares) => {
      const { get } = await start({}, { account: [accountRow({ height: '0', ...changes })] });
      const { body } = await get(ACCOUNT);
      expect(body.state).toEqual({ block: null, readAt: BLOCK_TIME.toISOString(), ageSeconds: 20, stale: false });
      expect(body.shares).toMatchObject(shares);
    });

    it('says nothing of the redemption while the balance was not read', async () => {
      const unread: object = { fps: null, wfps: null, balances_at: null, fps_since: null, are_current: false };
      const { get } = await start({}, { account: [accountRow(unread)] });
      expect((await get(ACCOUNT)).body.shares).toEqual({
        fps: null,
        wfps: null,
        balancesReadAt: null,
        balancesCurrent: false,
        redeemable: null,
        redeemableFrom: null,
      });
    });

    it.each<[string, object, boolean, number | null]>([
      // The state still says what the contract says of an address without FPS.
      ['the first FPS received', { fps: '100', fps_since: [movedAt(0, '100')] }, false, 90],
      // The old half is held since 100 days before now, the new one since now. On the time of the state it would be 20.
      ['as many again received', { ...READ_LONG_AGO, fps: '200', fps_since: [movedAt(0, '100')] }, false, 40],
      [
        'as many again received a while ago',
        { ...READ_LONG_AGO, fps: '200', fps_since: [movedAt(-30, '100')] },
        false,
        25,
      ],
      ['a few more received after years', { fps: '100', fps_since: [movedAt(0, '1')] }, true, null],
      ['all FPS sent', { fps: '0', fps_since: [movedAt(0, '0', '300')] }, false, null],
      // 90 days after the state these would have been due 50 days from now.
      [
        'the first FPS received long after the state',
        { block_time: daysFromNow(-40), fps: '1', fps_since: [movedAt(-1, '1')] },
        false,
        89,
      ],
      // Held for 200 days, then averaged with as many new ones to 100 days: sending half of them changes nothing of it.
      [
        'as many received as sent after it',
        {
          block_time: daysFromNow(-1),
          holding_duration: String(199 * DAY),
          fps: '100',
          fps_since: [movedAt(0, '100'), { ...movedAt(0, '0', '100'), at: seconds(NOW) + 12 }],
        },
        true,
        null,
      ],
      // The other way round all of the old ones are gone first.
      [
        'as many received as sent before it',
        {
          block_time: daysFromNow(-2),
          holding_duration: String(198 * DAY),
          fps: '100',
          fps_since: [movedAt(-1, '0', '100'), movedAt(0, '100')],
        },
        false,
        90,
      ],
      // The time has come, but the contract was not asked since: no time in the past, and not redeemable by time alone.
      ['nothing', { ...READ_LONG_AGO, fps: '100' }, false, null],
      [
        'FPS received so long ago that the time has passed',
        { ...READ_LONG_AGO, block_time: daysFromNow(-300), fps: '200', fps_since: [movedAt(-290, '100')] },
        false,
        null,
      ],
    ])('counts %s since the state as the contract does', async (_case, changes, redeemable, days) => {
      const { get } = await start({}, { account: [accountRow(changes)] });
      const redeemableFrom = days === null ? null : daysFromNow(days).toISOString();
      expect((await get(ACCOUNT)).body.shares).toMatchObject({ redeemable, redeemableFrom });
    });

    it('withholds the redemption while the transfers since the state are not all known', async () => {
      const shares = async (fps: string) => {
        const { get } = await start({}, { account: [accountRow({ fps, fps_since: null })] });
        const { body } = await get(ACCOUNT);
        await app.close();
        return body.shares;
      };
      expect(await shares('100')).toMatchObject({ fps: '100', redeemable: null, redeemableFrom: null });
      // Without any there is nothing to redeem, whatever happened before.
      expect(await shares('0')).toMatchObject({ fps: '0', redeemable: false, redeemableFrom: null });
    });

    it('describes its own rule of a stale state, not that of a quote', () => {
      const described = (dto: new () => object) =>
        Reflect.getMetadata('swagger/apiModelProperties', dto.prototype, 'stale').description as string;
      expect(described(ContractStateDto)).toContain('a quote is refused');
      expect(described(AccountStateDto)).toContain('its values are still answered');
      expect(described(AccountStateDto)).not.toContain('quote');
    });
  });
});
