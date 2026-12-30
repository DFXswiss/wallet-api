import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { QueryFailedError, DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WALLET_ERROR_CATALOG } from '../../src/common/wallet-error-catalog';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { NETWORK_MODE_NEEDS_EXPERT_MODE } from '../../src/migrations/1799284000000-WalletExpertNetworkMode';
import { WalletSettingsController } from '../../src/wallet-settings/wallet-settings.controller';
import {
  SETTINGS_READS_PER_HOUR,
  SETTINGS_WINDOW_MS,
  SETTINGS_WRITES_PER_HOUR,
  WalletSettingsLimiter,
} from '../../src/wallet-settings/wallet-settings.limiter';
import { WalletSettingsModule } from '../../src/wallet-settings/wallet-settings.module';
import {
  DEFAULT_WALLET_CURRENCY,
  DEFAULT_WALLET_SETTINGS,
  READ_SETTINGS_SQL,
  WRITE_SETTINGS_SQL,
  WalletSettingsService,
  isNetworkModeWithoutExpertMode,
} from '../../src/wallet-settings/wallet-settings.service';
import { featuresWith } from '../wallet-features.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e2';

type Row = { currency: string; expert_mode: boolean; network_mode: string };

/** The refusal of the check of the network mode, as the pg driver reports it through TypeORM. */
function checkViolation(constraint = NETWORK_MODE_NEEDS_EXPERT_MODE): QueryFailedError {
  return new QueryFailedError(WRITE_SETTINGS_SQL, [], Object.assign(new Error('check'), { code: '23514', constraint }));
}

/**
 * The database of the routes: `stored` is the account's row (none: never changed). A write answers what the statement
 * would store from the given fields (null keeps the stored value, defaults for a new row), and `refuse` makes it fail.
 */
