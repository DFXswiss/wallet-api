import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { json } from 'express';
import { createHash } from 'node:crypto';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { ClientKeyService } from '../../src/common/client-key.service';
import { walletError } from '../../src/common/wallet-error';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { featuresWith } from '../wallet-features.fixtures';
import { ImportedSeedSlotRequestDto } from '../../src/encrypted-secret/imported-seed.dto';
import { WalletSeedController } from '../../src/encrypted-secret/wallet-seed.controller';
import {
  WALLET_SEED_READS_PER_HOUR,
  WALLET_SEED_WINDOW_MS,
  WALLET_SEED_WRITES_PER_HOUR,
  WalletSeedLimiter,
} from '../../src/encrypted-secret/wallet-seed-limiter';
import { WalletSeedService } from '../../src/encrypted-secret/wallet-seed.service';
import { passphraseSlot, payload, slot } from './fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f7';
const SESSION_KEY = createHash('sha256').update('good').digest('hex');
const CLIENT = { key: 'client', networkKey: 'network' };

/**
 * The wallet-seed routes over HTTP (feature `passwordWallet`), with the service replaced: the feature switch before the
 * session, the validation pipe, the per-account budget, the plaintext guard on the raw body, and what the routes hand
 * to the service (the session key and the client keys of the step-up).
 */
