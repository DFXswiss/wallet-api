import { WALLET_FEATURES, WalletFeature, WalletFeatures } from '../src/config/wallet-features';

// Every wallet feature on: for the tests of a feature's own behaviour behind its switch, since loc.ts, the
// configuration of the test suite, follows Production and has every feature off until it is released.
export function allFeaturesOn(): WalletFeatures {
  return new WalletFeatures(
    Object.fromEntries(WALLET_FEATURES.map((feature) => [feature, true])) as Record<WalletFeature, boolean>,
  );
}
