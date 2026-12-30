import { WalletFamilies } from '../src/config/wallet-families';
import { WalletFeatures } from '../src/config/wallet-features';
import { WALLET_NETWORKS, WalletNetwork, WalletNetworks, WalletNetworkSwitches } from '../src/config/wallet-networks';
import { allFamiliesOn } from './wallet-families.fixtures';
import { allFeaturesOn } from './wallet-features.fixtures';

// Every network switched on, with any other switch given: a fixture of its own, not the value of any environment file
// (CONTRIBUTING.md, "Switch changes").
export function networkSwitches(overrides: Partial<Record<WalletNetwork, boolean>> = {}): WalletNetworkSwitches {
  const switches = {} as Record<WalletNetwork, boolean>;
  for (const network of WALLET_NETWORKS) {
    switches[network] = overrides[network] ?? true;
  }
  return switches;
}

// The policy of the running process for a test: every network switched on unless `switches` says otherwise, with the
// given families (default all on), features (default all on) and environment (default loc).
export function networksWith(
  switches: Partial<Record<WalletNetwork, boolean>> = {},
  options: { families?: WalletFamilies; features?: WalletFeatures; environment?: string } = {},
): WalletNetworks {
  return new WalletNetworks(
    networkSwitches(switches),
    options.families ?? allFamiliesOn(),
    options.features ?? allFeaturesOn(),
    options.environment ?? 'loc',
  );
}

export function allNetworksOn(families: WalletFamilies = allFamiliesOn()): WalletNetworks {
  return networksWith({}, { families });
}
