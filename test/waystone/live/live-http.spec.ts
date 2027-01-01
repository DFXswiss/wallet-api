import { createHash } from 'node:crypto';
import { INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { configureWalletApp } from '../../../src/app-setup';
import { SessionAccountService } from '../../../src/auth/session-account.service';
import { SessionGuard } from '../../../src/auth/session.guard';
import { walletError } from '../../../src/common/wallet-error';
import { WalletFeatureGuard } from '../../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../../src/config/wallet-features';
import { WaystoneLiveController } from '../../../src/waystone/live/live.controller';
import { WaystoneLiveService } from '../../../src/waystone/live/live.service';
import { WaystoneRegtestController } from '../../../src/waystone/waystone-regtest.controller';
import { WAYSTONE_LIVE_WRITES_PER_HOUR, WaystoneRegtestLimiter } from '../../../src/waystone/waystone-regtest.limiter';
import { WaystoneRegtestModule } from '../../../src/waystone/waystone-regtest.module';
import { NetworkGuard } from '../../architecture/network-guard';
import { featuresWith } from '../../wallet-features.fixtures';
import { WalletNetworks } from '../../../src/config/wallet-networks';
import { allNetworksOn, networksWith } from '../../wallet-networks.fixtures';

// Two accounts that differ only in the factor that unlocks their secrets on the device: the live routes need no key of
// the account, so both get exactly the same (CONTRIBUTING.md, "Password accounts are equal to PRF accounts").
const ACCOUNTS: Record<string, string> = {
  'prf-token': '00000000-0000-4000-8000-0000000000d1',
  'password-token': '00000000-0000-4000-8000-0000000000d2',
};
const NODE_ENV = { WAYSTONE_REGTEST_NODE_RPC_PORT: '18443', WAYSTONE_REGTEST_NODE_COOKIE_PATH: '/node/.cookie' };
const BASE = '/v1/wallet/waystone/regtest/live';
// The gate of the welcome grant the controller hands to the service (README.md, "Welcome grant").
const GRANT_ON = { stable: true, grant: true };
const GRANT_OFF = { stable: false, grant: false };

type Route = { name: string; method: 'GET' | 'POST'; path: string; body?: unknown; needsNode: boolean };
const KEY_TYPE = 'secp256k1+secp521r1+shrincs';
const ROUTES: Route[] = [
  {
    name: 'address',
    method: 'POST',
    path: `${BASE}/address`,
    body: { rulesVersion: 3, keyType: KEY_TYPE, publicKey: 'aa', address: 'bcrt1z' },
    needsNode: true,
  },
  { name: 'faucet', method: 'POST', path: `${BASE}/faucet`, body: {}, needsNode: true },
  { name: 'account', method: 'GET', path: `${BASE}/account`, needsNode: false },
  {
    name: 'prepare',
    method: 'POST',
    path: `${BASE}/prepare`,
    body: { rulesVersion: 3, destination: 'bcrt1z', amountSats: 1000 },
    needsNode: true,
  },
  { name: 'submit', method: 'POST', path: `${BASE}/submit`, body: { prepareId: 'p', signedTx: '02' }, needsNode: true },
];

// Every outbound connection of this process is blocked and recorded (test/architecture/network-guard.ts).
const guard = new NetworkGuard();
beforeAll(() => guard.install());
afterAll(() => guard.uninstall());

function serviceMock(node: 'ok' | 'unavailable') {
  return {
    nodeState: jest.fn(async () => ({ status: node, height: node === 'ok' ? 7 : null })),
    registerAddress: jest.fn(async (_account: string, dto: { address: string; keyType: string }) => ({
      address: dto.address,
      scriptPubKey: '5220',
      keyType: dto.keyType,
    })),
    requestFaucet: jest.fn(async () => ({ requestId: 'r1', status: 'queued' })),
    account: jest.fn(async (_account: string, explorerUrl: string | null) => ({ address: null, explorerUrl })),
    prepare: jest.fn(async () => ({ prepareId: 'p1' })),
    submit: jest.fn(async () => ({ paymentId: 'pay1', txid: 'tx', status: 'queued' })),
  };
}

async function start(options: {
  enabled?: boolean;
  networks?: WalletNetworks;
  grant?: boolean;
  environment?: string;
  env?: Record<string, string>;
  node?: 'ok' | 'unavailable';
}) {
  const env: Record<string, string> = { ENVIRONMENT: options.environment ?? 'loc', ...(options.env ?? NODE_ENV) };
  const service = serviceMock(options.node ?? 'ok');
  const accounts = {
    requireAccountId: jest.fn(async (token: string) => {
      if (!ACCOUNTS[token]) {
        throw walletError(401, 'SessionInvalid');
      }
      return ACCOUNTS[token];
    }),
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [WaystoneLiveController],
    providers: [
      { provide: WalletNetworks, useValue: options.networks ?? allNetworksOn() },
      {
        provide: WalletFeatures,
        useValue: featuresWith({
          waystoneRegtest: options.enabled ?? true,
          waystoneWelcomeGrant: options.grant ?? true,
        }),
      },
      { provide: SessionAccountService, useValue: accounts },
      { provide: ConfigService, useValue: { get: (key: string) => env[key] } },
      { provide: WaystoneLiveService, useValue: service },
      WaystoneRegtestLimiter,
      SessionGuard,
      WalletFeatureGuard,
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication({ bodyParser: false, logger: false });
  configureWalletApp(app, 'loc', undefined);
  await app.listen(0, '127.0.0.1');
  const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  guard.allow({ host: '127.0.0.1', port: new URL(baseUrl).port });
  return { app, service, accounts, baseUrl, limiter: app.get(WaystoneRegtestLimiter) };
}

async function call(
  baseUrl: string,
  route: { method: string; path: string; body?: unknown },
  token: string | null = 'prf-token',
  body = route.body,
) {
  const response = await fetch(`${baseUrl}${route.path}`, {
    method: route.method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: route.method === 'GET' ? undefined : JSON.stringify(body),
  });
  const answer = (await response.json()) as any;
  // Every refusal of every test here carries the HTTP status of the answer in its body as well.
  if (response.status !== 200) {
    expect([route.path, answer.statusCode]).toEqual([route.path, response.status]);
  }
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    retryAfter: response.headers.get('retry-after'),
    body: answer,
  };
}

describe('/v1/wallet/waystone/regtest/live (feature waystoneRegtest)', () => {
  afterEach(() => {
    expect(guard.take()).toEqual([]);
    jest.restoreAllMocks();
  });

  it('is a controller of the Waystone module', () => {
    expect(Reflect.getMetadata('controllers', WaystoneRegtestModule)).toEqual([
      WaystoneRegtestController,
      WaystoneLiveController,
    ]);
  });

  it('answers 403 WalletFeatureDisabled on every route while the feature is off, before the session', async () => {
    const { app, service, accounts, baseUrl } = await start({ enabled: false });
    try {
      for (const route of ROUTES) {
        for (const token of [null, 'prf-token']) {
          const answer = await call(baseUrl, route, token);
          expect([route.name, answer.status, answer.body.code, answer.cache]).toEqual([
            route.name,
            403,
            'WalletFeatureDisabled',
            'no-store',
          ]);
        }
      }
      expect(accounts.requireAccountId).not.toHaveBeenCalled();
      expect(service.nodeState).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('needs a live session on every route', async () => {
    const { app, baseUrl } = await start({});
    try {
      for (const route of ROUTES) {
        expect((await call(baseUrl, route, null)).body.code).toBe('SessionRequired');
        expect((await call(baseUrl, route, 'not-live')).body.code).toBe('SessionInvalid');
      }
    } finally {
      await app.close();
    }
  });

  it.each([
    ['address', { rulesVersion: 3, keyType: 1, publicKey: 'aa', address: 'x' }],
    ['address', { rulesVersion: 3, keyType: KEY_TYPE, publicKey: 'aa' }],
    ['prepare', { destination: 'x', amountSats: '1000' }],
    ['prepare', { destination: 5, amountSats: 1000 }],
    ['prepare', { destination: 'x', amountSats: 1000.5 }],
    ['submit', { prepareId: 'p' }],
    ['submit', { prepareId: 1, signedTx: '02' }],
  ])('answers 400 BadRequest for wrong JSON types of %s (%j), before the budget', async (name, body) => {
    const { app, baseUrl, limiter } = await start({});
    const take = jest.spyOn(limiter, 'take');
    try {
      const route = ROUTES.find((entry) => entry.name === name) as Route;
      const answer = await call(baseUrl, route, 'prf-token', body);
      expect([answer.status, answer.body.code]).toEqual([400, 'BadRequest']);
      expect(take).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('answers 429 WaystoneRateLimited with Retry-After once the writes of the account are used up; reads have their own', async () => {
    const { app, baseUrl, limiter, service } = await start({});
    try {
      for (let n = 0; n < WAYSTONE_LIVE_WRITES_PER_HOUR; n++) {
        limiter.take('liveWrite', ACCOUNTS['prf-token']);
      }
      for (const route of ROUTES.filter((entry) => entry.method === 'POST')) {
        const answer = await call(baseUrl, route);
        expect([answer.status, answer.body.code]).toEqual([429, 'WaystoneRateLimited']);
        // The same whole seconds in the wallet error body and the header.
        expect(Number.isSafeInteger(answer.body.retryAfter) && answer.body.retryAfter > 0).toBe(true);
        expect(answer.retryAfter).toBe(String(answer.body.retryAfter));
      }
      // Answers within the budget carry no wait, in neither place.
      for (const unthrottled of [await call(baseUrl, ROUTES[2]), await call(baseUrl, ROUTES[1], 'password-token')]) {
        expect([unthrottled.status, unthrottled.retryAfter, 'retryAfter' in unthrottled.body]).toEqual([
          200,
          null,
          false,
        ]);
      }
      expect(service.requestFaucet).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it.each(Object.keys(ACCOUNTS))(
    'gives a %s account without write budget the same retryAfter in the body and the header on every write',
    async (token) => {
      const { app, baseUrl, limiter, service } = await start({});
      try {
        for (let n = 0; n < WAYSTONE_LIVE_WRITES_PER_HOUR; n++) {
          limiter.take('liveWrite', ACCOUNTS[token]);
        }
        for (const route of ROUTES.filter((entry) => entry.method === 'POST')) {
          const answer = await call(baseUrl, route, token);
          expect([route.name, answer.status, answer.body.code]).toEqual([route.name, 429, 'WaystoneRateLimited']);
          expect(Number.isSafeInteger(answer.body.retryAfter) && answer.body.retryAfter > 0).toBe(true);
          expect(answer.retryAfter).toBe(String(answer.body.retryAfter));
        }
        expect(service.requestFaucet).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );

  it('answers 403 WaystoneRegtestUnavailable in an unknown environment, after the budget, before the node', async () => {
    const { app, baseUrl, limiter, service } = await start({ environment: 'staging' });
    const take = jest.spyOn(limiter, 'take');
    try {
      for (const route of ROUTES) {
        const answer = await call(baseUrl, route);
        expect([route.name, answer.status, answer.body.code]).toEqual([route.name, 403, 'WaystoneRegtestUnavailable']);
      }
      expect(take).toHaveBeenCalledTimes(ROUTES.length);
      expect(service.nodeState).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([
    ['without a node', {}],
    ['without the cookie path', { WAYSTONE_REGTEST_NODE_RPC_PORT: '18443' }],
    ['with a port that is no number', { ...NODE_ENV, WAYSTONE_REGTEST_NODE_RPC_PORT: 'x' }],
  ])('answers 503 WaystoneNodeUnavailable on every route %s', async (_case, env) => {
    const { app, baseUrl, service } = await start({ env });
    try {
      for (const route of ROUTES) {
        const answer = await call(baseUrl, route);
        expect([route.name, answer.status, answer.body.code, answer.cache]).toEqual([
          route.name,
          503,
          'WaystoneNodeUnavailable',
          'no-store',
        ]);
      }
      expect(service.nodeState).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('answers 503 WaystoneNodeUnavailable while the node is unavailable, but the account with the node state', async () => {
    const { app, baseUrl, service } = await start({ node: 'unavailable' });
    try {
      for (const route of ROUTES.filter((entry) => entry.needsNode)) {
        const answer = await call(baseUrl, route);
        expect([route.name, answer.status, answer.body.code]).toEqual([route.name, 503, 'WaystoneNodeUnavailable']);
      }
      expect((await call(baseUrl, ROUTES[2])).status).toBe(200);
      expect(service.registerAddress).not.toHaveBeenCalled();
      expect(service.requestFaucet).not.toHaveBeenCalled();
      expect(service.prepare).not.toHaveBeenCalled();
      expect(service.submit).not.toHaveBeenCalled();
      expect(service.account).toHaveBeenCalledWith(ACCOUNTS['prf-token'], null, 'isolated', GRANT_OFF);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['address', 'registerAddress', 400, 'WaystoneAddressMismatch'],
    ['address', 'registerAddress', 409, 'WaystoneStableAddressLocked'],
    ['faucet', 'requestFaucet', 409, 'WaystoneAddressMissing'],
    ['faucet', 'requestFaucet', 429, 'WaystoneFaucetLimited'],
    ['prepare', 'prepare', 400, 'WaystoneDestinationInvalid'],
    ['prepare', 'prepare', 409, 'WaystoneUtxoLocked'],
    ['prepare', 'prepare', 422, 'WaystoneInsufficientFunds'],
    ['prepare', 'prepare', 503, 'WaystoneNodeUnavailable'],
    ['submit', 'submit', 400, 'WaystoneWitnessInvalid'],
    ['submit', 'submit', 403, 'TransactionConfirmationRequired'],
    ['submit', 'submit', 404, 'WaystonePrepareNotFound'],
    ['submit', 'submit', 409, 'WaystonePrepareStale'],
    ['submit', 'submit', 410, 'WaystonePrepareExpired'],
    ['submit', 'submit', 429, 'WaystoneRateLimited'],
  ] as const)(
    'answers a refusal of the service on %s (%s) with %i in the status and the body: %s',
    async (name, method, status, code) => {
      const { app, baseUrl, service } = await start({});
      const wait = status === 429 ? { retryAfter: 1 } : {};
      service[method].mockRejectedValue(walletError(status, code, wait));
      try {
        const answer = await call(baseUrl, ROUTES.find((entry) => entry.name === name) as Route);
        expect([answer.status, answer.body.statusCode, answer.body.code]).toEqual([status, status, code]);
        expect(answer.retryAfter).toBe(status === 429 ? '1' : null);
      } finally {
        await app.close();
      }
    },
  );

  it('answers an unexpected error of the service with 500 in the status and the body', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { app, baseUrl, service } = await start({});
    service.prepare.mockRejectedValue(new Error('connection lost'));
    try {
      const answer = await call(baseUrl, ROUTES[3]);
      expect([answer.status, answer.body.statusCode]).toEqual([500, 500]);
      expect(JSON.stringify(answer.body)).not.toContain('connection lost');
    } finally {
      await app.close();
    }
  });

  // An app of an earlier rules generation sends no version (docs/waystone-rules.md, "The contract of the live path").
  describe.each([
    ['without a rules version', undefined],
    ['with the version of the earlier generation', 2],
    ['with a version that is no number', '3'],
    ['with a later version', 4],
  ])('a request %s', (_case, rulesVersion) => {
    it.each(['address', 'prepare'])('answers 503 WaystoneNodeUnavailable for %s and changes nothing', async (name) => {
      const { app, baseUrl, service } = await start({});
      try {
        const route = ROUTES.find((entry) => entry.name === name) as Route;
        for (const token of Object.keys(ACCOUNTS)) {
          const answer = await call(baseUrl, route, token, { ...(route.body as object), rulesVersion });
          expect([answer.status, answer.body.code, answer.cache]).toEqual([503, 'WaystoneNodeUnavailable', 'no-store']);
        }
        expect(service.registerAddress).not.toHaveBeenCalled();
        expect(service.prepare).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });
  });

  it.each(Object.keys(ACCOUNTS))('hands every route of a %s account to the service, never cached', async (token) => {
    const { app, baseUrl, service } = await start({
      env: { ...NODE_ENV, WAYSTONE_REGTEST_EXPLORER_URL: 'http://127.0.0.1:3002/' },
    });
    const account = ACCOUNTS[token];
    try {
      const answers = [];
      for (const route of ROUTES) {
        const answer = await call(baseUrl, route, token);
        expect([route.name, answer.status, answer.cache]).toEqual([route.name, 200, 'no-store']);
        answers.push(answer.body);
      }
      expect(answers).toEqual([
        { address: 'bcrt1z', scriptPubKey: '5220', keyType: KEY_TYPE },
        { requestId: 'r1', status: 'queued' },
        { address: null, explorerUrl: 'http://127.0.0.1:3002/' },
        { prepareId: 'p1' },
        { paymentId: 'pay1', txid: 'tx', status: 'queued' },
      ]);
      expect(service.registerAddress).toHaveBeenCalledWith(account, ROUTES[0].body, GRANT_OFF);
      expect(service.requestFaucet).toHaveBeenCalledWith(account);
      expect(service.account).toHaveBeenCalledWith(account, 'http://127.0.0.1:3002/', 'isolated', GRANT_OFF);
      expect(service.prepare).toHaveBeenCalledWith(account, ROUTES[3].body);
      // The session key (SHA-256 of the token) binds the transaction confirmation of a stable payment to the session.
      expect(service.submit).toHaveBeenCalledWith(
        account,
        ROUTES[4].body,
        createHash('sha256').update(token).digest('hex'),
        GRANT_OFF,
      );
    } finally {
      await app.close();
    }
  });

  it('ignores an explorer URL of another form and logs it', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { app, baseUrl, service } = await start({
      env: { ...NODE_ENV, WAYSTONE_REGTEST_EXPLORER_URL: 'http://explorer.example/' },
    });
    try {
      expect(warn).toHaveBeenCalledWith(
        'WAYSTONE_REGTEST_EXPLORER_URL ignored: only http://127.0.0.1:<port>/ is accepted',
      );
      expect((await call(baseUrl, ROUTES[2])).body).toEqual({ address: null, explorerUrl: null });
      expect(service.account).toHaveBeenCalledWith(ACCOUNTS['prf-token'], null, 'isolated', GRANT_OFF);
    } finally {
      await app.close();
    }
  });
});

describe('/v1/wallet/waystone/regtest/live in the shared mode (WAYSTONE_REGTEST_MODE=shared)', () => {
  // wallet-api needs only the mode: it never talks to the node or the submission queue.
  const SHARED_ENV = { WAYSTONE_REGTEST_MODE: 'shared', WAYSTONE_REGTEST_EXPLORER_URL: 'https://waystone.info/' };

  afterEach(() => {
    expect(guard.take()).toEqual([]);
    jest.restoreAllMocks();
  });

  it.each(Object.keys(ACCOUNTS))(
    'hands every route but the faucet of a %s account to the service, with the shared explorer',
    async (token) => {
      const { app, baseUrl, service } = await start({ environment: 'dev', env: SHARED_ENV });
      const account = ACCOUNTS[token];
      try {
        const statuses = [];
        for (const route of ROUTES) {
          const answer = await call(baseUrl, route, token);
          statuses.push([route.name, answer.status, answer.body.code, answer.cache]);
        }
        expect(statuses).toEqual([
          ['address', 200, undefined, 'no-store'],
          ['faucet', 403, 'WaystoneFaucetUnavailable', 'no-store'],
          ['account', 200, undefined, 'no-store'],
          ['prepare', 200, undefined, 'no-store'],
          ['submit', 200, undefined, 'no-store'],
        ]);
        expect(service.requestFaucet).not.toHaveBeenCalled();
        expect(service.account).toHaveBeenCalledWith(account, 'https://waystone.info/', 'shared', GRANT_ON);
        expect(service.registerAddress).toHaveBeenCalledWith(account, ROUTES[0].body, GRANT_ON);
        expect(service.prepare).toHaveBeenCalledWith(account, ROUTES[3].body);
        // Submit gets the gate as well: the shared mode takes only prepares of the current key (README.md, "The key").
        expect((service.submit.mock.calls[0] as unknown[])[3]).toEqual(GRANT_ON);
      } finally {
        await app.close();
      }
    },
  );

  it('opens the gate of the welcome grant only with its switch, in the shared mode, on every environment', async () => {
    const cases: [string, { grant?: boolean; environment: string; env: Record<string, string> }, object][] = [
      ['dev, shared, switch on', { environment: 'dev', env: SHARED_ENV }, GRANT_ON],
      ['loc, shared, switch on', { environment: 'loc', env: SHARED_ENV }, GRANT_ON],
      ['stg, shared, switch on', { environment: 'stg', env: SHARED_ENV }, GRANT_ON],
      ['prd, shared, switch on', { environment: 'prd', env: SHARED_ENV }, GRANT_ON],
      [
        'dev, shared, switch off',
        { grant: false, environment: 'dev', env: SHARED_ENV },
        { stable: true, grant: false },
      ],
      ['loc, isolated, switch on', { environment: 'loc', env: NODE_ENV }, GRANT_OFF],
      ['dev, isolated', { environment: 'dev', env: { ...NODE_ENV, WAYSTONE_REGTEST_MODE: 'isolated' } }, GRANT_OFF],
    ];
    for (const [name, options, gate] of cases) {
      const { app, baseUrl, service } = await start(options);
      try {
        const body = { ...(ROUTES[0].body as object), stableAddress: true };
        expect([name, (await call(baseUrl, ROUTES[0], 'password-token', body)).status]).toEqual([name, 200]);
        expect(service.registerAddress).toHaveBeenCalledWith(ACCOUNTS['password-token'], body, gate);
        await call(baseUrl, ROUTES[2]);
        expect((service.account.mock.calls[0] as unknown[])[3]).toEqual(gate);
      } finally {
        await app.close();
      }
    }
  });

  it.each([['yes'], [1], ['true']])(
    'answers 400 BadRequest for a stableAddress that is no boolean (%j), before the budget',
    async (stableAddress) => {
      const { app, baseUrl, limiter, service } = await start({ environment: 'dev', env: SHARED_ENV });
      const take = jest.spyOn(limiter, 'take');
      try {
        const answer = await call(baseUrl, ROUTES[0], 'prf-token', { ...(ROUTES[0].body as object), stableAddress });
        expect([answer.status, answer.body.code]).toEqual([400, 'BadRequest']);
        expect(take).not.toHaveBeenCalled();
        expect(service.registerAddress).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );

  it('refuses the faucet without looking at the node, after the budget and the regtest check', async () => {
    const { app, baseUrl, service, limiter } = await start({
      environment: 'loc',
      env: SHARED_ENV,
      node: 'unavailable',
    });
    try {
      const answer = await call(baseUrl, ROUTES[1]);
      expect([answer.status, answer.body.code]).toEqual([403, 'WaystoneFaucetUnavailable']);
      expect(service.nodeState).not.toHaveBeenCalled();
      for (let n = 0; n < WAYSTONE_LIVE_WRITES_PER_HOUR; n++) {
        limiter.take('liveWrite', ACCOUNTS['prf-token']);
      }
      expect((await call(baseUrl, ROUTES[1])).body.code).toBe('WaystoneRateLimited');
    } finally {
      await app.close();
    }
    const unknown = await start({ environment: 'staging', env: SHARED_ENV });
    try {
      expect((await call(unknown.baseUrl, ROUTES[1])).body.code).toBe('WaystoneRegtestUnavailable');
    } finally {
      await unknown.app.close();
    }
  });

  it.each(['stg', 'prd'])(
    'never runs the isolated mode on %s, also with its node configured: 503 WaystoneNodeUnavailable on every route',
    async (environment) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const env = { ...NODE_ENV, WAYSTONE_REGTEST_MODE: 'isolated' };
      const { app, baseUrl, service } = await start({ environment, env });
      try {
        expect(warn).toHaveBeenCalledWith(
          'the isolated Waystone mode does not run in this environment; the live path is off',
        );
        for (const route of ROUTES) {
          const answer = await call(baseUrl, route);
          expect([route.name, answer.status, answer.body.code]).toEqual([route.name, 503, 'WaystoneNodeUnavailable']);
        }
        expect(service.nodeState).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );

  // The node, the queue or their link is away: nothing is prepared, signed for or queued, and only the account answers.
  it.each(['stg', 'prd'])('answers 503 for every write on %s while the shared node is away', async (environment) => {
    const { app, baseUrl, service } = await start({ environment, env: SHARED_ENV, node: 'unavailable' });
    try {
      for (const route of ROUTES.filter((entry) => entry.name !== 'faucet')) {
        const answer = await call(baseUrl, route);
        expect([route.name, answer.status, answer.body.code]).toEqual(
          route.needsNode ? [route.name, 503, 'WaystoneNodeUnavailable'] : [route.name, 200, undefined],
        );
      }
      expect(service.registerAddress).not.toHaveBeenCalled();
      expect(service.prepare).not.toHaveBeenCalled();
      expect(service.submit).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each(['dev', 'stg', 'prd'])(
    'is off on %s while the mode is not set, also with a node, and says why',
    async (environment) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { app, baseUrl, service } = await start({ environment, env: NODE_ENV });
      try {
        expect(warn).toHaveBeenCalledWith(
          'WAYSTONE_REGTEST_MODE is not set: outside loc it must be isolated or shared; the live path is off',
        );
        for (const route of ROUTES) {
          expect((await call(baseUrl, route)).body.code).toBe('WaystoneNodeUnavailable');
        }
        expect(service.nodeState).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );

  it('turns the path off for an unknown mode, and logs a wrong explorer URL of the shared mode', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const unknown = await start({ env: { ...NODE_ENV, WAYSTONE_REGTEST_MODE: 'public' } });
    try {
      expect(warn).toHaveBeenCalledWith(
        'WAYSTONE_REGTEST_MODE ignored: only isolated or shared is accepted; the live path is off',
      );
      for (const route of ROUTES) {
        expect((await call(unknown.baseUrl, route)).body.code).toBe('WaystoneNodeUnavailable');
      }
    } finally {
      await unknown.app.close();
    }
    const wrong = await start({
      environment: 'dev',
      env: { WAYSTONE_REGTEST_MODE: 'shared', WAYSTONE_REGTEST_EXPLORER_URL: 'http://127.0.0.1:3002/' },
    });
    try {
      expect(warn).toHaveBeenCalledWith(
        'WAYSTONE_REGTEST_EXPLORER_URL ignored: only https://waystone.info/ is accepted in the shared mode',
      );
      await call(wrong.baseUrl, ROUTES[2]);
      expect(wrong.service.account).toHaveBeenCalledWith(ACCOUNTS['prf-token'], null, 'shared', GRANT_ON);
    } finally {
      await wrong.app.close();
    }
  });

  // The network Waystone (README.md, "Wallet networks"): its own switch, apart from BitcoinRegtest.
  it('refuses the stable address and every live route while the network Waystone is switched off', async () => {
    const { app, baseUrl, service } = await start({ networks: networksWith({ Waystone: false }) });
    try {
      for (const route of ROUTES) {
        const body = route === ROUTES[0] ? { ...(route.body as object), stableAddress: true } : route.body;
        const answer = await call(baseUrl, route, 'prf-token', body);
        expect([route.path, answer.status, answer.body.code]).toEqual([route.path, 403, 'WalletNetworkDisabled']);
      }
      expect(service.registerAddress).not.toHaveBeenCalled();
      expect(service.account).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('keeps the stable address of an account of the shared mode while BitcoinRegtest is switched off', async () => {
    const { app, baseUrl, service } = await start({
      environment: 'dev',
      env: SHARED_ENV,
      networks: networksWith({ BitcoinRegtest: false, BitcoinMutinynet: false, BitcoinTestnet4: false }),
    });
    try {
      const body = { ...(ROUTES[0].body as object), stableAddress: true };
      expect((await call(baseUrl, ROUTES[0], 'prf-token', body)).status).toBe(200);
      expect(service.registerAddress).toHaveBeenCalledWith(ACCOUNTS['prf-token'], body, GRANT_ON);
    } finally {
      await app.close();
    }
  });
});
