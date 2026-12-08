import { WALLET_ENVIRONMENTS } from '../src/config/environment';
import {
  WALLET_FEATURES,
  WalletFeatures,
  isWalletFeature,
  parseWalletFeatureSwitches,
  readWalletFeatures,
} from '../src/config/wallet-features';

// The values of the feature switches per environment (CONTRIBUTING.md, "Feature configuration"): a new feature is on
// in dev, off in stg and prd; fiatBalances is on in loc as well, by the owner's order for this feature.
const EXPECTED = {
  prd: { fiatBalances: false },
  stg: { fiatBalances: false },
  dev: { fiatBalances: true },
  loc: { fiatBalances: true },
};

describe('wallet features', () => {
  it('lists the features', () => {
    expect(WALLET_FEATURES).toEqual(['fiatBalances']);
    expect(isWalletFeature('fiatBalances')).toBe(true);
    expect(isWalletFeature('portfolio')).toBe(false);
    expect(isWalletFeature(1)).toBe(false);
  });

  it.each(WALLET_ENVIRONMENTS)('sets the switches of %s', (environment) => {
    expect(readWalletFeatures(environment)).toEqual(EXPECTED[environment]);
  });

  it('refuses an unknown environment', () => {
    expect(() => readWalletFeatures('qa' as never)).toThrow('No environment configuration for qa');
  });

  it.each([
    [undefined, 'walletFeatures must be an object'],
    [[], 'walletFeatures must be an object'],
    [{ fiatBalances: true, other: true }, 'unknown wallet features other'],
    [{}, 'walletFeatures.fiatBalances must be true or false'],
    [{ fiatBalances: 'true' }, 'walletFeatures.fiatBalances must be true or false'],
  ])('stops on %p', (value, message) => {
    expect(() => parseWalletFeatureSwitches(value, 'test')).toThrow(`test: ${message}`);
  });

  it('answers, refuses, and lists the switches of the process', () => {
    const on = new WalletFeatures({ fiatBalances: true });
    const off = new WalletFeatures({ fiatBalances: false });
    expect(on.isEnabled('fiatBalances')).toBe(true);
    expect(off.isEnabled('fiatBalances')).toBe(false);
    expect(() => on.assertEnabled('fiatBalances')).not.toThrow();
    expect(() => off.assertEnabled('fiatBalances')).toThrow('WalletFeatureDisabled');
    expect(on.toResponse()).toEqual({ fiatBalances: true });
    expect(off.toResponse()).toEqual({ fiatBalances: false });
  });
});
