import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import { createHash } from 'node:crypto';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { SessionService } from '../../src/auth/session.service';
import { ClientKeyService } from '../../src/common/client-key.service';
import { walletError } from '../../src/common/wallet-error';
import { WALLET_ERROR_CATALOG } from '../../src/common/wallet-error-catalog';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeature, WalletFeatures } from '../../src/config/wallet-features';
import { EmailLoginController } from '../../src/email-login/email-login.controller';
import { EmailLoginService } from '../../src/email-login/email-login.service';
import { assertNoPlaintextSecret } from '../../src/encrypted-secret/plaintext-secret';
import {
  WALLET_SEED_WINDOW_MS,
  WALLET_SEED_WRITES_PER_HOUR,
  WalletSeedLimiter,
} from '../../src/encrypted-secret/wallet-seed-limiter';
import {
  REGISTRATIONS_PER_WINDOW,
  REGISTRATION_WINDOW_MS,
  RegistrationLimiter,
} from '../../src/passkey/registration-limiter';
import { featuresWith } from '../wallet-features.fixtures';
import { kdf, passphraseSlot } from '../encrypted-secret/fixtures';
import { proof } from './fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f8';
const SESSION_ID = '00000000-0000-4000-8000-0000000000aa';

/**
 * The e-mail routes over HTTP (feature `emailPasswordLogin` with `passwordWallet`), with the service replaced: both
 * switches before anything else, the session of `password`, the validation pipe, the plaintext guard on the raw bodies
 * of `register` and `password`, the budgets, `Retry-After`, and what the routes hand to the service.
 */
