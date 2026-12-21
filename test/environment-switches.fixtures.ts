import type { WalletEnvironment } from '../src/config/environment';
import { ENVIRONMENT_CONFIGS } from '../src/config/environments';
import type { WalletFamily } from '../src/config/wallet-families';
import type { WalletFeature } from '../src/config/wallet-features';
import type { WalletNetwork } from '../src/config/wallet-networks';

// Switches of an environment file set by a test for the time of one piece of work, then restored: for the code that
// reads the file itself (the default readers of the sync modules, the configuration module, boot). Tests never depend
// on the shipped value of a switch (CONTRIBUTING.md, "Switch changes"); a test that needs a switch in a position sets
// it with this.
export interface EnvironmentSwitches {
  walletFamilies?: Partial<Record<WalletFamily, boolean>>;
  walletFeatures?: Partial<Record<WalletFeature, boolean>>;
  walletNetworks?: Partial<Record<WalletNetwork, boolean>>;
  walletLookups?: { lnurl?: boolean };
}

function apply(environment: WalletEnvironment, switches: EnvironmentSwitches): () => void {
  const config = ENVIRONMENT_CONFIGS[environment] as unknown as Record<keyof EnvironmentSwitches, object>;
  const originals = {} as Record<keyof EnvironmentSwitches, object>;
  for (const section of Object.keys(switches) as (keyof EnvironmentSwitches)[]) {
    originals[section] = config[section];
    config[section] = { ...config[section], ...switches[section] };
  }
  return () => Object.assign(config, originals);
}

export function withSwitches<T>(environment: WalletEnvironment, switches: EnvironmentSwitches, work: () => T): T {
  const restore = apply(environment, switches);
  try {
    return work();
  } finally {
    restore();
  }
}

export async function withSwitchesAsync<T>(
  environment: WalletEnvironment,
  switches: EnvironmentSwitches,
  work: () => Promise<T> | T,
): Promise<T> {
  const restore = apply(environment, switches);
  try {
    return await work();
  } finally {
    restore();
  }
}
