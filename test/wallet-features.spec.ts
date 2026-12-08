import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createWalletFeatures } from '../src/config/config.module';
import { WALLET_ENVIRONMENTS, readWalletRuntimeConfig, validateEnvironment } from '../src/config/environment';
import { ENVIRONMENT_CONFIGS } from '../src/config/environments';
import { PrdEnvironment } from '../src/config/environments/prd';
import { RequireWalletFeature, WalletFeatureGuard } from '../src/config/wallet-feature.guard';
import {
  WALLET_FEATURES,
  WalletFeatures,
  isWalletFeature,
  parseWalletFeatureSwitches,
  readWalletFeatures,
} from '../src/config/wallet-features';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';

const BASE_ENV = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:5432/wallet',
  WALLET_SESSION_SECRET: 'a-session-secret-with-at-least-32-characters',
};

// The switches each environment file must carry: on in dev, off in stg and prd until released, and off in loc, which
// follows Production (CONTRIBUTING.md, "Feature configuration", point 7).
const EXPECTED = {
  prd: { assetList: false, hardwareWallets: false },
  stg: { assetList: false, hardwareWallets: false },
  dev: { assetList: true, hardwareWallets: true },
  loc: { assetList: false, hardwareWallets: false },
} as const;

const ALL_ON = { assetList: true, hardwareWallets: true } as const;
const ALL_OFF = { assetList: false, hardwareWallets: false } as const;

describe('wallet feature configuration', () => {
  it('knows exactly the asset list and the hardware wallets', () => {
    expect([...WALLET_FEATURES]).toEqual(['assetList', 'hardwareWallets']);
    expect(isWalletFeature('assetList')).toBe(true);
    expect(isWalletFeature('hardwareWallets')).toBe(true);
    expect(isWalletFeature('__proto__')).toBe(false);
    expect(isWalletFeature(1)).toBe(false);
  });

  it.each(WALLET_ENVIRONMENTS)('sets every feature in %s', (environment) => {
    expect(ENVIRONMENT_CONFIGS[environment].walletFeatures).toEqual(EXPECTED[environment]);
    expect(readWalletFeatures(environment)).toEqual(EXPECTED[environment]);
    // A stub, not `new ConfigService(...)`: ConfigService prefers process.env, where CI sets ENVIRONMENT=loc.
    const config = { get: (key: string) => (key === 'ENVIRONMENT' ? environment : undefined) } as ConfigService;
    const features = createWalletFeatures(config);
    expect(features.isEnabled('assetList')).toBe(EXPECTED[environment].assetList);
    expect(features.isEnabled('hardwareWallets')).toBe(EXPECTED[environment].hardwareWallets);
  });

  it.each([
    ['a missing feature', { assetList: true }, 'walletFeatures.hardwareWallets must be true or false'],
    ['no feature at all', {}, 'walletFeatures.assetList must be true or false'],
    ['a string', { ...ALL_ON, assetList: 'true' }, 'walletFeatures.assetList must be true or false'],
    ['a number', { ...ALL_ON, hardwareWallets: 1 }, 'walletFeatures.hardwareWallets must be true or false'],
    ['null as value', { ...ALL_ON, hardwareWallets: null }, 'walletFeatures.hardwareWallets must be true or false'],
    ['an unknown feature', { ...ALL_ON, teleport: true }, 'unknown wallet features teleport'],
    ['an inherited key only', Object.create(ALL_ON), 'walletFeatures.assetList must be true or false'],
    ['an array', [true], 'walletFeatures must be an object'],
    ['null', null, 'walletFeatures must be an object'],
    ['a boolean', true, 'walletFeatures must be an object'],
  ])('refuses %s', (_case, value, message) => {
    expect(() => parseWalletFeatureSwitches(value, 'test')).toThrow(message);
    expect(() => new WalletFeatures(value as never)).toThrow(message);
  });

  it('returns a frozen copy', () => {
    const switches = parseWalletFeatureSwitches({ assetList: true, hardwareWallets: false }, 'test');
    expect(Object.isFrozen(switches)).toBe(true);
    expect(switches).toEqual({ assetList: true, hardwareWallets: false });
  });

  it('stops boot when an environment file has an invalid switch', () => {
    const config = PrdEnvironment as unknown as { walletFeatures: unknown };
    const original = config.walletFeatures;
    try {
      config.walletFeatures = { assetList: false, hardwareWallets: 'yes' };
      expect(() => readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'src/config/environments/prd.ts: walletFeatures.hardwareWallets must be true or false',
      );
      expect(() => validateEnvironment({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'walletFeatures.hardwareWallets must be true or false',
      );
      config.walletFeatures = undefined;
      expect(() => readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'src/config/environments/prd.ts: walletFeatures must be an object',
      );
    } finally {
      config.walletFeatures = original;
    }
    expect(readWalletFeatures('prd')).toEqual(ALL_OFF);
  });

  it('has no configuration for an unknown environment', () => {
    expect(() => readWalletFeatures('nope' as never)).toThrow('No environment configuration for nope');
  });

  it.each(WALLET_FEATURES)('refuses %s while it is off with 403 WalletFeatureDisabled', (feature) => {
    expect(() => new WalletFeatures(ALL_ON).assertEnabled(feature)).not.toThrow();
    try {
      new WalletFeatures({ ...ALL_ON, [feature]: false }).assertEnabled(feature);
      throw new Error('Expected a refusal');
    } catch (error) {
      expect((error as any).getStatus()).toBe(403);
      expect((error as any).getResponse()).toEqual({
        statusCode: 403,
        code: 'WalletFeatureDisabled',
        message: 'WalletFeatureDisabled',
      });
    }
  });
});

describe('WalletFeatureGuard over HTTP', () => {
  const work = jest.fn(() => ({ ok: true }));

  @Controller('wallet/feature-probe')
  @RequireWalletFeature('assetList')
  @UseGuards(WalletFeatureGuard)
  class ProbeController {
    @Get()
    get() {
      return work();
    }
  }

  @Controller('wallet/unmarked-probe')
  @UseGuards(WalletFeatureGuard)
  class UnmarkedController {
    @Get()
    get() {
      return work();
    }
  }

  let app: INestApplication;
  let baseUrl: string;

  async function start(assetList: boolean) {
    await app?.close();
    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController, UnmarkedController],
      providers: [
        WalletFeatureGuard,
        // hardwareWallets is on in both cases, so only the switch of the route decides.
        { provide: WalletFeatures, useValue: new WalletFeatures({ assetList, hardwareWallets: true }) },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  afterAll(async () => {
    await app?.close();
  });

  it('answers 403 WalletFeatureDisabled before the route runs while the feature is off', async () => {
    await start(false);
    const response = await fetch(`${baseUrl}/v1/wallet/feature-probe`);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      statusCode: 403,
      code: 'WalletFeatureDisabled',
      message: 'WalletFeatureDisabled',
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('lets the route run while the feature is on', async () => {
    await start(true);
    const response = await fetch(`${baseUrl}/v1/wallet/feature-probe`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('fails closed on a route without RequireWalletFeature', async () => {
    await start(true);
    const response = await fetch(`${baseUrl}/v1/wallet/unmarked-probe`);
    expect(response.status).toBe(500);
    expect(work).not.toHaveBeenCalled();
  });
});
