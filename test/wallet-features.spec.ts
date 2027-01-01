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
  WALLET_FEATURE_SIGNALS,
  WalletFeature,
  WalletFeatures,
  effectiveWalletFeatures,
  isWalletFeature,
  parseWalletFeatureSwitches,
  readWalletFeatures,
} from '../src/config/wallet-features';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { withSwitches } from './environment-switches.fixtures';

const BASE_ENV = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:5432/wallet',
  WALLET_SESSION_SECRET: 'a-session-secret-with-at-least-32-characters',
};

// No test here pins the shipped value of a switch (CONTRIBUTING.md, "Switch changes"): the tests compare with the value
// the file has, or set a switch themselves (test/environment-switches.fixtures.ts).

// A stub, not `new ConfigService(...)`: ConfigService prefers process.env, where CI sets ENVIRONMENT=loc.
function configOf(environment: string): ConfigService {
  return { get: (key: string) => (key === 'ENVIRONMENT' ? environment : undefined) } as ConfigService;
}

// Every feature set to the same value.
function allFeatures(flag: boolean): Record<WalletFeature, boolean> {
  return Object.fromEntries(WALLET_FEATURES.map((feature) => [feature, flag])) as Record<WalletFeature, boolean>;
}

describe('wallet feature configuration', () => {
  it('knows exactly these wallet features', () => {
    expect([...WALLET_FEATURES]).toEqual([
      'assetList',
      'bitcoinCancel',
      'bitcoinSpeedUp',
      'businessReceipts',
      'chainReceipts',
      'customFeeRate',
      'dEUROFrankencoin',
      'destinationCheck',
      'dfxHistory',
      'dfxSwap',
      'emailPasswordLogin',
      'fiatBalances',
      'fiatValues',
      'hardwareWallets',
      'lastPasskeyConfirmation',
      'lightningAddress',
      'liveUpdates',
      'nextBlockFee',
      'opaqueHistoryIds',
      'openCryptoPay',
      'passwordWallet',
      'portfolioHistory',
      'sessionReloadSecret',
      'transactionPasskeyConfirmation',
      'ultra',
      'walletManagement',
      'walletNames',
      'walletSettings',
      'waystoneRegtest',
      'waystoneWelcomeGrant',
    ]);
    expect(isWalletFeature('transactionPasskeyConfirmation')).toBe(true);
    expect(isWalletFeature('assetList')).toBe(true);
    expect(isWalletFeature('bitcoinCancel')).toBe(true);
    expect(isWalletFeature('bitcoinSpeedUp')).toBe(true);
    expect(isWalletFeature('businessReceipts')).toBe(true);
    expect(isWalletFeature('chainReceipts')).toBe(true);
    expect(isWalletFeature('customFeeRate')).toBe(true);
    expect(isWalletFeature('dEUROFrankencoin')).toBe(true);
    expect(isWalletFeature('destinationCheck')).toBe(true);
    expect(isWalletFeature('dfxHistory')).toBe(true);
    expect(isWalletFeature('dfxSwap')).toBe(true);
    expect(isWalletFeature('emailPasswordLogin')).toBe(true);
    expect(isWalletFeature('fiatBalances')).toBe(true);
    expect(isWalletFeature('fiatValues')).toBe(true);
    expect(isWalletFeature('hardwareWallets')).toBe(true);
    expect(isWalletFeature('lastPasskeyConfirmation')).toBe(true);
    expect(isWalletFeature('lightningAddress')).toBe(true);
    expect(isWalletFeature('liveUpdates')).toBe(true);
    expect(isWalletFeature('nextBlockFee')).toBe(true);
    expect(isWalletFeature('opaqueHistoryIds')).toBe(true);
    expect(isWalletFeature('openCryptoPay')).toBe(true);
    expect(isWalletFeature('passwordWallet')).toBe(true);
    expect(isWalletFeature('portfolioHistory')).toBe(true);
    expect(isWalletFeature('sessionReloadSecret')).toBe(true);
    expect(isWalletFeature('ultra')).toBe(true);
    expect(isWalletFeature('walletManagement')).toBe(true);
    expect(isWalletFeature('walletNames')).toBe(true);
    expect(isWalletFeature('walletSettings')).toBe(true);
    expect(isWalletFeature('waystoneRegtest')).toBe(true);
    expect(isWalletFeature('waystoneWelcomeGrant')).toBe(true);
    expect(isWalletFeature('__proto__')).toBe(false);
    expect(isWalletFeature(1)).toBe(false);
  });

  it.each(WALLET_ENVIRONMENTS)(
    'sets every feature in %s to true or false and reads it from the file',
    (environment) => {
      const file = ENVIRONMENT_CONFIGS[environment].walletFeatures as Record<string, unknown>;
      expect(Object.keys(file).sort()).toEqual([...WALLET_FEATURES].sort());
      for (const feature of WALLET_FEATURES) {
        expect(typeof file[feature]).toBe('boolean');
      }
      expect(readWalletFeatures(environment)).toEqual(file);
      const features = createWalletFeatures(configOf(environment));
      for (const feature of WALLET_FEATURES) {
        expect(features.isEnabled(feature)).toBe(file[feature]);
      }
    },
  );

  it.each(WALLET_ENVIRONMENTS)('follows each switch of %s in both positions', (environment) => {
    for (const feature of WALLET_FEATURES) {
      for (const flag of [true, false]) {
        withSwitches(environment, { walletFeatures: { [feature]: flag } }, () => {
          expect(readWalletFeatures(environment)[feature]).toBe(flag);
          expect(createWalletFeatures(configOf(environment)).isEnabled(feature)).toBe(flag);
        });
      }
    }
  });

  it.each([
    ['a missing feature', {}, 'walletFeatures.assetList must be true or false'],
    ['a string', { ...allFeatures(true), assetList: 'true' }, 'walletFeatures.assetList must be true or false'],
    ['a number', { ...allFeatures(true), hardwareWallets: 1 }, 'walletFeatures.hardwareWallets must be true or false'],
    [
      'null as value',
      { ...allFeatures(true), hardwareWallets: null },
      'walletFeatures.hardwareWallets must be true or false',
    ],
    ['a string for ultra', { ...allFeatures(true), ultra: 'true' }, 'walletFeatures.ultra must be true or false'],
    ['null for ultra', { ...allFeatures(true), ultra: null }, 'walletFeatures.ultra must be true or false'],
    ['an unknown feature', { ...allFeatures(true), teleport: true }, 'unknown wallet features teleport'],
    ['an inherited key only', Object.create(allFeatures(true)), 'walletFeatures.assetList must be true or false'],
    ['an array', [true], 'walletFeatures must be an object'],
    ['null', null, 'walletFeatures must be an object'],
    ['a boolean', true, 'walletFeatures must be an object'],
  ])('refuses %s', (_case, value, message) => {
    expect(() => parseWalletFeatureSwitches(value, 'test')).toThrow(message);
    expect(() => new WalletFeatures(value as never)).toThrow(message);
  });

  it.each(WALLET_FEATURES)('refuses a missing or invalid %s while every other switch is set', (feature) => {
    const missing: Record<string, unknown> = allFeatures(true);
    delete missing[feature];
    expect(() => parseWalletFeatureSwitches(missing, 'test')).toThrow(
      `walletFeatures.${feature} must be true or false`,
    );
    const invalid = { ...allFeatures(true), [feature]: 'yes' };
    expect(() => parseWalletFeatureSwitches(invalid, 'test')).toThrow(
      `walletFeatures.${feature} must be true or false`,
    );
  });

  it('returns a frozen copy', () => {
    const switches = parseWalletFeatureSwitches({ ...allFeatures(false), ultra: true }, 'test');
    expect(Object.isFrozen(switches)).toBe(true);
    expect(switches).toEqual({ ...allFeatures(false), ultra: true });
  });

  it('stops boot when an environment file has an invalid switch', () => {
    const config = PrdEnvironment as unknown as { walletFeatures: unknown };
    const original = config.walletFeatures;
    const before = readWalletFeatures('prd');
    try {
      config.walletFeatures = { ...allFeatures(false), ultra: 'yes' };
      expect(() => readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'src/config/environments/prd.ts: walletFeatures.ultra must be true or false',
      );
      expect(() => validateEnvironment({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'walletFeatures.ultra must be true or false',
      );
      config.walletFeatures = { ...allFeatures(false), hardwareWallets: 'yes' };
      expect(() => readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'src/config/environments/prd.ts: walletFeatures.hardwareWallets must be true or false',
      );
      config.walletFeatures = undefined;
      expect(() => readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'src/config/environments/prd.ts: walletFeatures must be an object',
      );
    } finally {
      config.walletFeatures = original;
    }
    expect(readWalletFeatures('prd')).toEqual(before);
  });

  it('has no configuration for an unknown environment', () => {
    expect(() => readWalletFeatures('nope' as never)).toThrow('No environment configuration for nope');
  });

  it.each(WALLET_FEATURES)('refuses %s while it is off with 403 WalletFeatureDisabled', (feature) => {
    // Every other feature is set to the opposite, so only the feature's own switch decides.
    const switches = (on: boolean) => ({ ...allFeatures(!on), [feature]: on });
    expect(() => new WalletFeatures(switches(true)).assertEnabled(feature)).not.toThrow();
    try {
      new WalletFeatures(switches(false)).assertEnabled(feature);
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

  it.each(WALLET_FEATURES)('lists every switch for GET /v1/wallet/config, %s on alone and off alone', (feature) => {
    expect(new WalletFeatures({ ...allFeatures(false), [feature]: true }).toResponse()).toEqual({
      ...allFeatures(false),
      [feature]: true,
    });
    expect(new WalletFeatures({ ...allFeatures(true), [feature]: false }).toResponse()).toEqual({
      ...allFeatures(true),
      [feature]: false,
    });
  });
});

// README.md, "Features": `contacts` tells a client that this service has the contact book, and `contactEvents` that it
// sends the live event of its changes. They are no switches.
describe('the constant signals of GET /v1/wallet/config', () => {
  it('answers contacts, contactEvents and sparkRefresh true whatever every switch says, and nothing can change it', () => {
    expect(WALLET_FEATURE_SIGNALS).toEqual({ contacts: true, contactEvents: true, sparkRefresh: true });
    expect(Object.isFrozen(WALLET_FEATURE_SIGNALS)).toBe(true);
    for (const flag of [true, false]) {
      for (const configured of [true, false]) {
        const families = { bitcoin: flag, spark: flag, evm: flag };
        const answer = effectiveWalletFeatures(allFeatures(flag), configured, families);
        expect([answer.contacts, answer.contactEvents]).toEqual([true, true]);
      }
    }
  });

  it.each(WALLET_ENVIRONMENTS)('is no switch: %s names none of them, and a file that did would stop boot', (name) => {
    const file = ENVIRONMENT_CONFIGS[name].walletFeatures as Record<string, unknown>;
    for (const signal of Object.keys(WALLET_FEATURE_SIGNALS)) {
      expect(isWalletFeature(signal)).toBe(false);
      expect(Object.keys(file)).not.toContain(signal);
      expect(() => parseWalletFeatureSwitches({ ...file, [signal]: false }, 'test')).toThrow(
        `unknown wallet features ${signal}`,
      );
    }
  });
});

describe('WalletFeatureGuard over HTTP', () => {
  const work = jest.fn(() => ({ ok: true }));

  @Controller('wallet/feature-probe')
  @RequireWalletFeature('ultra')
  @UseGuards(WalletFeatureGuard)
  class ProbeController {
    @Get()
    get() {
      return work();
    }
  }

  // A controller that names two features, as the e-mail login needs `emailPasswordLogin` and `passwordWallet`.
  @Controller('wallet/list-probe')
  @RequireWalletFeature('ultra', 'walletManagement')
  @UseGuards(WalletFeatureGuard)
  class ListController {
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

  // A route that names a feature of its own under a controller that names another: it needs both.
  @Controller('wallet/pair-probe')
  @RequireWalletFeature('walletManagement')
  @UseGuards(WalletFeatureGuard)
  class PairController {
    @Get()
    @RequireWalletFeature('walletNames')
    named() {
      return work();
    }

    @Get('plain')
    plain() {
      return work();
    }
  }

  let app: INestApplication;
  let baseUrl: string;

  // The probe needs `ultra`; every other feature is set to the opposite, so only the probe's own switch decides.
  async function start(ultra: boolean, switches: Record<WalletFeature, boolean> = { ...allFeatures(!ultra), ultra }) {
    await app?.close();
    const features = new WalletFeatures(switches);
    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController, UnmarkedController, PairController, ListController],
      providers: [WalletFeatureGuard, { provide: WalletFeatures, useValue: features }],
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

  it.each([
    [true, true, 200, 200],
    [true, false, 403, 200],
    [false, true, 403, 403],
    [false, false, 403, 403],
  ])(
    'needs the features of the controller and of the route (walletManagement %s, walletNames %s)',
    async (walletManagement, walletNames, named, plain) => {
      await start(false, { ...allFeatures(true), walletManagement, walletNames });
      const namedAnswer = await fetch(`${baseUrl}/v1/wallet/pair-probe`);
      expect(namedAnswer.status).toBe(named);
      if (named === 403) {
        expect(await namedAnswer.json()).toMatchObject({ code: 'WalletFeatureDisabled' });
      }
      expect((await fetch(`${baseUrl}/v1/wallet/pair-probe/plain`)).status).toBe(plain);
      expect(work).toHaveBeenCalledTimes((named === 200 ? 1 : 0) + (plain === 200 ? 1 : 0));
    },
  );

  it.each([
    [true, true, 200],
    [true, false, 403],
    [false, true, 403],
    [false, false, 403],
  ])(
    'runs a controller that names two features only while both are on (ultra %s, walletManagement %s)',
    async (ultra, walletManagement, status) => {
      await start(ultra, { ...allFeatures(!ultra), ultra, walletManagement });
      const response = await fetch(`${baseUrl}/v1/wallet/list-probe`);
      expect(response.status).toBe(status);
      expect(work).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
      if (status === 403) {
        expect(await response.json()).toMatchObject({ code: 'WalletFeatureDisabled' });
      }
    },
  );

  it('fails closed on a route without RequireWalletFeature', async () => {
    await start(true);
    const response = await fetch(`${baseUrl}/v1/wallet/unmarked-probe`);
    expect(response.status).toBe(500);
    expect(work).not.toHaveBeenCalled();
  });
});
