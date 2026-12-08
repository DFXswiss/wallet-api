import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { walletError } from '../../src/common/wallet-error';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletSeedController } from '../../src/encrypted-secret/wallet-seed.controller';
import {
  WALLET_SEED_READS_PER_HOUR,
  WALLET_SEED_WRITES_PER_HOUR,
  WalletSeedLimiter,
} from '../../src/encrypted-secret/wallet-seed-limiter';
import { WalletSeedService } from '../../src/encrypted-secret/wallet-seed.service';
import { passphraseSlot, payload, slot } from './fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f7';

/**
 * The wallet-seed routes over HTTP (feature `passwordWallet`), with the service replaced: the feature switch before the
 * session, the validation pipe, the per-account budget, and the plaintext guard on the raw body.
 */
describe('wallet-seed routes over HTTP', () => {
  const calls: unknown[][] = [];
  const service = {
    get: async (...args: unknown[]) => (calls.push(['get', ...args]), { seedProtection: 'password', walletSeed: null }),
    create: async (...args: unknown[]) => (calls.push(['create', ...args]), { id: 'x' }),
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
        WalletSeedLimiter,
        WalletFeatureGuard,
        SessionGuard,
        { provide: WalletFeatures, useValue: new WalletFeatures({ passwordWallet }) },
        {
          provide: SessionAccountService,
          useValue: {
            requireAccountId: async (token: string) => {
              if (token !== 'good') throw walletError(401, 'SessionInvalid');
              return ACCOUNT;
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
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      code: text ? (JSON.parse(text) as { code?: string }).code : undefined,
      retryAfter: response.headers.get('retry-after'),
    };
  }

  const seed = (overrides: Record<string, unknown> = {}) => ({
    id: '00000000-0000-4000-8000-0000000000d1',
    payload: payload(),
    slots: [passphraseSlot()],
    ...overrides,
  });

  beforeEach(() => {
    calls.length = 0;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('answers 403 WalletFeatureDisabled before the session check while the feature is off', async () => {
    await start(false);
    for (const [method, path, body] of [
      ['GET', '', undefined],
      ['POST', '', seed()],
      ['POST', '/password', passphraseSlot()],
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
    expect(calls).toEqual([]);
  });

  it('passes the session account and the validated body to the service', async () => {
    await start(true);
    expect(await call('GET', '')).toMatchObject({ status: 200 });
    expect(await call('POST', '', seed())).toMatchObject({ status: 201 });
    // A passphrase slot has no credentialId; the pipe lets it through.
    expect(await call('POST', '/password', passphraseSlot())).toMatchObject({ status: 200 });
    expect(await call('POST', '/password', passphraseSlot({ credentialId: null }))).toMatchObject({ status: 200 });
    expect(calls.map((entry) => entry.slice(0, 2))).toEqual([
      ['get', ACCOUNT],
      ['create', ACCOUNT],
      ['changePassword', ACCOUNT],
      ['changePassword', ACCOUNT],
    ]);
    expect(calls[2][2]).toMatchObject({ kind: 'passphrase', kdf: passphraseSlot().kdf });
  });

  it('refuses wrong JSON types with 400 BadRequest, also a passkey slot without its credential', async () => {
    await start(true);
    expect(await call('POST', '', seed({ slots: 'x' }))).toMatchObject({ status: 400, code: 'BadRequest' });
    expect(await call('POST', '/password', slot({ credentialId: undefined }))).toMatchObject({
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
      ['/password', passphraseSlot({ passphrase: 'hunter2' })],
      ['/password', passphraseSlot({ wrappedKey: 'ab'.repeat(32) })],
    ] as const) {
      expect(await call('POST', path, body)).toMatchObject({ status: 400, code: 'PlaintextSecretRefused' });
    }
    expect(calls).toEqual([]);
  });

  it('answers 429 with Retry-After once an account used its budget', async () => {
    await start(true);
    for (let n = 0; n < WALLET_SEED_WRITES_PER_HOUR; n++) {
      await call('POST', '/password', passphraseSlot());
    }
    expect(await call('POST', '', seed())).toMatchObject({ status: 429, code: 'WalletSeedRateLimited' });
    const limited = await call('POST', '/password', passphraseSlot());
    expect(limited).toMatchObject({ status: 429, code: 'WalletSeedRateLimited' });
    expect(Number(limited.retryAfter)).toBeGreaterThan(3500);
    // Reads have a budget of their own.
    for (let n = 0; n < WALLET_SEED_READS_PER_HOUR; n++) {
      expect(await call('GET', '')).toMatchObject({ status: 200 });
    }
    expect(await call('GET', '')).toMatchObject({ status: 429, code: 'WalletSeedRateLimited' });
  });
});
