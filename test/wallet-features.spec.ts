import { createWalletFeatures } from '../src/config/config.module';
import { WALLET_ENVIRONMENTS, readWalletRuntimeConfig, validateEnvironment } from '../src/config/environment';
import { ENVIRONMENT_CONFIGS } from '../src/config/environments';
import { StgEnvironment } from '../src/config/environments/stg';
import { WalletFeatureGuard } from '../src/config/wallet-feature.guard';
import {
  WALLET_FEATURES,
  WalletFeatures,
  isWalletFeature,
  parseWalletFeatureSwitches,
  readWalletFeatures,
} from '../src/config/wallet-features';
import { isolatedConfig, walletCode } from './bitcoin-fixtures';

const BASE_ENV = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:5432/wallet',
  WALLET_SESSION_SECRET: 'a-session-secret-with-at-least-32-characters',
};

// On where it is tried out, off where customers are until it is accepted.
const EXPECTED = {
  prd: { chainReceipts: false },
  stg: { chainReceipts: false },
  dev: { chainReceipts: true },
  loc: { chainReceipts: true },
} as const;

describe('wallet feature configuration', () => {
  it.each(WALLET_ENVIRONMENTS)('sets every feature in %s, chainReceipts only in dev and loc', (environment) => {
    expect(ENVIRONMENT_CONFIGS[environment].walletFeatures).toEqual(EXPECTED[environment]);
    expect(readWalletFeatures(environment)).toEqual(EXPECTED[environment]);
    // Not `new ConfigService(...)`: it reads process.env first, and the test runner may set ENVIRONMENT.
    const features = createWalletFeatures(isolatedConfig({ ENVIRONMENT: environment }));
    expect(features.isEnabled('chainReceipts')).toBe(EXPECTED[environment].chainReceipts);
  });

  it('knows exactly the features of the environment files', () => {
    expect([...WALLET_FEATURES]).toEqual(['chainReceipts']);
    expect(isWalletFeature('chainReceipts')).toBe(true);
    expect(isWalletFeature('constructor')).toBe(false);
    expect(isWalletFeature(1)).toBe(false);
  });

  it.each([
    ['a missing feature', {}, 'walletFeatures.chainReceipts must be true or false'],
    ['a string', { chainReceipts: 'true' }, 'walletFeatures.chainReceipts must be true or false'],
    ['a number', { chainReceipts: 1 }, 'walletFeatures.chainReceipts must be true or false'],
    ['an unknown feature', { chainReceipts: false, payments: true }, 'unknown wallet features payments'],
    ['an inherited key only', Object.create({ chainReceipts: true }), 'walletFeatures.chainReceipts must be true'],
    ['an array', [true], 'walletFeatures must be an object'],
    ['null', null, 'walletFeatures must be an object'],
  ])('refuses %s', (_case, value, message) => {
    expect(() => parseWalletFeatureSwitches(value, 'test')).toThrow(message);
    expect(() => new WalletFeatures(value as never)).toThrow(message);
  });

  it('stops boot when an environment file has an invalid switch', () => {
    const switches = StgEnvironment.walletFeatures as Record<string, unknown>;
    switches.chainReceipts = 'yes';
    try {
      expect(() => readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: 'stg' })).toThrow(
        'src/config/environments/stg.ts: walletFeatures.chainReceipts must be true or false',
      );
      expect(() => validateEnvironment({ ...BASE_ENV, ENVIRONMENT: 'stg' })).toThrow(
        'walletFeatures.chainReceipts must be true or false',
      );
    } finally {
      switches.chainReceipts = false;
    }
    expect(readWalletFeatures('stg')).toEqual({ chainReceipts: false });
  });

  it('has no configuration for an unknown environment', () => {
    expect(() => readWalletFeatures('nope' as never)).toThrow('No environment configuration for nope');
  });
});

describe('the wallet feature guard', () => {
  const Guard = WalletFeatureGuard('chainReceipts');

  it('lets a request of a feature that is on pass', () => {
    expect(new Guard(new WalletFeatures({ chainReceipts: true })).canActivate({} as never)).toBe(true);
  });

  it('answers 403 WalletFeatureDisabled while the feature is off', () => {
    const guard = new Guard(new WalletFeatures({ chainReceipts: false }));
    expect(walletCode(() => guard.canActivate({} as never))).toEqual({ status: 403, code: 'WalletFeatureDisabled' });
  });
});
