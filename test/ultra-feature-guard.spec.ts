import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { AccountLimiter } from '../src/bitcoin/account-limiter';
import { BitcoinFamilyGuard } from '../src/bitcoin/bitcoin-family.guard';
import { PrepareLimiter } from '../src/bitcoin/prepare-limiter';
import { UltraController } from '../src/bitcoin/ultra/ultra.controller';
import { UltraService } from '../src/bitcoin/ultra/ultra.service';
import { UltraSignatureLimiter } from '../src/bitcoin/ultra/ultra-signature-limiter';
import { walletError } from '../src/common/wallet-error';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { WalletFamilies } from '../src/config/wallet-families';
import { WalletFeatureGuard } from '../src/config/wallet-feature.guard';
import { WALLET_FEATURES, WalletFeature, WalletFeatures } from '../src/config/wallet-features';
import { allFamiliesOff, allFamiliesOn } from './wallet-families.fixtures';
import { WalletNetworks } from '../src/config/wallet-networks';
import { allNetworksOn } from './wallet-networks.fixtures';

const VALID_TOKEN = 'valid-session-token';

function allFeatures(flag: boolean): Record<WalletFeature, boolean> {
  return Object.fromEntries(WALLET_FEATURES.map((feature) => [feature, flag])) as Record<WalletFeature, boolean>;
}
const ROUTES = ['descriptor/challenge', 'descriptor/delete', 'descriptor', 'account', 'prepare', 'combine', 'submit'];
const STATUS: Record<string, number> = { 'descriptor/delete': 204, descriptor: 201, prepare: 201 };

// The /v1/wallet/ultra routes over HTTP, with the global ValidationPipe and filter of src/main.ts. The order under
// test: bitcoin family switch, `ultra` feature switch, session, body validation, service.
describe.each<[string, WalletFamilies, boolean, string | null]>([
  ['family on, feature on', allFamiliesOn(), true, null],
  ['family on, feature off', allFamiliesOn(), false, 'WalletFeatureDisabled'],
  ['family off, feature on', allFamiliesOff(), true, 'WalletFamilyDisabled'],
  ['family off, feature off', allFamiliesOff(), false, 'WalletFamilyDisabled'],
])('/v1/wallet/ultra/:blockchain with the %s', (_state, families, ultra, refusal) => {
  let app: INestApplication;
  let baseUrl: string;
  const accounts = {
    requireAccountId: jest.fn(async (token: string) => {
      if (token !== VALID_TOKEN) {
        throw walletError(401, 'SessionInvalid');
      }
      return 'account';
    }),
  };
  const service = {
    challenge: jest.fn(async () => ({})),
    removeDescriptor: jest.fn(async () => undefined),
    registerDescriptor: jest.fn(async () => ({})),
    account: jest.fn(async () => ({ wallets: [] })),
    prepare: jest.fn(async () => ({})),
    combine: jest.fn(async () => ({})),
    submit: jest.fn(async () => ({ httpStatus: 200, body: {} })),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [UltraController],
      providers: [
        { provide: WalletFamilies, useValue: families },
        { provide: WalletNetworks, useValue: allNetworksOn(families) },
        // Every other feature is set to the opposite, so only `ultra` decides.
        { provide: WalletFeatures, useValue: new WalletFeatures({ ...allFeatures(!ultra), ultra }) },
        { provide: SessionAccountService, useValue: accounts },
        { provide: UltraService, useValue: service },
        AccountLimiter,
        PrepareLimiter,
        UltraSignatureLimiter,
        SessionGuard,
        BitcoinFamilyGuard,
        WalletFeatureGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(ROUTES)('POST %s', async (route) => {
    const response = await fetch(`${baseUrl}/v1/wallet/ultra/BitcoinRegtest/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${VALID_TOKEN}`, 'content-type': 'application/json' },
      // A body every route's validation accepts.
      body: JSON.stringify({ descriptor: 'd', id: 'i', destination: 'x', preparedId: 'p', psbts: [], psbt: 'x' }),
    });
    if (refusal !== null) {
      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe(refusal);
      // Refused before the session lookup and the service.
      expect(accounts.requireAccountId).not.toHaveBeenCalled();
      for (const method of Object.values(service)) {
        expect(method).not.toHaveBeenCalled();
      }
      return;
    }
    expect(response.status).toBe(STATUS[route] ?? 200);
    expect(accounts.requireAccountId).toHaveBeenCalledWith(VALID_TOKEN);
  });

  // A body each route's validation refuses.
  const INVALID_BODIES: Record<string, unknown> = {
    'descriptor/challenge': { descriptor: 42 },
    'descriptor/delete': { id: 42 },
    descriptor: { descriptor: 42 },
    account: { id: 42 },
    prepare: { id: 42, destination: 'x' },
    combine: { preparedId: 'p', psbts: 'x' },
    submit: { preparedId: 42, psbt: 'x' },
  };

  it.each(ROUTES)('POST %s with an invalid session: the switches first, then 401 SessionInvalid', async (route) => {
    const response = await fetch(`${baseUrl}/v1/wallet/ultra/BitcoinRegtest/${route}`, {
      method: 'POST',
      headers: { authorization: 'Bearer another-token', 'content-type': 'application/json' },
      body: JSON.stringify(INVALID_BODIES[route]),
    });
    const body = await response.json();
    expect(response.status).toBe(refusal === null ? 401 : 403);
    expect(body.code).toBe(refusal ?? 'SessionInvalid');
    if (refusal !== null) {
      expect(accounts.requireAccountId).not.toHaveBeenCalled();
    }
    for (const method of Object.values(service)) {
      expect(method).not.toHaveBeenCalled();
    }
  });

  it.each(ROUTES)('POST %s with an invalid body: the switches and the session first, then 400', async (route) => {
    const response = await fetch(`${baseUrl}/v1/wallet/ultra/BitcoinRegtest/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${VALID_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(INVALID_BODIES[route]),
    });
    const body = await response.json();
    if (refusal !== null) {
      expect(response.status).toBe(403);
      expect(body.code).toBe(refusal);
      expect(accounts.requireAccountId).not.toHaveBeenCalled();
    } else {
      expect(response.status).toBe(400);
      expect(accounts.requireAccountId).toHaveBeenCalledWith(VALID_TOKEN);
    }
    for (const method of Object.values(service)) {
      expect(method).not.toHaveBeenCalled();
    }
  });
});
