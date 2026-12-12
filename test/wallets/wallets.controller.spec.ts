import { Body, Controller, INestApplication, Param, Post, UseGuards, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { AuthenticatedRequest, SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { PlaintextSecretGuard } from '../../src/wallets/plaintext-secret.guard';
import { WalletsController } from '../../src/wallets/wallets.controller';
import {
  WALLETS_READS_PER_HOUR,
  WALLETS_WINDOW_MS,
  WALLETS_WRITES_PER_HOUR,
  WalletsLimiter,
} from '../../src/wallets/wallets-limiter';
import { WalletsModule } from '../../src/wallets/wallets.module';
import { WalletsService } from '../../src/wallets/wallets.service';
import { featuresWith } from '../wallet-features.fixtures';
import { MNEMONIC, WIF_MAIN, accountKey } from './fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return `${(error as any).getStatus()} ${(error as any).getResponse().code}`;
  }
  throw new Error('Expected a refusal');
}

describe('wallet routes', () => {
  const calls: unknown[][] = [];
  const service = {
    list: async (...args: unknown[]) => (calls.push(['list', ...args]), { items: [] }),
    createAddressWallet: async (...args: unknown[]) => (calls.push(['address', ...args]), { id: 'a' }),
    createXpubWallet: async (...args: unknown[]) => (
      calls.push(['xpub', ...args]),
      { wallet: { id: 'x' }, created: true }
    ),
    createPrivateKeyWallet: async (...args: unknown[]) => (calls.push(['key', ...args]), { id: 'k' }),
    addSlot: async (...args: unknown[]) => (calls.push(['addSlot', ...args]), { id: 's' }),
    removeSlot: async (...args: unknown[]) => void calls.push(['removeSlot', ...args]),
    rename: async (...args: unknown[]) => (calls.push(['rename', ...args]), { id: 'n' }),
    remove: async (...args: unknown[]) => void calls.push(['remove', ...args]),
  } as unknown as WalletsService;
  const request = { walletAccountId: ACCOUNT } as AuthenticatedRequest;
  const headers: Record<string, string> = {};
  const statuses: number[] = [];
  const response = {
    setHeader: (name: string, value: string) => (headers[name] = value),
    status: (code: number) => statuses.push(code),
  } as never;

  beforeEach(() => {
    calls.length = 0;
    statuses.length = 0;
    for (const key of Object.keys(headers)) {
      delete headers[key];
    }
  });

  it('passes the session account, the path, the query, and the body to the service', async () => {
    const controller = new WalletsController(service, new WalletsLimiter());
    await controller.list(request, undefined, undefined, response);
    await controller.list(request, 'xpub', 'Bitcoin', response);
    await controller.createAddressWallet(request, { blockchain: 'b' } as never, response);
    expect(await controller.createXpubWallet(request, { blockchain: 'b' } as never, response)).toEqual({ id: 'x' });
    // A new wallet keeps the 201 of the route.
    expect(statuses).toEqual([]);
    await controller.createPrivateKeyWallet(request, { id: 'i' } as never, response);
    await controller.addSlot(request, 'i', { id: 's' } as never, response);
    await controller.removeSlot(request, 'i', 's', response);
    expect(await controller.rename(request, 'i', { name: 'Savings' }, response)).toEqual({ id: 'n' });
    await controller.remove(request, 'i', response);
    expect(calls).toEqual([
      ['list', ACCOUNT, { kind: undefined, blockchain: undefined }],
      ['list', ACCOUNT, { kind: 'xpub', blockchain: 'Bitcoin' }],
      ['address', ACCOUNT, { blockchain: 'b' }],
      ['xpub', ACCOUNT, { blockchain: 'b' }],
      ['key', ACCOUNT, { id: 'i' }],
      ['addSlot', ACCOUNT, 'i', { id: 's' }],
      ['removeSlot', ACCOUNT, 'i', 's'],
      ['rename', ACCOUNT, 'i', { name: 'Savings' }],
      ['remove', ACCOUNT, 'i'],
    ]);
  });

  it('answers 429 WalletsRateLimited with Retry-After once an account used its budget', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    try {
      const controller = new WalletsController(service, new WalletsLimiter());
      for (let n = 0; n < WALLETS_WRITES_PER_HOUR; n++) {
        await controller.remove(request, 'i', response);
      }
      jest.advanceTimersByTime(60_000);
      expect(await failure(controller.remove(request, 'i', response))).toBe('429 WalletsRateLimited');
      expect(headers['Retry-After']).toBe(String((WALLETS_WINDOW_MS - 60_000) / 1000));
      // Reads have a budget of their own.
      for (let n = 0; n < WALLETS_READS_PER_HOUR; n++) {
        await controller.list(request, undefined, undefined, response);
      }
      expect(
        await failure(Promise.resolve().then(() => controller.list(request, undefined, undefined, response))),
      ).toBe('429 WalletsRateLimited');
      // Another account is not affected.
      await controller.list({ walletAccountId: 'other' } as AuthenticatedRequest, undefined, undefined, response);
    } finally {
      jest.useRealTimers();
    }
  });

  it('declares the module with its controller', () => {
    expect(Reflect.getMetadata('controllers', WalletsModule)).toEqual([WalletsController]);
  });
});

