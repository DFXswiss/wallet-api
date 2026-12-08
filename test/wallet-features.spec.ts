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
  prd: { assetList: false, lastPasskeyConfirmation: false },
  stg: { assetList: false, lastPasskeyConfirmation: false },
  dev: { assetList: true, lastPasskeyConfirmation: true },
  loc: { assetList: false, lastPasskeyConfirmation: false },
} as const;

describe('wallet feature configuration', () => {
  it('knows exactly the asset list and the confirmation of the last passkey', () => {
    expect([...WALLET_FEATURES]).toEqual(['assetList', 'lastPasskeyConfirmation']);
    expect(isWalletFeature('assetList')).toBe(true);
    expect(isWalletFeature('lastPasskeyConfirmation')).toBe(true);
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
    expect(features.isEnabled('lastPasskeyConfirmation')).toBe(EXPECTED[environment].lastPasskeyConfirmation);
  });

  it.each([
    ['a missing feature', {}, 'walletFeatures.assetList must be true or false'],
    ['a string', { assetList: 'true' }, 'walletFeatures.assetList must be true or false'],
    ['a number', { assetList: 1 }, 'walletFeatures.assetList must be true or false'],
    ['null as value', { assetList: null }, 'walletFeatures.assetList must be true or false'],
    ['a missing second feature', { assetList: true }, 'walletFeatures.lastPasskeyConfirmation must be true or false'],
    ['an unknown feature', { assetList: true, teleport: true }, 'unknown wallet features teleport'],
    ['an inherited key only', Object.create({ assetList: true }), 'walletFeatures.assetList must be true or false'],
    ['an array', [true], 'walletFeatures must be an object'],
    ['null', null, 'walletFeatures must be an object'],
    ['a boolean', true, 'walletFeatures must be an object'],
  ])('refuses %s', (_case, value, message) => {
    expect(() => parseWalletFeatureSwitches(value, 'test')).toThrow(message);
    expect(() => new WalletFeatures(value as never)).toThrow(message);
  });

  it('returns a frozen copy', () => {
    const switches = parseWalletFeatureSwitches({ assetList: true, lastPasskeyConfirmation: false }, 'test');
    expect(Object.isFrozen(switches)).toBe(true);
    expect(switches).toEqual({ assetList: true, lastPasskeyConfirmation: false });
  });

  it('stops boot when an environment file has an invalid switch', () => {
    const config = PrdEnvironment as unknown as { walletFeatures: unknown };
    const original = config.walletFeatures;
    try {
      config.walletFeatures = { assetList: 'yes' };
      expect(() => readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'src/config/environments/prd.ts: walletFeatures.assetList must be true or false',
      );
      expect(() => validateEnvironment({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'walletFeatures.assetList must be true or false',
      );
      config.walletFeatures = undefined;
      expect(() => readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'src/config/environments/prd.ts: walletFeatures must be an object',
      );
    } finally {
      config.walletFeatures = original;
    }
    expect(readWalletFeatures('prd')).toEqual({ assetList: false, lastPasskeyConfirmation: false });
  });

  it('has no configuration for an unknown environment', () => {
    expect(() => readWalletFeatures('nope' as never)).toThrow('No environment configuration for nope');
  });

  it('refuses a feature that is off with 403 WalletFeatureDisabled', () => {
    const on = new WalletFeatures({ assetList: true, lastPasskeyConfirmation: false });
    expect(() => on.assertEnabled('assetList')).not.toThrow();
    const off = new WalletFeatures({ assetList: false, lastPasskeyConfirmation: true });
    try {
      off.assertEnabled('assetList');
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
        { provide: WalletFeatures, useValue: new WalletFeatures({ assetList, lastPasskeyConfirmation: false }) },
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