async function start(enabled: boolean, stored: Row[] = [], refuse?: unknown) {
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT) };
  const dataSource = {
    query: jest.fn(async (sql: string, parameters: unknown[]) => {
      if (sql !== WRITE_SETTINGS_SQL) {
        return stored;
      }
      if (refuse) {
        throw refuse;
      }
      const [, currency, expertMode, networkMode] = parameters as [
        string,
        string | null,
        boolean | null,
        string | null,
      ];
      const base = stored[0] ?? { currency: 'CHF', expert_mode: false, network_mode: 'mainnet' };
      return [
        {
          currency: currency ?? base.currency,
          expert_mode: expertMode ?? base.expert_mode,
          network_mode: networkMode ?? (expertMode === false ? 'mainnet' : base.network_mode),
        },
      ];
    }),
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

const call = async (baseUrl: string, method: 'GET' | 'POST', body?: unknown, session = true, raw?: string) => {
  const response = await fetch(`${baseUrl}/v1/wallet/settings`, {
    method,
    headers: { 'content-type': 'application/json', ...(session ? { authorization: 'Bearer good-token' } : {}) },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await response.text();
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    retryAfter: response.headers.get('retry-after'),
    body: text ? JSON.parse(text) : undefined,
  };
};

const STORED: Row = { currency: 'USD', expert_mode: true, network_mode: 'testnet' };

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
          ['POST', { expertMode: true, unknown: 1 }],
          ['POST', {}],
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

  it('answers the defaults without a stored row, and the stored settings otherwise, never cached', async () => {
    expect(DEFAULT_WALLET_SETTINGS).toEqual({ currency: 'CHF', expertMode: false, networkMode: 'mainnet' });
    expect(DEFAULT_WALLET_CURRENCY).toBe('CHF');
    const empty = await start(true);
    try {
      expect(await call(empty.baseUrl, 'GET')).toMatchObject({
        status: 200,
        cache: 'no-store',
        body: { currency: 'CHF', expertMode: false, networkMode: 'mainnet' },
      });
      expect(empty.dataSource.query.mock.calls).toEqual([[READ_SETTINGS_SQL, [ACCOUNT]]]);
    } finally {
      await empty.app.close();
    }
    const stored = await start(true, [STORED]);
    try {
      const answer = await call(stored.baseUrl, 'GET');
      expect(answer).toMatchObject({ status: 200 });
      expect(answer.body).toEqual({ currency: 'USD', expertMode: true, networkMode: 'testnet' });
    } finally {
      await stored.app.close();
    }
  });

  it('answers the defaults of the new fields for a row stored before them', async () => {
    // A row of the currency alone gets its columns' defaults from the migration; the answer has every field.
    const { app, baseUrl } = await start(true, [{ currency: 'EUR', expert_mode: false, network_mode: 'mainnet' }]);
    try {
      expect((await call(baseUrl, 'GET')).body).toEqual({ currency: 'EUR', expertMode: false, networkMode: 'mainnet' });
    } finally {
      await app.close();
    }
  });

  it.each([
    [
      'the currency',
      { currency: 'EUR' },
      ['EUR', null, null],
      { currency: 'EUR', expertMode: true, networkMode: 'testnet' },
    ],
    [
      'the expert mode on',
      { expertMode: true },
      [null, true, null],
      { currency: 'USD', expertMode: true, networkMode: 'testnet' },
    ],
    [
      'the network mode',
      { networkMode: 'mainnet' },
      [null, null, 'mainnet'],
      { currency: 'USD', expertMode: true, networkMode: 'mainnet' },
    ],
    [
      'the expert mode off, which puts the network mode back to mainnet',
      { expertMode: false },
      [null, false, null],
      { currency: 'USD', expertMode: false, networkMode: 'mainnet' },
    ],
    [
      'every field at once',
      { currency: 'CHF', expertMode: true, networkMode: 'testnet' },
      ['CHF', true, 'testnet'],
      { currency: 'CHF', expertMode: true, networkMode: 'testnet' },
    ],
  ])(
    'stores a change of %s with one statement and answers all settings after it',
    async (_case, body, given, after) => {
      const { app, dataSource, baseUrl } = await start(true, [STORED]);
      try {
        const answer = await call(baseUrl, 'POST', body);
        expect(answer).toMatchObject({ status: 200, cache: 'no-store' });
        expect(answer.body).toEqual(after);
        // One statement, with null for every field the change does not name: no read before the write.
        expect(dataSource.query.mock.calls).toEqual([[WRITE_SETTINGS_SQL, [ACCOUNT, ...given]]]);
      } finally {
        await app.close();
      }
    },
  );

  it.each(['CHF', 'EUR', 'USD'])(
    'stores %s for an account without a row and answers the defaults beside it',
    async (currency) => {
      const { app, dataSource, baseUrl } = await start(true);
      try {
        expect(await call(baseUrl, 'POST', { currency })).toMatchObject({
          status: 200,
          body: { currency, expertMode: false, networkMode: 'mainnet' },
        });
        expect(dataSource.query.mock.calls).toEqual([[WRITE_SETTINGS_SQL, [ACCOUNT, currency, null, null]]]);
      } finally {
        await app.close();
      }
    },
  );

  it.each([
    ['an empty body', {}, 'SettingsEmpty'],
    ['no body at all', undefined, 'SettingsEmpty'],
    ['an unknown field', { currency: 'EUR', theme: 'dark' }, 'BadRequest'],
    ['an unknown field alone', { theme: 'dark' }, 'BadRequest'],
    ['a field of another route', { name: 'x' }, 'BadRequest'],
    ['a list', [{ currency: 'EUR' }], 'BadRequest'],
    ['a number as currency', { currency: 1 }, 'CurrencyInvalid'],
    ['null as currency', { currency: null }, 'CurrencyInvalid'],
    ['a currency in lower case', { currency: 'eur' }, 'CurrencyInvalid'],
    ['another currency', { currency: 'GBP' }, 'CurrencyInvalid'],
    ['a padded currency', { currency: ' EUR' }, 'CurrencyInvalid'],
    ['a string as expert mode', { expertMode: 'true' }, 'ExpertModeInvalid'],
    ['a number as expert mode', { expertMode: 1 }, 'ExpertModeInvalid'],
    ['null as expert mode', { expertMode: null }, 'ExpertModeInvalid'],
    ['another network mode', { networkMode: 'regtest' }, 'NetworkModeInvalid'],
    ['a network mode in capitals', { networkMode: 'TESTNET' }, 'NetworkModeInvalid'],
    ['a boolean as network mode', { networkMode: true }, 'NetworkModeInvalid'],
    ['null as network mode', { networkMode: null }, 'NetworkModeInvalid'],
    [
      'a bad currency before a bad expert mode',
      { currency: 'x', expertMode: 'x', networkMode: 'x' },
      'CurrencyInvalid',
    ],
    ['a bad expert mode before a bad network mode', { expertMode: 'x', networkMode: 'x' }, 'ExpertModeInvalid'],
  ])('answers 400 for %s and stores nothing', async (_case, body, code) => {
    const { app, dataSource, baseUrl } = await start(true);
    try {
      const answer = await call(baseUrl, 'POST', body);
      expect([answer.status, answer.body.code]).toEqual([400, code]);
      expect(dataSource.query).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('names the refused field without echoing its value', async () => {
    const { app, baseUrl } = await start(true);
    try {
      const answer = await call(baseUrl, 'POST', { expertMode: true, secretField: 'do-not-echo' });
      expect(answer.body).toMatchObject({ statusCode: 400, code: 'BadRequest' });
      expect(JSON.stringify(answer.body)).toContain('secretField');
      expect(JSON.stringify(answer.body)).not.toContain('do-not-echo');
    } finally {
      await app.close();
    }
  });

  it('answers 400 NetworkModeRequiresExpertMode when the check of the database refuses testnet', async () => {
    const { app, dataSource, baseUrl } = await start(true, [], checkViolation());
    try {
      for (const body of [{ networkMode: 'testnet' }, { expertMode: false, networkMode: 'testnet' }]) {
        const answer = await call(baseUrl, 'POST', body);
        expect(answer.status).toBe(400);
        expect(answer.body).toEqual({
          statusCode: 400,
          code: 'NetworkModeRequiresExpertMode',
          message: 'NetworkModeRequiresExpertMode',
          ...WALLET_ERROR_CATALOG.NetworkModeRequiresExpertMode,
        });
      }
      expect(dataSource.query).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('keeps every other failure of the database a server error', async () => {
    for (const failure of [checkViolation('CHK_wallet_account_setting_currency'), new Error('connection lost')]) {
      const { app, baseUrl } = await start(true, [], failure);
      try {
        expect((await call(baseUrl, 'POST', { networkMode: 'testnet' })).status).toBe(500);
      } finally {
        await app.close();
      }
    }
  });

  it('tells the check of the network mode from every other refusal', () => {
    const pg = { code: '23514', constraint: NETWORK_MODE_NEEDS_EXPERT_MODE };
    expect(isNetworkModeWithoutExpertMode(checkViolation())).toBe(true);
    expect(isNetworkModeWithoutExpertMode(pg)).toBe(true);
    for (const other of [
      checkViolation('CHK_wallet_account_setting_network_mode'),
      { code: '23505', constraint: NETWORK_MODE_NEEDS_EXPERT_MODE },
      { driverError: null },
      new Error('x'),
      null,
      undefined,
      'text',
    ]) {
      expect(isNetworkModeWithoutExpertMode(other)).toBe(false);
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
      const refused = await call(baseUrl, 'POST', { expertMode: true });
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

describe('WalletSettingsService without HTTP', () => {
  it('refuses a change without a field, also one whose fields are all undefined', async () => {
    const query = jest.fn();
    const service = new WalletSettingsService({ query } as unknown as DataSource);
    for (const body of [{}, { currency: undefined, expertMode: undefined, networkMode: undefined }]) {
      await expect(service.update(ACCOUNT, body)).rejects.toMatchObject({ response: { code: 'SettingsEmpty' } });
    }
    expect(query).not.toHaveBeenCalled();
  });
});
