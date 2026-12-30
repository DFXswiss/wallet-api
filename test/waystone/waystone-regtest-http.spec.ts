import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { schnorr } from '@noble/curves/secp256k1';
import { configureWalletApp } from '../../src/app-setup';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { walletError } from '../../src/common/wallet-error';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { fromHex, sha256, toHex } from '../../src/waystone/p2mr';
import { WaystoneLiveController } from '../../src/waystone/live/live.controller';
import { WaystoneRegtestController } from '../../src/waystone/waystone-regtest.controller';
import {
  WAYSTONE_PREPARES_PER_HOUR,
  WAYSTONE_VERIFIES_PER_HOUR,
  WAYSTONE_WINDOW_MS,
  WaystoneRegtestLimiter,
} from '../../src/waystone/waystone-regtest.limiter';
import { WaystoneRegtestModule } from '../../src/waystone/waystone-regtest.module';
import { WaystoneRegtestService } from '../../src/waystone/waystone-regtest.service';
import { NetworkGuard } from '../architecture/network-guard';
import { featuresWith } from '../wallet-features.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn } from '../wallet-networks.fixtures';

// Two accounts that differ only in the factor that unlocks their secrets on the device (CONTRIBUTING.md, "Password
// accounts are equal to PRF accounts"): the routes need no key on the server, so both get exactly the same.
const ACCOUNTS: Record<string, { id: string; seedProtection: 'prf' | 'password' }> = {
  'prf-token': { id: '00000000-0000-4000-8000-0000000000f1', seedProtection: 'prf' },
  'password-token': { id: '00000000-0000-4000-8000-0000000000f2', seedProtection: 'password' },
};

const PRIVATE_KEY = sha256(new TextEncoder().encode('dfx.swiss/waystone-regtest/http-test-key'));
const PUBLIC_KEY = `01${toHex(schnorr.getPublicKey(PRIVATE_KEY))}`;
const PREPARE = '/v1/wallet/waystone/regtest/prepare';
const VERIFY = '/v1/wallet/waystone/regtest/verify';

// Every outbound connection, name lookup and program start of this process is blocked and recorded; only the test
// server's own port is allowed (test/architecture/network-guard.ts).
const guard = new NetworkGuard();

beforeAll(() => guard.install());
afterAll(() => guard.uninstall());

