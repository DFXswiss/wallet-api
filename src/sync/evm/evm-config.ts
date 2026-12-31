import type { WalletEnvironment } from '../../config/environment';
import { readWalletFamilies } from '../../config/wallet-families';
import { readWalletFeatures } from '../../config/wallet-features';
import { readWalletNetworks } from '../../config/wallet-networks';
import { EVM_NETWORKS, EVM_NETWORK_IDS, EvmNetwork } from '../../evm/evm-networks';
import { Env, SyncConfig, switchesOf } from '../config';
import { isPrivateIpv4 } from '../prices/price-config';

/** The provider key of `prd`. No other environment uses a key. */
export const EVM_KEY_VARIABLE = 'SYNC_EVM_ALCHEMY_KEY';
/** The simulator of every other environment. */
export const EVM_SIMULATOR_VARIABLE = 'SYNC_EVM_SIMULATOR_ORIGIN';

export type EvmAccess =
  | { kind: 'alchemy'; key: string }
  | { kind: 'simulator'; origin: string }
  /** Outside `prd` without a simulator: no EVM job runs, and `/health` names the variable. */
  | { kind: 'missing'; variable: string };

export type EvmSyncConfig =
  | { enabled: false }
  | {
      enabled: true;
      networks: readonly EvmNetwork[];
      access: EvmAccess;
      /** The feature `dEUROFrankencoin`, which has a job on Ethereum. */
      deuroFrankencoin: boolean;
    };

const SINGLE_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function parseSimulatorOrigin(raw: string): string {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (
    url?.protocol !== 'http:' ||
    !(isPrivateIpv4(url.hostname) || SINGLE_LABEL.test(url.hostname)) ||
    raw.replace(/\/$/, '').toLowerCase() !== url.origin
  ) {
    throw new Error(
      `${EVM_SIMULATOR_VARIABLE} must be an http origin on a private IPv4 address or a host name without a dot`,
    );
  }
  return url.origin;
}

function readAccess(env: Env, environment: WalletEnvironment): EvmAccess {
  const key = env[EVM_KEY_VARIABLE]?.trim();
  const origin = env[EVM_SIMULATOR_VARIABLE]?.trim();
  if (environment === 'prd') {
    if (origin) {
      throw new Error(`${EVM_SIMULATOR_VARIABLE} must not be set when ENVIRONMENT is prd: it never uses a simulator`);
    }
    if (!key) {
      throw new Error(`${EVM_KEY_VARIABLE} is required while the wallet family evm is on`);
    }
    return { kind: 'alchemy', key };
  }
  if (key) {
    throw new Error(`${EVM_KEY_VARIABLE} must not be set when ENVIRONMENT is ${environment}: it uses the simulator`);
  }
  return origin
    ? { kind: 'simulator', origin: parseSimulatorOrigin(origin) }
    : { kind: 'missing', variable: EVM_SIMULATOR_VARIABLE };
}

/**
 * Configuration of the EVM part of the sync service (docs/evm-foundation.md, section 5). While the family `evm` is off
 * no variable is read, so a missing or wrong one has no effect. Error messages name the variable, never its value.
 */
export function readEvmSyncConfig(env: Env, config: Pick<SyncConfig, 'environment' | 'switches'>): EvmSyncConfig {
  if (!readWalletFamilies(switchesOf(config)).evm) {
    return { enabled: false };
  }
  const switches = readWalletNetworks(config.environment);
  return {
    enabled: true,
    networks: EVM_NETWORK_IDS.filter((id) => switches[id]).map((id) => EVM_NETWORKS[id]),
    access: readAccess(env, config.environment),
    deuroFrankencoin: readWalletFeatures(switchesOf(config)).dEUROFrankencoin,
  };
}
