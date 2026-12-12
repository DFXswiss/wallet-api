import { WALLET_FEATURES, WalletFeature, WalletFeatures } from '../src/config/wallet-features';

// Every wallet feature on: for the tests of a feature's own behaviour behind its switch, since loc.ts, the
// configuration of the test suite, follows Production and has every feature off until it is released, except
// `lastPasskeyConfirmation` (CONTRIBUTING.md, "Feature configuration", point 7).
export function allFeaturesOn(): WalletFeatures {
  return featuresWith({});
}

// Every wallet feature on except the ones named: for the tests of a feature's off position, where only its own switch
// may decide.
export function featuresWith(switches: Partial<Record<WalletFeature, boolean>>): WalletFeatures {
  return new WalletFeatures({
    ...(Object.fromEntries(WALLET_FEATURES.map((feature) => [feature, true])) as Record<WalletFeature, boolean>),
    ...switches,
  });
}
