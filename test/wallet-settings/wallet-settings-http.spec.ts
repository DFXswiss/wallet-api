import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletSettingsController } from '../../src/wallet-settings/wallet-settings.controller';
import {
  SETTINGS_READS_PER_HOUR,
  SETTINGS_WINDOW_MS,
  SETTINGS_WRITES_PER_HOUR,
  WalletSettingsLimiter,
} from '../../src/wallet-settings/wallet-settings.limiter';
import { WalletSettingsModule } from '../../src/wallet-settings/wallet-settings.module';
import {
  READ_SETTINGS_SQL,
  WRITE_SETTINGS_SQL,
  WalletSettingsService,
} from '../../src/wallet-settings/wallet-settings.service';
import { featuresWith } from '../wallet-features.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e2';

async function start(enabled: boolean, stored: { currency: string }[] = []) {
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT) };
  const dataSource = {
    query: jest.fn(async (sql: string, parameters: unknown[]) =>
      sql === WRITE_SETTINGS_SQL ? [{ currency: parameters[1] }] : stored,
    ),
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [WalletSettingsController],
    providers: [
      { provide: WalletFeatures, useValue: featuresWith({ walletSettings: enabled }) },
      { provide: SessionAccountService, useValue: accounts },
      { provide: DataSource, useValue: dataSource },
      WalletSettingsService,
      WalletSettingsLimiter,
      SessionGuard,
      WalletFeatureGuard,
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('v1');
  // The pipe of the service (src/app-setup.ts).
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  app.useGlobalFilters(new WalletExceptionFilter());
  await app.listen(0, '127.0.0.1');
  return { app, accounts, dataSource, baseUrl: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

const call = async (baseUrl: string, method: 'GET' | 'POST', body?: unknown, session = true) => {
  const response = await fetch(`${baseUrl}/v1/wallet/settings`, {
    method,
    headers: { 'content-type': 'application/json', ...(session ? { authorization: 'Bearer good-token' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    retryAfter: response.headers.get('retry-after'),
    body: text ? JSON.parse(text) : undefined,
  };
};

describe('/v1/wallet/settings (feature walletSettings)', () => {
  it('is a module of the service', () => {
    expect(Reflect.getMetadata('controllers', WalletSettingsModule)).toEqual([WalletSettingsController]);
  });

  it('answers 403 WalletFeatureDisabled while the feature is off, before the session and the database', async () => {
    const { app, accounts, dataSource, baseUrl } = await start(false);
    try {
      for (const session of [false, true]) {
        for (const [method, body] of [
          ['GET', undefined],
          ['POST', { currency: 'EUR' }],
          ['POST', { currency: 5 }],
        ] as const) {
          const answer = await call(baseUrl, method, body, session);
          expect([answer.status, answer.body.code]).toEqual([403, 'WalletFeatureDisabled']);
        }
      }
      expect(accounts.requireAccountId).not.toHaveBeenCalled();
      expect(dataSource.query).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('needs a session while the feature is on', async () => {
    const { app, dataSource, baseUrl } = await start(true);
    try {
      for (const method of ['GET', 'POST'] as const) {
        const answer = await call(baseUrl, method, method === 'POST' ? { currency: 'EUR' } : undefined, false);
        expect([answer.status, answer.body.code]).toEqual([401, 'SessionRequired']);
      }
      expect(dataSource.query).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('answers CHF without a stored setting, and the stored currency otherwise, never cached', async () => {
    const empty = await start(true);
    try {
      expect(await call(empty.baseUrl, 'GET')).toMatchObject({
        status: 200,
        cache: 'no-store',
        body: { currency: 'CHF' },
      });
      expect(empty.dataSource.query.mock.calls).toEqual([[READ_SETTINGS_SQL, [ACCOUNT]]]);
    } finally {
      await empty.app.close();
    }
    const stored = await start(true, [{ currency: 'USD' }]);
    try {
      expect(await call(stored.baseUrl, 'GET')).toMatchObject({ status: 200, body: { currency: 'USD' } });
    } finally {
      await stored.app.close();
    }
  });

  it.each(['CHF', 'EUR', 'USD'])('stores %s for the session account and answers it with 200', async (currency) => {
    const { app, dataSource, baseUrl } = await start(true);
    try {
      expect(await call(baseUrl, 'POST', { currency, other: 'ignored' })).toMatchObject({
        status: 200,
        cache: 'no-store',
        body: { currency },
      });
      expect(dataSource.query.mock.calls).toEqual([[WRITE_SETTINGS_SQL, [ACCOUNT, currency]]]);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['without currency', {}, 'BadRequest'],
    ['with a number', { currency: 1 }, 'BadRequest'],
    ['with null', { currency: null }, 'BadRequest'],
    ['with lower case', { currency: 'eur' }, 'CurrencyInvalid'],
    ['with another currency', { currency: 'GBP' }, 'CurrencyInvalid'],
    ['with padding', { currency: ' EUR' }, 'CurrencyInvalid'],
  ])('answers 400 for a change %s and stores nothing', async (_case, body, code) => {
    const { app, dataSource, baseUrl } = await start(true);
    try {
      const answer = await call(baseUrl, 'POST', body);
      expect([answer.status, answer.body.code]).toEqual([400, code]);
      expect(dataSource.query).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('answers 429 WalletSettingsRateLimited with Retry-After once the account used its budget', async () => {
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const { app, dataSource, baseUrl } = await start(true);
    try {
      const limiter = app.get(WalletSettingsLimiter);
      for (let n = 0; n < SETTINGS_WRITES_PER_HOUR; n++) {
        expect(limiter.take('write', ACCOUNT)).toBeUndefined();
      }
      jest.setSystemTime(1_000_000 + 60_000);
      const refused = await call(baseUrl, 'POST', { currency: 'EUR' });
      expect([refused.status, refused.body.code]).toEqual([429, 'WalletSettingsRateLimited']);
      expect(refused.retryAfter).toBe(String((SETTINGS_WINDOW_MS - 60_000) / 1000));
      expect(dataSource.query).not.toHaveBeenCalled();
      // Reads have a budget of their own.
      expect((await call(baseUrl, 'GET')).status).toBe(200);
      for (let n = 1; n < SETTINGS_READS_PER_HOUR; n++) {
        limiter.take('read', ACCOUNT);
      }
      const read = await call(baseUrl, 'GET');
      expect([read.status, read.body.code]).toEqual([429, 'WalletSettingsRateLimited']);
      // Another account is not affected.
      expect(limiter.take('read', 'other')).toBeUndefined();
    } finally {
      await app.close();
      jest.useRealTimers();
    }
  });
});
