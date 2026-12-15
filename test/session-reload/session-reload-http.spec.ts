import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import {
  SessionService,
  WALLET_SESSION_IDLE_SECONDS,
  WALLET_SESSION_TOUCH_SECONDS,
} from '../../src/auth/session.service';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { SessionReloadController } from '../../src/session-reload/session-reload.controller';
import { SessionReloadModule } from '../../src/session-reload/session-reload.module';
import {
  RELOAD_SECRET_BYTES,
  RELOAD_SECRET_SQL,
  SessionReloadService,
  USE_SESSION_SQL,
} from '../../src/session-reload/session-reload.service';
import { featuresWith } from '../wallet-features.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const SESSION_ID = '5b2f1d94-2b5a-4f45-bca2-4a2e7f9e20e1';
const SECRET = 'session-reload-http-spec-secret-with-32-chars';
const STORED = Buffer.alloc(RELOAD_SECRET_BYTES, 7);

const sessions = new SessionService(new JwtService(), new ConfigService({ WALLET_SESSION_SECRET: SECRET }));

async function start(enabled: boolean, rows: { reload_secret: Buffer }[]) {
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT) };
  const dataSource = { query: jest.fn(async () => [rows, rows.length]) };
  const moduleRef = await Test.createTestingModule({
    controllers: [SessionReloadController],
    providers: [
      { provide: WalletFeatures, useValue: featuresWith({ sessionReloadSecret: enabled }) },
      { provide: SessionAccountService, useValue: accounts },
      { provide: SessionService, useValue: sessions },
      { provide: DataSource, useValue: dataSource },
      SessionReloadService,
      SessionGuard,
      WalletFeatureGuard,
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('v1');
  app.useGlobalFilters(new WalletExceptionFilter());
  await app.listen(0, '127.0.0.1');
  return { app, accounts, dataSource, baseUrl: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

describe('POST /v1/wallet/session/reload-secret', () => {
  const token = sessions.sign(ACCOUNT, SESSION_ID);
  const post = (baseUrl: string, authorization?: string) =>
    fetch(`${baseUrl}/v1/wallet/session/reload-secret`, {
      method: 'POST',
      headers: authorization ? { authorization } : {},
    });

  it('is a module of the service', () => {
    expect(SessionReloadModule).toBeDefined();
  });

  it('answers 403 WalletFeatureDisabled while the feature is off, before the session and the database', async () => {
    const { app, accounts, dataSource, baseUrl } = await start(false, [{ reload_secret: STORED }]);
    try {
      const response = await post(baseUrl, `Bearer ${token}`);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        statusCode: 403,
        code: 'WalletFeatureDisabled',
        message: 'WalletFeatureDisabled',
      });
      expect((await post(baseUrl)).status).toBe(403);
      expect(accounts.requireAccountId).not.toHaveBeenCalled();
      expect(dataSource.query).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('needs a session while the feature is on', async () => {
    const { app, dataSource, baseUrl } = await start(true, [{ reload_secret: STORED }]);
    try {
      const anonymous = await post(baseUrl);
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toMatchObject({ code: 'SessionRequired' });
      expect(dataSource.query).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('answers the stored secret of the token session as base64url, never cached', async () => {
    const { app, dataSource, baseUrl } = await start(true, [{ reload_secret: STORED }]);
    try {
      const response = await post(baseUrl, `Bearer ${token}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ secret: STORED.toString('base64url') });
      expect(dataSource.query).toHaveBeenCalledTimes(1);
      const [sql, parameters] = dataSource.query.mock.calls[0] as unknown as [string, unknown[]];
      expect(sql).toBe(RELOAD_SECRET_SQL);
      // The session and account come from the token; the third value is a fresh candidate of 32 random bytes.
      expect(parameters.slice(0, 2)).toEqual([SESSION_ID, ACCOUNT]);
      expect(Buffer.isBuffer(parameters[2])).toBe(true);
      expect((parameters[2] as Buffer).length).toBe(RELOAD_SECRET_BYTES);
      // The fourth is the idle limit of the secret (SEC-260).
      expect(parameters[3]).toBe(WALLET_SESSION_IDLE_SECONDS);
      expect(parameters).toHaveLength(4);
    } finally {
      await app.close();
    }
  });

  it('answers 401 SessionInvalid when the session row is no longer live or idle past the limit', async () => {
    const { app, baseUrl } = await start(true, []);
    try {
      const response = await post(baseUrl, `Bearer ${token}`);
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ code: 'SessionInvalid' });
    } finally {
      await app.close();
    }
  });
});

describe('POST /v1/wallet/session/activity (SEC-260)', () => {
  const token = sessions.sign(ACCOUNT, SESSION_ID);
  // USE_SESSION_SQL is a SELECT: the driver answers its rows alone.
  async function startActivity(enabled: boolean, rows: unknown[]) {
    const context = await start(enabled, []);
    context.dataSource.query.mockImplementation(async () => rows as never);
    return context;
  }
  const post = (baseUrl: string, authorization?: string) =>
    fetch(`${baseUrl}/v1/wallet/session/activity`, {
      method: 'POST',
      headers: authorization ? { authorization } : {},
    });

  it('belongs to no switch: records the use also while sessionReloadSecret is off', async () => {
    const { app, accounts, dataSource, baseUrl } = await startActivity(false, [{ '?column?': 1 }]);
    try {
      const response = await post(baseUrl, `Bearer ${token}`);
      expect(response.status).toBe(204);
      expect(accounts.requireAccountId).toHaveBeenCalledWith(token);
      expect(dataSource.query).toHaveBeenCalledTimes(1);
      // The reload secret itself stays behind its switch.
      const secret = await fetch(`${baseUrl}/v1/wallet/session/reload-secret`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(secret.status).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('needs a session while the feature is on', async () => {
    const { app, dataSource, baseUrl } = await startActivity(true, [{ '?column?': 1 }]);
    try {
      const anonymous = await post(baseUrl);
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toMatchObject({ code: 'SessionRequired' });
      expect(dataSource.query).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('records a use of the token session with the idle limit and the write step: 204, never cached', async () => {
    const { app, accounts, dataSource, baseUrl } = await startActivity(true, [{ '?column?': 1 }]);
    try {
      const response = await post(baseUrl, `Bearer ${token}`);
      expect(response.status).toBe(204);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toBe('');
      expect(accounts.requireAccountId).toHaveBeenCalledWith(token);
      expect(dataSource.query).toHaveBeenCalledTimes(1);
      expect(dataSource.query).toHaveBeenCalledWith(USE_SESSION_SQL, [
        SESSION_ID,
        ACCOUNT,
        WALLET_SESSION_IDLE_SECONDS,
        WALLET_SESSION_TOUCH_SECONDS,
      ]);
    } finally {
      await app.close();
    }
  });

  it('answers 401 SessionInvalid when the session row is no longer live', async () => {
    const { app, baseUrl } = await startActivity(true, []);
    try {
      const response = await post(baseUrl, `Bearer ${token}`);
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ code: 'SessionInvalid' });
    } finally {
      await app.close();
    }
  });
});

describe('SessionReloadService', () => {
  it('refuses a token it cannot verify before it records a use', async () => {
    const dataSource = { query: jest.fn() };
    const service = new SessionReloadService(sessions, dataSource as unknown as DataSource);
    await expect(service.recordUse('not-a-token')).rejects.toMatchObject({ response: { code: 'SessionInvalid' } });
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it('refuses a token it cannot verify before it reads the database', async () => {
    const dataSource = { query: jest.fn() };
    const service = new SessionReloadService(sessions, dataSource as unknown as DataSource);
    await expect(service.secret('not-a-token')).rejects.toMatchObject({ response: { code: 'SessionInvalid' } });
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it('draws a new candidate for every call', async () => {
    const dataSource = { query: jest.fn(async () => [[{ reload_secret: STORED }], 1]) };
    const service = new SessionReloadService(sessions, dataSource as unknown as DataSource);
    const token = sessions.sign(ACCOUNT, SESSION_ID);
    await service.secret(token);
    await service.secret(token);
    const candidates = dataSource.query.mock.calls.map((call) => (call as unknown as [string, Buffer[]])[1][2]);
    expect(candidates[0].equals(candidates[1])).toBe(false);
  });
});