/** `environment` null: the configuration has no ENVIRONMENT at all. */
async function start(enabled: boolean, environment: string | null = 'loc') {
  const accounts = {
    requireAccountId: jest.fn(async (token: string) => {
      if (!ACCOUNTS[token]) {
        throw walletError(401, 'SessionInvalid');
      }
      return ACCOUNTS[token].id;
    }),
  };
  // No DataSource is provided at all: a route that touched the database could not be built or would fail.
  const moduleRef = await Test.createTestingModule({
    controllers: [WaystoneRegtestController],
    providers: [
      { provide: WalletNetworks, useValue: allNetworksOn() },
      { provide: WalletFeatures, useValue: featuresWith({ waystoneRegtest: enabled }) },
      { provide: SessionAccountService, useValue: accounts },
      {
        provide: ConfigService,
        useValue: { get: (key: string) => (key === 'ENVIRONMENT' ? (environment ?? undefined) : undefined) },
      },
      WaystoneRegtestService,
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
  return { app, accounts, baseUrl, limiter: app.get(WaystoneRegtestLimiter) };
}

/** `token` null sends no session at all. */
async function call(baseUrl: string, path: string, body: unknown, token: string | null = 'prf-token') {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    retryAfter: response.headers.get('retry-after'),
    body: (await response.json()) as any,
  };
}

function verifyBody(prepared: any, signature?: string) {
  return {
    unsignedTx: prepared.spend.unsignedTx,
    prevouts: prepared.spend.prevouts,
    inputIndex: 0,
    witness: [
      signature ?? `${toHex(schnorr.sign(fromHex(prepared.spend.sigHash), PRIVATE_KEY))}01`,
      prepared.leaves[0].script,
      prepared.leaves[0].controlBlock,
    ],
  };
}

describe('/v1/wallet/waystone/regtest (feature waystoneRegtest)', () => {
  afterEach(() => {
    expect(guard.take()).toEqual([]);
  });

  it('is a module of the service', () => {
    expect(Reflect.getMetadata('controllers', WaystoneRegtestModule)).toEqual([
      WaystoneRegtestController,
      WaystoneLiveController,
    ]);
    // AppModule is loaded only with a database (test/architecture/endpoints-offline.spec.ts has a case per route).
    expect(readFileSync(join(__dirname, '../../src/app.module.ts'), 'utf8')).toMatch(/^ {4}WaystoneRegtestModule,$/m);
  });

  it('answers 403 WalletFeatureDisabled while the feature is off, before the session and the body', async () => {
    const { app, accounts, baseUrl, limiter } = await start(false);
    const take = jest.spyOn(limiter, 'take');
    try {
      for (const token of [null, 'prf-token', 'password-token', 'not-live']) {
        for (const [path, body] of [
          [PREPARE, { publicKey: PUBLIC_KEY }],
          [PREPARE, { publicKey: 5 }],
          [VERIFY, {}],
        ] as const) {
          const answer = await call(baseUrl, path, body, token);
          expect([answer.status, answer.body.code, answer.cache]).toEqual([403, 'WalletFeatureDisabled', 'no-store']);
        }
      }
      expect(accounts.requireAccountId).not.toHaveBeenCalled();
      expect(take).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('needs a live session while the feature is on', async () => {
    const { app, baseUrl, limiter } = await start(true);
    const take = jest.spyOn(limiter, 'take');
    try {
      for (const path of [PREPARE, VERIFY]) {
        const without = await call(baseUrl, path, { publicKey: PUBLIC_KEY }, null);
        expect([without.status, without.body.code, without.cache]).toEqual([401, 'SessionRequired', 'no-store']);
        const notLive = await call(baseUrl, path, { publicKey: PUBLIC_KEY }, 'not-live');
        expect([notLive.status, notLive.body.code]).toEqual([401, 'SessionInvalid']);
      }
      expect(take).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each(Object.keys(ACCOUNTS))(
    'gives a %s account the output, the synthetic spend and its check, never cached',
    async (token) => {
      const { app, accounts, baseUrl } = await start(true);
      try {
        const prepared = await call(baseUrl, PREPARE, { publicKey: PUBLIC_KEY }, token);
        expect([prepared.status, prepared.cache]).toEqual([200, 'no-store']);
        expect(prepared.body).toEqual(JSON.parse(JSON.stringify(new WaystoneRegtestService().prepare(PUBLIC_KEY))));
        const verified = await call(baseUrl, VERIFY, verifyBody(prepared.body), token);
        expect([verified.status, verified.cache]).toEqual([200, 'no-store']);
        expect(verified.body).toEqual({ valid: true, leafVersion: 0xc2, merkleRoot: prepared.body.output.merkleRoot });
        expect(accounts.requireAccountId).toHaveBeenCalledWith(token);
      } finally {
        await app.close();
      }
    },
  );

  it('answers the same to a prf and a password account', async () => {
    const { app, baseUrl } = await start(true);
    try {
      const prf = await call(baseUrl, PREPARE, { publicKey: PUBLIC_KEY }, 'prf-token');
      const password = await call(baseUrl, PREPARE, { publicKey: PUBLIC_KEY }, 'password-token');
      expect(password.body).toEqual(prf.body);
      const tampered = verifyBody(prf.body);
      tampered.witness[0] = `${tampered.witness[0].startsWith('00') ? '01' : '00'}${tampered.witness[0].slice(2)}`;
      for (const token of Object.keys(ACCOUNTS)) {
        expect((await call(baseUrl, VERIFY, tampered, token)).body).toEqual({
          valid: false,
          error: 'invalid-signature',
          leafVersion: 0xc2,
          merkleRoot: prf.body.output.merkleRoot,
        });
      }
    } finally {
      await app.close();
    }
  });

  it.each([
    [PREPARE, {}],
    [PREPARE, { publicKey: 5 }],
    [VERIFY, {}],
    [VERIFY, { unsignedTx: '00', prevouts: [], inputIndex: '0', witness: [] }],
    [VERIFY, { unsignedTx: '00', prevouts: [], inputIndex: 0, witness: [1] }],
    [VERIFY, { unsignedTx: '00', prevouts: {}, inputIndex: 0, witness: [] }],
    [VERIFY, { unsignedTx: '00', prevouts: [], inputIndex: 0, witness: [], annexes: {} }],
  ])('answers 400 BadRequest for wrong JSON types (%s %j), before the budget', async (path, body) => {
    const { app, baseUrl, limiter } = await start(true);
    const take = jest.spyOn(limiter, 'take');
    try {
      const answer = await call(baseUrl, path, body);
      expect([answer.status, answer.body.code, answer.cache]).toEqual([400, 'BadRequest', 'no-store']);
      expect(take).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('answers 400 for values the service refuses, after the budget', async () => {
    const { app, baseUrl, limiter } = await start(true);
    const take = jest.spyOn(limiter, 'take');
    try {
      const key = await call(baseUrl, PREPARE, { publicKey: PUBLIC_KEY.slice(2) });
      expect([key.status, key.body.code]).toEqual([400, 'WaystonePublicKeyInvalid']);
      const request = await call(baseUrl, VERIFY, { unsignedTx: 'zz', prevouts: [], inputIndex: 0, witness: [] });
      expect([request.status, request.body.code]).toEqual([400, 'WaystoneRequestInvalid']);
      expect(take.mock.calls).toEqual([
        ['prepare', ACCOUNTS['prf-token'].id],
        ['verify', ACCOUNTS['prf-token'].id],
      ]);
    } finally {
      await app.close();
    }
  });

  it('answers 429 WaystoneRateLimited with Retry-After once the account used its budget', async () => {
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const { app, baseUrl, limiter } = await start(true);
    try {
      const account = ACCOUNTS['prf-token'].id;
      for (let n = 0; n < WAYSTONE_PREPARES_PER_HOUR; n++) {
        expect(limiter.take('prepare', account)).toBeUndefined();
      }
      jest.setSystemTime(1_000_000 + 60_000);
      const refused = await call(baseUrl, PREPARE, { publicKey: PUBLIC_KEY });
      expect([refused.status, refused.body.code, refused.cache]).toEqual([429, 'WaystoneRateLimited', 'no-store']);
      // The limiter's delay, in whole seconds, in the header and in the wallet error body alike.
      const seconds = (WAYSTONE_WINDOW_MS - 60_000) / 1000;
      expect(refused.retryAfter).toBe(String(seconds));
      expect(refused.body).toEqual({
        statusCode: 429,
        code: 'WaystoneRateLimited',
        message: 'WaystoneRateLimited',
        userMessage: 'Too many requests for the regtest experiment. Please try again later.',
        retryable: true,
        retryAfter: seconds,
      });
      // The other account and the other route have budgets of their own; an answer within the budget carries no wait.
      const unthrottled = await call(baseUrl, PREPARE, { publicKey: PUBLIC_KEY }, 'password-token');
      expect([unthrottled.status, unthrottled.retryAfter, 'retryAfter' in unthrottled.body]).toEqual([
        200,
        null,
        false,
      ]);
      const prepared = (await call(baseUrl, PREPARE, { publicKey: PUBLIC_KEY }, 'password-token')).body;
      const verified = await call(baseUrl, VERIFY, verifyBody(prepared));
      expect([verified.status, verified.retryAfter, 'retryAfter' in verified.body]).toEqual([200, null, false]);
      for (let n = 1; n < WAYSTONE_VERIFIES_PER_HOUR; n++) {
        limiter.take('verify', account);
      }
      jest.setSystemTime(1_000_000 + 90_500);
      const verify = await call(baseUrl, VERIFY, verifyBody(prepared));
      expect([verify.status, verify.body.code]).toEqual([429, 'WaystoneRateLimited']);
      // The oldest counted verify was at 1_060_000 ms: 3600 s - 30.5 s, rounded up to whole seconds.
      expect([verify.retryAfter, verify.body.retryAfter]).toEqual(['3570', 3570]);
    } finally {
      await app.close();
      jest.useRealTimers();
    }
  });

  it.each(Object.keys(ACCOUNTS))(
    'gives a %s account without budget the same retryAfter in the body and the header on both routes',
    async (token) => {
      jest.useFakeTimers({ now: 2_000_000, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
      const { app, baseUrl, limiter } = await start(true);
      try {
        const account = ACCOUNTS[token].id;
        for (let n = 0; n < WAYSTONE_PREPARES_PER_HOUR; n++) {
          limiter.take('prepare', account);
        }
        for (let n = 0; n < WAYSTONE_VERIFIES_PER_HOUR; n++) {
          limiter.take('verify', account);
        }
        jest.setSystemTime(2_000_000 + 1_500);
        const prepared = new WaystoneRegtestService().prepare(PUBLIC_KEY);
        for (const [path, body] of [
          [PREPARE, { publicKey: PUBLIC_KEY }],
          [VERIFY, verifyBody(prepared)],
        ] as const) {
          const refused = await call(baseUrl, path, body, token);
          expect([refused.status, refused.body.code, refused.cache]).toEqual([429, 'WaystoneRateLimited', 'no-store']);
          // 3600 s - 1.5 s, rounded up to whole seconds.
          expect([refused.retryAfter, refused.body.retryAfter]).toEqual(['3599', 3599]);
        }
      } finally {
        await app.close();
        jest.useRealTimers();
      }
    },
  );

  it('answers 403 WaystoneRegtestUnavailable where BitcoinRegtest is not served, after the budget', async () => {
    const { app, accounts, baseUrl, limiter } = await start(true, 'prd');
    const take = jest.spyOn(limiter, 'take');
    try {
      const prepare = await call(baseUrl, PREPARE, { publicKey: PUBLIC_KEY });
      expect([prepare.status, prepare.body.code, prepare.cache]).toEqual([
        403,
        'WaystoneRegtestUnavailable',
        'no-store',
      ]);
      const prepared = new WaystoneRegtestService().prepare(PUBLIC_KEY);
      const verify = await call(baseUrl, VERIFY, verifyBody(prepared), 'password-token');
      expect([verify.status, verify.body.code]).toEqual([403, 'WaystoneRegtestUnavailable']);
      expect(accounts.requireAccountId).toHaveBeenCalledTimes(2);
      expect(take).toHaveBeenCalledTimes(2);
      // The budget comes first: an account without budget gets 429, not 403.
      for (let n = 1; n < WAYSTONE_PREPARES_PER_HOUR; n++) {
        limiter.take('prepare', ACCOUNTS['prf-token'].id);
      }
      expect((await call(baseUrl, PREPARE, { publicKey: PUBLIC_KEY })).body.code).toBe('WaystoneRateLimited');
    } finally {
      await app.close();
    }
  });

  it('answers 403 WaystoneRegtestUnavailable without an ENVIRONMENT, after the session and the budget', async () => {
    const { app, accounts, baseUrl, limiter } = await start(true, null);
    const take = jest.spyOn(limiter, 'take');
    try {
      const prepare = await call(baseUrl, PREPARE, { publicKey: PUBLIC_KEY });
      expect([prepare.status, prepare.body.code, prepare.cache]).toEqual([
        403,
        'WaystoneRegtestUnavailable',
        'no-store',
      ]);
      expect(accounts.requireAccountId).toHaveBeenCalledTimes(1);
      expect(take.mock.calls).toEqual([['prepare', ACCOUNTS['prf-token'].id]]);
    } finally {
      await app.close();
    }
  });

  it.each(['stg', 'dev', 'loc'])('answers on %s, where BitcoinRegtest is served', async (environment) => {
    const { app, baseUrl } = await start(true, environment);
    try {
      expect((await call(baseUrl, PREPARE, { publicKey: PUBLIC_KEY })).status).toBe(200);
    } finally {
      await app.close();
    }
  });
});
