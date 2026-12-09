import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { FiatController } from '../../src/fiat/fiat.controller';
import { FiatModule } from '../../src/fiat/fiat.module';
import { FiatStore } from '../../src/fiat/fiat.store';
import { FiatService, answer } from '../../src/fiat/fiat.service';
import { featuresWith } from '../wallet-features.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const iso = (offsetMs: number) => new Date(NOW - offsetMs).toISOString();

async function start(enabled: boolean, store: Pick<FiatStore, 'account'>) {
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT) };
  const moduleRef = await Test.createTestingModule({
    controllers: [FiatController],
    providers: [
      { provide: WalletFeatures, useValue: featuresWith({ fiatBalances: enabled }) },
      { provide: SessionAccountService, useValue: accounts },
      { provide: FiatStore, useValue: store },
      FiatService,
      SessionGuard,
      WalletFeatureGuard,
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  app.setGlobalPrefix('v1');
  app.useGlobalFilters(new WalletExceptionFilter());
  await app.listen(0, '127.0.0.1');
  return { app, accounts, baseUrl: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

describe('GET /v1/wallet/fiat', () => {
  it('is a module of the service', () => {
    expect(FiatModule).toBeDefined();
  });

  it('answers 403 WalletFeatureDisabled while the feature is off, before the session and the database', async () => {
    const store = { account: jest.fn() };
    const { app, accounts, baseUrl } = await start(false, store);
    try {
      const response = await fetch(`${baseUrl}/v1/wallet/fiat`, { headers: { authorization: 'Bearer token' } });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        statusCode: 403,
        code: 'WalletFeatureDisabled',
        message: 'WalletFeatureDisabled',
      });
      expect((await fetch(`${baseUrl}/v1/wallet/fiat`)).status).toBe(403);
      expect(accounts.requireAccountId).not.toHaveBeenCalled();
      expect(store.account).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('needs a session while the feature is on, and answers the account from the database', async () => {
    const store = { account: jest.fn(async () => ({ link: null, balances: [] })) };
    const { app, baseUrl } = await start(true, store);
    try {
      const anonymous = await fetch(`${baseUrl}/v1/wallet/fiat`);
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toMatchObject({ code: 'SessionRequired' });
      const response = await fetch(`${baseUrl}/v1/wallet/fiat`, { headers: { authorization: 'Bearer token' } });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ syncedAt: null, state: 'notLinked', balances: [] });
      expect(store.account).toHaveBeenCalledWith(ACCOUNT);
    } finally {
      await app.close();
    }
  });
});

describe('the fiat answer', () => {
  it('is notLinked without an active link, notSynced before the first sync', () => {
    expect(answer({ link: null, balances: [] }, NOW)).toEqual({ syncedAt: null, state: 'notLinked', balances: [] });
    for (const state of ['revoking', 'refused', 'revoked']) {
      expect(answer({ link: { state, syncedAt: new Date(NOW) }, balances: [] }, NOW).state).toBe('notLinked');
    }
    expect(answer({ link: { state: 'active', syncedAt: null }, balances: [] }, NOW)).toEqual({
      syncedAt: null,
      state: 'notSynced',
      balances: [],
    });
  });

  it('answers EUR then CHF with total = available + reserved, pending apart, and the age of each', () => {
    const rows = {
      link: { state: 'active', syncedAt: new Date(NOW - 60_000) },
      balances: [
        { currency: 'CHF', available: '0.00', reserved: '0.00', pending: '12.40', syncedAt: new Date(NOW - 600_000) },
        { currency: 'EUR', available: '120.50', reserved: '30.00', pending: '0.00', syncedAt: new Date(NOW - 60_000) },
      ],
    };
    expect(answer(rows, NOW)).toEqual({
      syncedAt: iso(60_000),
      state: 'ok',
      balances: [
        {
          currency: 'EUR',
          available: '120.50',
          reserved: '30.00',
          pending: '0.00',
          total: '150.50',
          state: 'ok',
          syncedAt: iso(60_000),
        },
        {
          currency: 'CHF',
          available: '0.00',
          reserved: '0.00',
          pending: '12.40',
          total: '0.00',
          state: 'stale',
          syncedAt: iso(600_000),
        },
      ],
    });
  });

  it('is stale once the last sync is older than five minutes, and leaves out a currency without a row', () => {
    const rows = {
      link: { state: 'active', syncedAt: new Date(NOW - 300_001) },
      balances: [{ currency: 'EUR', available: '1', reserved: '2', pending: '0', syncedAt: new Date(NOW - 300_001) }],
    };
    const result = answer(rows, NOW);
    expect(result.state).toBe('stale');
    expect(result.balances.map((balance) => [balance.currency, balance.total, balance.state])).toEqual([
      ['EUR', '3.00', 'stale'],
    ]);
  });

  it('reads the store through the service with the current time by default', async () => {
    const store = { account: jest.fn(async () => ({ link: { state: 'active', syncedAt: null }, balances: [] })) };
    await expect(new FiatService(store as unknown as FiatStore).balances(ACCOUNT)).resolves.toMatchObject({
      state: 'notSynced',
    });
  });
});
