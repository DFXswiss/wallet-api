import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { DfxHistoryController, DfxLinkController } from '../../src/dfx-history/dfx-history.controller';
import { DfxHistoryLimiter } from '../../src/dfx-history/dfx-history-limiter';
import { DfxHistoryService } from '../../src/dfx-history/dfx-history.service';
import { featuresWith } from '../wallet-features.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn } from '../wallet-networks.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f2';
const CREDENTIAL = `dfxh_${'C'.repeat(43)}`;

const ROUTES: { method: string; path: string; body?: unknown }[] = [
  { method: 'GET', path: '/v1/wallet/dfx-link' },
  { method: 'PUT', path: '/v1/wallet/dfx-link', body: { credential: CREDENTIAL } },
  { method: 'POST', path: '/v1/wallet/dfx-link/delete' },
  { method: 'GET', path: '/v1/wallet/history?limit=5' },
  { method: 'GET', path: '/v1/wallet/history/d-T1' },
];

/** The five DFX history routes over HTTP with the real guards, in both positions of the feature `dfxHistory`. */
describe('DFX history routes over HTTP', () => {
  const service = {
    link: jest.fn(async () => ({ state: 'none' })),
    saveLink: jest.fn(async () => ({ state: 'active' })),
    unlink: jest.fn(async () => undefined),
    page: jest.fn(async () => ({ entries: [], nextCursor: null, matchedAt: null })),
    entry: jest.fn(async () => ({ id: 'd-T1' })),
  };
  const sessions = { requireAccountId: jest.fn(async () => ACCOUNT) };
  let app: INestApplication | undefined;
  let baseUrl: string;

  async function start(dfxHistory: boolean): Promise<void> {
    await app?.close();
    const moduleRef = await Test.createTestingModule({
      controllers: [DfxLinkController, DfxHistoryController],
      providers: [
        { provide: WalletNetworks, useValue: allNetworksOn() },
        WalletFeatureGuard,
        SessionGuard,
        DfxHistoryLimiter,
        { provide: WalletFeatures, useValue: featuresWith({ dfxHistory }) },
        { provide: SessionAccountService, useValue: sessions },
        { provide: DfxHistoryService, useValue: service },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  const call = (route: (typeof ROUTES)[number], session: boolean) =>
    fetch(`${baseUrl}${route.path}`, {
      method: route.method,
      headers: {
        'content-type': 'application/json',
        ...(session ? { authorization: 'Bearer session-token' } : {}),
      },
      body: route.body === undefined ? undefined : JSON.stringify(route.body),
    });

  beforeEach(() => jest.clearAllMocks());

  afterAll(async () => {
    await app?.close();
  });

  it('answers 403 WalletFeatureDisabled on every route while the feature is off, before the session check', async () => {
    await start(false);
    for (const route of ROUTES) {
      for (const session of [false, true]) {
        const response = await call(route, session);
        expect([route.path, response.status]).toEqual([route.path, 403]);
        expect(await response.json()).toMatchObject({ code: 'WalletFeatureDisabled' });
      }
    }
    expect(sessions.requireAccountId).not.toHaveBeenCalled();
    for (const method of Object.values(service)) {
      expect(method).not.toHaveBeenCalled();
    }
  });

  it('checks the session and runs the routes while the feature is on', async () => {
    await start(true);
    for (const route of ROUTES) {
      const refused = await call(route, false);
      expect([route.path, refused.status]).toEqual([route.path, 401]);
      expect(await refused.json()).toMatchObject({ code: 'SessionRequired' });
      const answered = await call(route, true);
      expect([route.path, answered.status]).toEqual([route.path, route.method === 'POST' ? 204 : 200]);
    }
    expect(service.saveLink).toHaveBeenCalledWith(ACCOUNT, CREDENTIAL);
    expect(service.page).toHaveBeenCalledWith(ACCOUNT, '5', undefined);
    expect(service.entry).toHaveBeenCalledWith(ACCOUNT, 'd-T1');
  });
});