describe('e-mail login routes over HTTP', () => {
  const calls: unknown[][] = [];
  /** What the next service call throws, once. */
  let fail: { error: unknown } | undefined;
  /** A request without a public client address. */
  let noClient = false;
  let configured = true;
  const answer = async (name: string, args: unknown[]) => {
    calls.push([name, ...args]);
    const failing = fail;
    fail = undefined;
    if (failing) {
      throw failing.error;
    }
    return name === 'prelogin'
      ? { kdf: kdf() }
      : name === 'changePassword'
        ? { slots: [] }
        : { token: 't', accountId: ACCOUNT };
  };
  const service = {
    assertConfigured: () => {
      calls.push(['assertConfigured']);
      if (!configured) throw walletError(503, 'EmailLoginNotConfigured');
    },
    prelogin: (...args: unknown[]) => answer('prelogin', args),
    register: (...args: unknown[]) => {
      // The network budget the controller hands over: the service runs it once the account is written.
      (args[1] as (() => void) | undefined)?.();
      return answer('register', args);
    },
    login: (...args: unknown[]) => answer('login', args),
    changePassword: (...args: unknown[]) => answer('changePassword', args),
  };
  const CLIENT = { key: 'client', networkKey: 'network' };
  /** The client keys of the next request (a value that is no IP address has no network). */
  let clientKeys: { key: string; networkKey: string | null } = CLIENT;
  let app: INestApplication | undefined;
  let baseUrl: string;
  let registrations: RegistrationLimiter;

  async function start(switches: Partial<Record<WalletFeature, boolean>> = {}) {
    await app?.close();
    const moduleRef = await Test.createTestingModule({
      controllers: [EmailLoginController],
      providers: [
        { provide: EmailLoginService, useValue: service },
        { provide: ClientKeyService, useValue: { keysOf: () => (noClient ? null : clientKeys) } },
        RegistrationLimiter,
        WalletSeedLimiter,
        WalletFeatureGuard,
        SessionGuard,
        { provide: WalletFeatures, useValue: featuresWith(switches) },
        {
          provide: SessionAccountService,
          useValue: {
            requireAccountId: async (token: string) => {
              if (token !== 'good') throw walletError(401, 'SessionInvalid');
              return ACCOUNT;
            },
          },
        },
        { provide: SessionService, useValue: { verify: async () => ({ sub: ACCOUNT, jti: SESSION_ID }) } },
      ],
    }).compile();
    registrations = moduleRef.get(RegistrationLimiter);
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    const filter = new WalletExceptionFilter();
    app.use(json({ limit: '1mb' }));
    app.use(walletParserErrorMiddleware(filter));
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(filter);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  /** `token` null sends no Authorization header. */
  async function call(path: string, body?: unknown, token: string | null = null) {
    const response = await fetch(`${baseUrl}/v1/wallet/email/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    return {
      status: response.status,
      code: parsed.code,
      body: parsed,
      retryAfter: response.headers.get('retry-after'),
    };
  }

  const register = (overrides: Record<string, unknown> = {}) => ({
    email: 'alice@example.com',
    kdf: kdf(),
    loginProof: proof(1),
    walletName: 'My wallet',
    ...overrides,
  });
  const login = (overrides: Record<string, unknown> = {}) => ({
    email: 'alice@example.com',
    loginProof: proof(1),
    ...overrides,
  });
  const change = (overrides: Record<string, unknown> = {}) => ({
    loginProof: proof(1),
    kdf: kdf(),
    newLoginProof: proof(2),
    slots: [{ secretId: '00000000-0000-4000-8000-0000000000d1', slot: passphraseSlot() }],
    ...overrides,
  });
  const ROUTES = [
    ['prelogin', { email: 'alice@example.com' }],
    ['register', register()],
    ['login', login()],
    ['password', change()],
  ] as const;

  /** Stops the clock the budgets read, before `start` makes them; the timers of the HTTP server stay real. */
  const useFakeClock = () =>
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });

  beforeEach(() => {
    calls.length = 0;
    fail = undefined;
    noClient = false;
    configured = true;
    clientKeys = CLIENT;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each([
    ['emailPasswordLogin', { emailPasswordLogin: false }],
    ['passwordWallet', { passwordWallet: false }],
    ['both', { emailPasswordLogin: false, passwordWallet: false }],
  ])(
    'answers 403 WalletFeatureDisabled on every route while %s is off, before the session and the budgets',
    async (_name, switches) => {
      await start(switches);
      for (const [path, body] of ROUTES) {
        expect(await call(path, body)).toMatchObject({ status: 403, code: 'WalletFeatureDisabled' });
        expect(await call(path, body, 'good')).toMatchObject({ status: 403, code: 'WalletFeatureDisabled' });
        // Even a body the plaintext guard or the validation would refuse.
        expect(await call(path, { email: 7, mnemonic: 'x' })).toMatchObject({
          status: 403,
          code: 'WalletFeatureDisabled',
        });
      }
      expect(calls).toEqual([]);
      expect(registrations.clients.size).toBe(0);
    },
  );

  it('passes the validated bodies and the client keys to the service while both switches are on', async () => {
    await start();
    expect(await call('prelogin', { email: 'alice@example.com' })).toMatchObject({ status: 200, body: { kdf: kdf() } });
    expect(await call('register', register())).toMatchObject({ status: 200, body: { token: 't', accountId: ACCOUNT } });
    expect(await call('login', login())).toMatchObject({ status: 200, body: { token: 't', accountId: ACCOUNT } });
    expect(await call('password', change(), 'good')).toMatchObject({ status: 200, body: { slots: [] } });
    expect(calls.map((entry) => entry[0])).toEqual([
      'prelogin',
      'assertConfigured',
      'register',
      'login',
      'changePassword',
    ]);
    expect(calls[0].slice(1, 3)).toEqual([{ email: 'alice@example.com' }, CLIENT]);
    expect(calls[2][1]).toEqual(register());
    expect(calls[3].slice(1, 3)).toEqual([login(), CLIENT]);
    // The session that stays open (the token's jti) and its throttle bucket (SessionGuard's key of the token).
    expect(calls[4].slice(1)).toEqual([
      ACCOUNT,
      { id: SESSION_ID, key: createHash('sha256').update('good').digest('hex') },
      change(),
    ]);
  });

  it('answers 503 EmailLoginNotConfigured on register before the budget', async () => {
    await start();
    configured = false;
    expect(await call('register', register())).toMatchObject({ status: 503, code: 'EmailLoginNotConfigured' });
    expect(registrations.clients.size).toBe(0);
  });

  it('refuses wrong JSON types with 400 BadRequest before the service', async () => {
    await start();
    for (const [path, body, token] of [
      ['prelogin', { email: 7 }, null],
      ['prelogin', { email: null }, null],
      ['register', register({ kdf: 'x' }), null],
      ['register', register({ loginProof: 1 }), null],
      ['register', register({ walletName: 2 }), null],
      ['login', login({ loginProof: [] }), null],
      ['password', change({ slots: 'x' }), 'good'],
      ['password', change({ kdf: [] }), 'good'],
      ['password', change({ newLoginProof: 3 }), 'good'],
    ] as const) {
      expect(await call(path, body, token)).toMatchObject({ status: 400, code: 'BadRequest' });
    }
    expect(calls.filter((entry) => entry[0] !== 'assertConfigured')).toEqual([]);
  });

  it('refuses a plaintext secret in the raw body of register and password, also in a field the pipe would drop', async () => {
    await start();
    const phrase = Array(12).fill('zoo').join(' ');
    for (const [path, body, token] of [
      ['register', register({ password: 'correct horse battery staple' }), null],
      ['register', register({ walletName: phrase }), null],
      ['register', register({ seed: 'x' }), null],
      ['password', change({ newPassword: 'x' }), 'good'],
      [
        'password',
        change({ slots: [{ secretId: 'x', slot: passphraseSlot({ wrappedKey: 'ab'.repeat(32) }) }] }),
        'good',
      ],
    ] as const) {
      expect(await call(path, body, token)).toMatchObject({ status: 400, code: 'PlaintextSecretRefused' });
    }
    expect(calls.filter((entry) => entry[0] !== 'assertConfigured')).toEqual([]);
    expect(registrations.clients.size).toBe(0);
  });

  it('registers a valid address of many dotted parts, which the plaintext guard alone would read as words', async () => {
    await start();
    const address = 'jean.pierre.de.la.fontaine@mail.informatik.uni.example.ac.co.uk';
    // The guard on the whole body refuses it: the address has 12 alphabetic pieces.
    expect(() => assertNoPlaintextSecret({ email: address })).toThrow();
    expect(await call('register', register({ email: address }))).toMatchObject({
      status: 200,
      body: { token: 't', accountId: ACCOUNT },
    });
    expect(calls.map((entry) => entry[0])).toEqual(['assertConfigured', 'register']);
    expect(calls[1][1]).toEqual(register({ email: address }));
  });

  it('still screens every other field of register next to such an address', async () => {
    await start();
    const address = 'jean.pierre.de.la.fontaine@mail.informatik.uni.example.ac.co.uk';
    const phrase = Array(12).fill('zoo').join(' ');
    for (const body of [
      // Recovery words as the wallet name, as on the other wallet-name routes.
      register({ email: address, walletName: phrase }),
      register({ walletName: phrase }),
      // Recovery words in a field the pipe would drop, and in a nested field.
      register({ email: address, note: phrase }),
      register({ email: address, kdf: { ...kdf(), note: phrase } }),
    ]) {
      expect(await call('register', body)).toMatchObject({ status: 400, code: 'PlaintextSecretRefused' });
    }
    expect(calls.filter((entry) => entry[0] !== 'assertConfigured')).toEqual([]);
    expect(registrations.clients.size).toBe(0);
  });

  it('needs a live session for the password change', async () => {
    await start();
    expect(await call('password', change())).toMatchObject({ status: 401, code: 'SessionRequired' });
    expect(await call('password', change(), 'stolen')).toMatchObject({ status: 401, code: 'SessionInvalid' });
    expect(calls).toEqual([]);
  });

  it('charges the registration budget of register/finish per client and its network on creation', async () => {
    useFakeClock();
    await start();
    for (let n = 0; n < REGISTRATIONS_PER_WINDOW; n++) {
      expect(await call('register', register())).toMatchObject({ status: 200 });
    }
    const limited = await call('register', register());
    expect(limited).toMatchObject({ status: 429, code: 'RegistrationRateLimited' });
    // The wait in whole seconds, in the body and as the header.
    expect(limited.body.retryAfter).toBe(REGISTRATION_WINDOW_MS / 1000);
    expect(limited.retryAfter).toBe(String(limited.body.retryAfter));
    expect(registrations.networks.size).toBe(1);
    // A request without a public client address is not limited and charges no network.
    noClient = true;
    expect(await call('register', register())).toMatchObject({ status: 200 });
    expect(calls.filter((entry) => entry[0] === 'register')).toHaveLength(REGISTRATIONS_PER_WINDOW + 1);
    expect(calls[calls.length - 1][2]).toBeUndefined();
  });

  it('refuses the registration that would pass the budget of its network, with retryAfter', async () => {
    useFakeClock();
    await start();
    // Ten clients of one network at their limit: 100 accounts.
    for (let n = 0; n < 100; n++) {
      clientKeys = { key: `client-${Math.floor(n / REGISTRATIONS_PER_WINDOW)}`, networkKey: 'shared' };
      expect(await call('register', register())).toMatchObject({ status: 200 });
    }
    clientKeys = { key: 'eleventh', networkKey: 'shared' };
    const limited = await call('register', register());
    expect(limited).toMatchObject({ status: 429, code: 'RegistrationRateLimited' });
    expect(limited.body.retryAfter).toBe(REGISTRATION_WINDOW_MS / 1000);
    expect(limited.retryAfter).toBe(String(limited.body.retryAfter));
    // A client whose address is no IP address has no network and is counted per client only.
    clientKeys = { key: 'no-network', networkKey: null };
    expect(await call('register', register())).toMatchObject({ status: 200 });
  });

  it('passes the retryAfter of the service on, in the body and as the header', async () => {
    await start();
    for (const [path, body, token, error] of [
      ['login', login(), null, walletError(429, 'EmailLoginRateLimited', { retryAfter: 840 })],
      ['password', change(), 'good', walletError(429, 'EmailLoginRateLimited', { retryAfter: 12 })],
      ['prelogin', { email: 'alice@example.com' }, null, walletError(429, 'ChallengeRateLimited', { retryAfter: 77 })],
      ['prelogin', { email: 'alice@example.com' }, null, walletError(503, 'ChallengeLockBusy', { retryAfter: 2 })],
    ] as const) {
      fail = { error };
      const answered = await call(path, body, token);
      const seconds = (error.getResponse() as { retryAfter: number }).retryAfter;
      expect(answered).toMatchObject({ status: error.getStatus(), retryAfter: String(seconds) });
      const code = (error.getResponse() as { code: string }).code;
      // A code of the catalog (EmailLoginRateLimited) also carries its sentence and retry hint.
      const entry = WALLET_ERROR_CATALOG[code];
      expect(answered.body).toEqual({
        statusCode: error.getStatus(),
        code,
        message: code,
        ...(entry ? { userMessage: entry.userMessage, retryable: entry.retryable } : {}),
        retryAfter: seconds,
      });
      if (code === 'EmailLoginRateLimited') {
        expect(answered.body).toMatchObject({ retryable: true });
      }
    }
    fail = { error: walletError(401, 'EmailLoginFailed') };
    expect(await call('login', login())).toMatchObject({ status: 401, code: 'EmailLoginFailed', retryAfter: null });
    // Without a public client address the service gets null.
    noClient = true;
    await call('login', login());
    expect(calls[calls.length - 1][2]).toBeNull();
  });

  it('counts the password change in the writes of the wallet seed', async () => {
    useFakeClock();
    await start();
    for (let n = 0; n < WALLET_SEED_WRITES_PER_HOUR; n++) {
      expect(await call('password', change(), 'good')).toMatchObject({ status: 200 });
    }
    const limited = await call('password', change(), 'good');
    expect(limited).toMatchObject({ status: 429, code: 'WalletSeedRateLimited' });
    expect(limited.body.retryAfter).toBe(WALLET_SEED_WINDOW_MS / 1000);
    expect(limited.retryAfter).toBe(String(limited.body.retryAfter));
    expect(calls).toHaveLength(WALLET_SEED_WRITES_PER_HOUR);
  });
});