describe('wallet-seed routes over HTTP', () => {
  const calls: unknown[][] = [];
  const reloadChecks: string[] = [];
  /** The step-up begin finds the challenge lock busy. */
  let beginBusy = false;
  const service = {
    get: async (...args: unknown[]) => (calls.push(['get', ...args]), { seedProtection: 'password', walletSeed: null }),
    create: async (...args: unknown[]) => (calls.push(['create', ...args]), { id: 'x' }),
    beginPasswordChange: async (...args: unknown[]) => {
      calls.push(['beginPasswordChange', ...args]);
      if (beginBusy) {
        throw walletError(503, 'ChallengeLockBusy');
      }
      return { options: { challenge: 'c', allowCredentials: [] }, challengeId: 'step-up-id' };
    },
    changePassword: async (...args: unknown[]) => (calls.push(['changePassword', ...args]), { id: 's' }),
  };
  let app: INestApplication | undefined;
  let baseUrl: string;

  async function start(passwordWallet: boolean) {
    await app?.close();
    const moduleRef = await Test.createTestingModule({
      controllers: [WalletSeedController],
      providers: [
        { provide: WalletSeedService, useValue: service },
        { provide: ClientKeyService, useValue: { keysOf: () => CLIENT } },
        WalletSeedLimiter,
        WalletFeatureGuard,
        SessionGuard,
        { provide: WalletFeatures, useValue: featuresWith({ passwordWallet }) },
        {
          provide: SessionAccountService,
          useValue: {
            requireAccountId: async (token: string) => {
              if (token !== 'good' && token !== 'idle') throw walletError(401, 'SessionInvalid');
              return ACCOUNT;
            },
            // 'idle': a live session whose reload a request found idle (SEC-260).
            requireReloadLive: async (token: string) => {
              reloadChecks.push(token);
              if (token === 'idle') throw walletError(401, 'SessionInvalid');
            },
          },
        },
      ],
    }).compile();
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
  async function call(method: string, path: string, body?: unknown, token: string | null = 'good') {
    const response = await fetch(`${baseUrl}/v1/wallet/seed${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        origin: 'https://wallet.example',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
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

  const seed = (overrides: Record<string, unknown> = {}) => ({
    id: '00000000-0000-4000-8000-0000000000d1',
    payload: payload(),
    slots: [passphraseSlot()],
    ...overrides,
  });
  const entry = (slotBody: unknown = passphraseSlot()) => [
    { secretId: '00000000-0000-4000-8000-0000000000d1', slot: slotBody },
  ];
  const change = (overrides: Record<string, unknown> = {}) => ({
    slots: entry(),
    challengeId: '00000000-0000-4000-8000-0000000000aa',
    response: { id: 'Y3JlZGVudGlhbA', response: { clientDataJSON: 'e30' } },
    ...overrides,
  });

  beforeEach(() => {
    calls.length = 0;
    reloadChecks.length = 0;
  });

  it('reads the seed only while the session reload is live: 401 SessionInvalid after the idle limit (SEC-260)', async () => {
    await start(true);
    expect(await call('GET', '', undefined, 'idle')).toMatchObject({ status: 401, code: 'SessionInvalid' });
    expect(calls).toEqual([]);
    expect(reloadChecks).toEqual(['idle']);
    expect(await call('GET', '')).toMatchObject({ status: 200 });
    expect(reloadChecks).toEqual(['idle', 'good']);
    // The other routes keep their own checks; the write budget and the step-up are unchanged.
    expect(await call('POST', '/password/begin', {}, 'idle')).toMatchObject({ status: 200 });
    expect(reloadChecks).toEqual(['idle', 'good']);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('answers 403 WalletFeatureDisabled before the session check while the feature is off', async () => {
    await start(false);
    for (const [method, path, body] of [
      ['GET', '', undefined],
      ['POST', '', seed()],
      ['POST', '/password/begin', {}],
      ['POST', '/password', change()],
    ] as const) {
      expect(await call(method, path, body, null)).toMatchObject({ status: 403, code: 'WalletFeatureDisabled' });
      expect(await call(method, path, body)).toMatchObject({ status: 403, code: 'WalletFeatureDisabled' });
    }
    expect(calls).toEqual([]);
  });

  it('needs a session while the feature is on', async () => {
    await start(true);
    expect(await call('GET', '', undefined, null)).toMatchObject({ status: 401, code: 'SessionRequired' });
    expect(await call('POST', '', seed(), 'stolen')).toMatchObject({ status: 401, code: 'SessionInvalid' });
    expect(await call('POST', '/password/begin', {}, null)).toMatchObject({ status: 401, code: 'SessionRequired' });
    expect(calls).toEqual([]);
  });

  it('passes the session account, its session key, and the validated body to the service', async () => {
    await start(true);
    expect(await call('GET', '')).toMatchObject({ status: 200 });
    expect(await call('POST', '', seed())).toMatchObject({ status: 201 });
    const begin = await call('POST', '/password/begin', {});
    expect(begin).toMatchObject({
      status: 200,
      body: { challenge: 'c', allowCredentials: [], challengeId: 'step-up-id' },
    });
    expect(await call('POST', '/password', change())).toMatchObject({ status: 200 });
    expect(calls.map((entry) => entry.slice(0, 2))).toEqual([
      ['get', ACCOUNT],
      ['create', ACCOUNT],
      ['beginPasswordChange', ACCOUNT],
      ['changePassword', ACCOUNT],
    ]);
    expect(calls[2].slice(2)).toEqual([SESSION_KEY, CLIENT, 'https://wallet.example']);
    expect(calls[3][2]).toBe(SESSION_KEY);
    expect(calls[3][3]).toMatchObject({
      slots: [
        { secretId: '00000000-0000-4000-8000-0000000000d1', slot: { kind: 'passphrase', kdf: passphraseSlot().kdf } },
      ],
      challengeId: change().challengeId,
    });
  });

  it('refuses wrong JSON types with 400 BadRequest', async () => {
    await start(true);
    expect(await call('POST', '', seed({ slots: 'x' }))).toMatchObject({ status: 400, code: 'BadRequest' });
    expect(await call('POST', '/password', change({ slots: 'x' }))).toMatchObject({ status: 400, code: 'BadRequest' });
    expect(await call('POST', '/password', change({ challengeId: 7 }))).toMatchObject({
      status: 400,
      code: 'BadRequest',
    });
    expect(await call('POST', '/password', change({ response: 'x' }))).toMatchObject({
      status: 400,
      code: 'BadRequest',
    });
    expect(calls).toEqual([]);
  });

  it('refuses a plaintext secret in the raw body, also in a field the pipe would drop', async () => {
    await start(true);
    const phrase = Array(12).fill('zoo').join(' ');
    for (const [path, body] of [
      ['', seed({ mnemonic: phrase })],
      ['', seed({ payload: payload({ ciphertext: phrase }) })],
      ['', seed({ password: 'correct horse battery staple' })],
      ['', { ...seed(), privateKey: '11'.repeat(32) }],
      ['/password', change({ slots: entry(passphraseSlot({ passphrase: 'hunter2' })) })],
      ['/password', change({ slots: entry(passphraseSlot({ wrappedKey: 'ab'.repeat(32) })) })],
      ['/password', change({ newPassword: 'x' })],
    ] as const) {
      expect(await call('POST', path, body)).toMatchObject({ status: 400, code: 'PlaintextSecretRefused' });
    }
    expect(calls).toEqual([]);
  });

  it('answers a busy challenge lock of the step-up begin with 503 and Retry-After, as every begin', async () => {
    await start(true);
    beginBusy = true;
    try {
      expect(await call('POST', '/password/begin', {})).toMatchObject({
        status: 503,
        code: 'ChallengeLockBusy',
        retryAfter: '2',
      });
    } finally {
      beginBusy = false;
    }
  });

  it('leaves the WebAuthn assertion of a password change to the passkey check', async () => {
    await start(true);
    const assertion = (clientExtensionResults: unknown) => ({
      id: 'Y3JlZGVudGlhbA',
      response: { clientDataJSON: 'e30' },
      clientExtensionResults,
    });
    // PRF results go on to the service, whose passkey check answers 400 PrfResultsRefused (test/passkey/step-up);
    // an empty prf entry of a passkey without PRF is no secret at all.
    for (const extensions of [{ prf: { results: { first: 'AAAA' } } }, { prf: {} }]) {
      expect(await call('POST', '/password', change({ response: assertion(extensions) }))).toMatchObject({
        status: 200,
      });
    }
    expect(calls.map((entry) => entry[0])).toEqual(['changePassword', 'changePassword']);
    expect(calls[0][3]).toMatchObject({
      response: { clientExtensionResults: { prf: { results: { first: 'AAAA' } } } },
    });
    // Every other field is screened.
    expect(await call('POST', '/password', change({ response: assertion({ prf: {} }), mnemonic: 'x' }))).toMatchObject({
      status: 400,
      code: 'PlaintextSecretRefused',
    });
  });

  it('answers 429 with Retry-After once an account used its budget', async () => {
    // The clock of the limiter moves only by hand, so the wait it answers does not depend on how long the calls take.
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    try {
      await start(true);
      for (let n = 0; n < WALLET_SEED_WRITES_PER_HOUR; n++) {
        await call('POST', n % 2 === 0 ? '/password/begin' : '/password', n % 2 === 0 ? {} : change());
      }
      jest.setSystemTime(1_000_000 + 60_000);
      expect(await call('POST', '', seed())).toMatchObject({ status: 429, code: 'WalletSeedRateLimited' });
      const limited = await call('POST', '/password/begin', {});
      expect(limited).toMatchObject({ status: 429, code: 'WalletSeedRateLimited' });
      expect(limited.retryAfter).toBe(String((WALLET_SEED_WINDOW_MS - 60_000) / 1000));
      // The header only: the seed routes send no `retryAfter` in the body.
      expect(limited.body).not.toHaveProperty('retryAfter');
      // Reads have a budget of their own.
      for (let n = 0; n < WALLET_SEED_READS_PER_HOUR; n++) {
        expect(await call('GET', '')).toMatchObject({ status: 200 });
      }
      expect(await call('GET', '')).toMatchObject({ status: 429, code: 'WalletSeedRateLimited' });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the key slot body of the slot routes', () => {
  const errors = async (body: Record<string, unknown>) =>
    (await validate(plainToInstance(ImportedSeedSlotRequestDto, body))).map((error) => error.property);

  it('needs a credentialId on a passkey slot, not on a passphrase slot', async () => {
    expect(await errors(slot())).toEqual([]);
    expect(await errors(passphraseSlot())).toEqual([]);
    expect(await errors(passphraseSlot({ credentialId: null }))).toEqual([]);
    expect(await errors(slot({ credentialId: undefined }))).toEqual(['credentialId']);
    expect(await errors(slot({ credentialId: null }))).toEqual(['credentialId']);
  });
});