describe('the wallet routes over HTTP: feature switch, session, and plaintext check in this order', () => {
  const ID = '00000000-0000-4000-8000-000000000001';
  const SLOT = '00000000-0000-4000-8000-000000000002';
  const service = {
    list: jest.fn(async () => ({ items: [] })),
    createAddressWallet: jest.fn(async () => ({ id: 'a' })),
    createXpubWallet: jest.fn(async () => ({ wallet: { id: 'x' }, created: true })),
    createPrivateKeyWallet: jest.fn(async () => ({ id: 'k' })),
    addSlot: jest.fn(async () => ({ id: 's' })),
    removeSlot: jest.fn(async () => undefined),
    rename: jest.fn(async () => ({ id: 'n' })),
    remove: jest.fn(async () => undefined),
  };
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT) };
  /** Every route of the controller with a body without secrets. */
  const ROUTES: [string, string, Record<string, unknown> | undefined][] = [
    ['GET', '', undefined],
    ['POST', '/addresses', { blockchain: 'Bitcoin', addresses: ['bc1q'] }],
    ['POST', '/xpub', { blockchain: 'Bitcoin', extendedKey: 'xpub' }],
    ['POST', '/private-key', { id: ID, blockchain: 'Bitcoin', publicKey: '02' }],
    ['POST', `/${ID}/slots`, { id: SLOT }],
    ['POST', `/${ID}/slots/${SLOT}/delete`, {}],
    ['POST', `/${ID}/name`, { name: 'Savings' }],
    ['POST', `/${ID}/delete`, {}],
  ];

  let app: INestApplication | undefined;
  let baseUrl: string;

  async function start(walletManagement: boolean, walletNames = true) {
    await app?.close();
    const moduleRef = await Test.createTestingModule({
      controllers: [WalletsController],
      providers: [
        WalletFeatureGuard,
        SessionGuard,
        PlaintextSecretGuard,
        WalletsLimiter,
        { provide: WalletFeatures, useValue: featuresWith({ walletManagement, walletNames }) },
        { provide: SessionAccountService, useValue: accounts },
        { provide: WalletsService, useValue: service },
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

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const call = async (method: string, path: string, body: unknown, session: boolean) => {
    const response = await fetch(`${baseUrl}/v1/wallet/wallets${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(session ? { authorization: 'Bearer good-token' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, code: text ? JSON.parse(text).code : undefined };
  };

  const untouched = () => {
    expect(accounts.requireAccountId).not.toHaveBeenCalled();
    for (const method of Object.values(service)) {
      expect(method).not.toHaveBeenCalled();
    }
  };

  it.each(ROUTES)(
    'answers %s %s with 403 WalletFeatureDisabled while the feature is off, before the session and the secret check',
    async (method, path, body) => {
      await start(false);
      expect(await call(method, path, body, false)).toEqual({ status: 403, code: 'WalletFeatureDisabled' });
      expect(await call(method, path, body, true)).toEqual({ status: 403, code: 'WalletFeatureDisabled' });
      if (body !== undefined) {
        const secret = { ...body, publicKey: WIF_MAIN };
        expect(await call(method, path, secret, false)).toEqual({ status: 403, code: 'WalletFeatureDisabled' });
      }
      untouched();
    },
  );

  it.each(ROUTES)(
    'answers %s %s with 401 before the secret check, then 400 for a secret, while the feature is on',
    async (method, path, body) => {
      await start(true);
      expect(await call(method, path, body, false)).toEqual({ status: 401, code: 'SessionRequired' });
      if (body !== undefined) {
        const secret = { ...body, publicKey: WIF_MAIN };
        expect(await call(method, path, secret, false)).toEqual({ status: 401, code: 'SessionRequired' });
        untouched();
        expect(await call(method, path, secret, true)).toEqual({ status: 400, code: 'PlaintextSecretRefused' });
        expect(Object.values(service).every((route) => route.mock.calls.length === 0)).toBe(true);
      }
      const answer = await call(method, path, body, true);
      expect(answer.status).toBeLessThan(300);
      expect(Object.values(service).filter((route) => route.mock.calls.length > 0)).toHaveLength(1);
    },
  );

  it('answers 201 for a new xpub wallet and 200 with the body for the existing one', async () => {
    await start(true);
    const post = () =>
      fetch(`${baseUrl}/v1/wallet/wallets/xpub`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer good-token' },
        body: JSON.stringify({ blockchain: 'Bitcoin', extendedKey: 'xpub' }),
      });
    const created = await post();
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: 'x' });
    service.createXpubWallet.mockResolvedValueOnce({ wallet: { id: 'e' }, created: false });
    const existing = await post();
    expect(existing.status).toBe(200);
    expect(await existing.json()).toEqual({ id: 'e' });
  });

  it('passes kind and blockchain of the query to the list, as they arrive', async () => {
    await start(true);
    expect((await call('GET', '?kind=xpub&blockchain=Bitcoin', undefined, true)).status).toBe(200);
    expect((await call('GET', '?kind=xpub&kind=address', undefined, true)).status).toBe(200);
    expect(service.list.mock.calls).toEqual([
      [ACCOUNT, { kind: 'xpub', blockchain: 'Bitcoin' }],
      [ACCOUNT, { kind: ['xpub', 'address'], blockchain: undefined }],
    ]);
  });

  it.each([
    ['a mnemonic', `kind=${encodeURIComponent(MNEMONIC)}`],
    ['a WIF key', `blockchain=${WIF_MAIN}`],
    ['an xprv', `kind=${accountKey('x', "m/84'/0'/0'").privateExtendedKey}`],
    ['a parameter named like a secret', 'seed=x'],
  ])('refuses %s in the query with 400 PlaintextSecretRefused before the list', async (_case, query) => {
    await start(true);
    expect(await call('GET', `?${query}`, undefined, true)).toEqual({ status: 400, code: 'PlaintextSecretRefused' });
    expect(service.list).not.toHaveBeenCalled();
  });
});

describe('the wallet names over HTTP (feature walletNames), with the validation of the service', () => {
  const ID = '00000000-0000-4000-8000-000000000001';
  const service = {
    list: jest.fn(async () => ({ items: [] })),
    createAddressWallet: jest.fn(async () => ({ id: 'a' })),
    createXpubWallet: jest.fn(async () => ({ wallet: { id: 'x' }, created: true })),
    rename: jest.fn(async () => ({ id: ID, name: 'Savings' })),
  };
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT) };
  let app: INestApplication | undefined;
  let baseUrl: string;

  async function start(walletNames: boolean) {
    await app?.close();
    const moduleRef = await Test.createTestingModule({
      controllers: [WalletsController],
      providers: [
        WalletFeatureGuard,
        SessionGuard,
        PlaintextSecretGuard,
        WalletsLimiter,
        { provide: WalletFeatures, useValue: featuresWith({ walletNames }) },
        { provide: SessionAccountService, useValue: accounts },
        { provide: WalletsService, useValue: service },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    // The pipe of the service (src/app-setup.ts).
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const post = async (path: string, body: unknown, session = true) => {
    const response = await fetch(`${baseUrl}/v1/wallet/wallets${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(session ? { authorization: 'Bearer good-token' } : {}) },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };

  it('answers 403 WalletFeatureDisabled for the name route while walletNames is off, before the session', async () => {
    await start(false);
    for (const session of [false, true]) {
      const answer = await post(`/${ID}/name`, { name: 'Savings' }, session);
      expect([answer.status, answer.body.code]).toEqual([403, 'WalletFeatureDisabled']);
    }
    expect(accounts.requireAccountId).not.toHaveBeenCalled();
    expect(service.rename).not.toHaveBeenCalled();
    // The other routes of walletManagement stay on.
    expect((await post('/addresses', { blockchain: 'Bitcoin', addresses: ['bc1q'], name: 'x' })).status).toBe(201);
  });

  it.each([
    ['without name', {}],
    ['with a number', { name: 5 }],
    ['with a list', { name: ['a'] }],
    ['with an object', { name: { text: 'a' } }],
  ])('answers 400 BadRequest for a name request %s, before the service', async (_case, body) => {
    await start(true);
    const answer = await post(`/${ID}/name`, body);
    expect([answer.status, answer.body.code]).toEqual([400, 'BadRequest']);
    expect(service.rename).not.toHaveBeenCalled();
  });

  it.each([
    ['a string', { name: ' Savings ' }],
    ['null', { name: null }],
  ])('passes %s as the name to the service and answers 200 with the wallet', async (_case, body) => {
    await start(true);
    const answer = await post(`/${ID}/name`, body);
    expect(answer).toEqual({ status: 200, body: { id: ID, name: 'Savings' } });
    expect(service.rename.mock.calls).toEqual([[ACCOUNT, ID, body]]);
  });

  it('refuses a name that holds a mnemonic as a plaintext secret', async () => {
    await start(true);
    const mnemonic = await post(`/${ID}/name`, { name: MNEMONIC });
    expect([mnemonic.status, mnemonic.body.code]).toEqual([400, 'PlaintextSecretRefused']);
    expect(service.rename).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'keeps the name of a create request untyped for the service (walletNames %s)',
    async (walletNames) => {
      await start(walletNames);
      expect((await post('/addresses', { blockchain: 'Bitcoin', addresses: ['bc1q'], name: 5 })).status).toBe(201);
      expect((await post('/xpub', { blockchain: 'Bitcoin', extendedKey: 'xpub', name: 'Cold' })).status).toBe(201);
      expect(service.createAddressWallet.mock.calls).toEqual([
        [ACCOUNT, { blockchain: 'Bitcoin', addresses: ['bc1q'], name: 5 }],
      ]);
      expect(service.createXpubWallet.mock.calls).toEqual([
        [ACCOUNT, { blockchain: 'Bitcoin', extendedKey: 'xpub', name: 'Cold' }],
      ]);
    },
  );
});

describe('PlaintextSecretGuard over HTTP', () => {
  const work = jest.fn((body: unknown) => ({ ok: true, body }));

  @Controller('wallet/secret-probe')
  @UseGuards(PlaintextSecretGuard)
  class ProbeController {
    @Post()
    plain(@Body() body: unknown) {
      return work(body);
    }

    @Post(':id/delete')
    remove(@Param('id') id: string) {
      return work(id);
    }
  }

  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController],
      providers: [PlaintextSecretGuard],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => work.mockClear());

  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${baseUrl}/v1/wallet/secret-probe${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  it.each([
    ['a WIF key in a field', { publicKey: WIF_MAIN }],
    ['an xprv', { extendedKey: accountKey('x', "m/84'/0'/0'").privateExtendedKey }],
    ['a mnemonic in a list', { addresses: [MNEMONIC] }],
    ['a field named like the password', { blockchain: 'Bitcoin', password: 'correct horse' }],
    ['a secret inside the ciphertext envelope', { payload: { ciphertext: 'Q'.repeat(64), mnemonic: MNEMONIC } }],
    [
      'an xprv with its origin',
      { extendedKey: `[01020304/84'/0'/0']${accountKey('x', "m/84'/0'/0'").privateExtendedKey}` },
    ],
  ])('refuses %s with 400 PlaintextSecretRefused before the route runs', async (_case, body) => {
    const answer = await post('', body);
    expect(answer).toEqual({
      status: 400,
      body: { statusCode: 400, code: 'PlaintextSecretRefused', message: 'PlaintextSecretRefused' },
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('refuses a secret in a path parameter', async () => {
    expect((await post(`/${WIF_MAIN}/delete`, {})).status).toBe(400);
    expect(work).not.toHaveBeenCalled();
  });

  it('lets a body without secrets through, ciphertexts included', async () => {
    expect((await post('', { blockchain: 'Bitcoin', addresses: ['bc1q'] })).status).toBe(201);
    expect((await post('', { payload: { v: 1, ciphertext: 'Q'.repeat(64) } })).status).toBe(201);
    expect((await post('/00000000-0000-4000-8000-000000000001/delete', {})).status).toBe(201);
    expect(work).toHaveBeenCalledTimes(3);
  });
});
