import { REGTEST_ENVIRONMENTS, bitcoinBlockchainsOf } from '../bitcoin/chain/chain-networks';
import { WalletErrors } from '../common/wallet-error';
import type { WalletChainId } from '../entities/passkey-address.entity';
import type { WalletEnvironment } from './environment';
import { ENVIRONMENT_CONFIGS } from './environments';
import type { WalletFamilies, WalletFamily } from './wallet-families';
import type { WalletFeatures } from './wallet-features';

// The networks of the passkey wallet, by the exact ids of the asset registry and of the Bitcoin routes (README.md,
// "Wallet networks"): the four Bitcoin networks, Spark, Lightning (paid through Spark), Ethereum, and the chain of the
// Waystone regtest experiment, which is its own chain and not `BitcoinRegtest`. Each has one activation switch per
// environment in src/config/environments/<env>.ts (`walletNetworks`).
export const WALLET_NETWORKS = [
  'Bitcoin',
  'BitcoinMutinynet',
  'BitcoinTestnet4',
  'BitcoinRegtest',
  'Spark',
  'Lightning',
  'Ethereum',
  'Waystone',
] as const;

export type WalletNetwork = (typeof WALLET_NETWORKS)[number];

export type WalletNetworkSwitches = Readonly<Record<WalletNetwork, boolean>>;

// The family a network belongs to; the Waystone chain belongs to none (its routes belong to the feature
// `waystoneRegtest`).
const NETWORK_FAMILIES: Readonly<Record<WalletNetwork, WalletFamily | undefined>> = {
  Bitcoin: 'bitcoin',
  BitcoinMutinynet: 'bitcoin',
  BitcoinTestnet4: 'bitcoin',
  BitcoinRegtest: 'bitcoin',
  Spark: 'spark',
  Lightning: 'spark',
  Ethereum: 'evm',
  Waystone: undefined,
};

export function networkFamily(network: WalletNetwork): WalletFamily | undefined {
  return NETWORK_FAMILIES[network];
}

// The networks an address chain of `PUT /v1/wallet/addresses` and `GET /v1/wallet/chains` serves: the `bitcoin`
// address is the mainnet address, the `ethereum` address the Ethereum one, and the `spark` address is the identity of
// the Spark wallet that Spark transfers and Lightning payments alike run on (a Lightning session needs it), so it is
// served while either of them is.
const CHAIN_NETWORKS: Readonly<Record<WalletChainId, readonly WalletNetwork[]>> = {
  bitcoin: ['Bitcoin'],
  ethereum: ['Ethereum'],
  spark: ['Spark', 'Lightning'],
};

export function chainNetworks(chain: WalletChainId): readonly WalletNetwork[] {
  return CHAIN_NETWORKS[chain];
}

// True only for a network this service knows, never for an inherited key such as "__proto__".
export function isWalletNetwork(value: unknown): value is WalletNetwork {
  return typeof value === 'string' && (WALLET_NETWORKS as readonly string[]).includes(value);
}

// Checks one switch record: exactly the known networks, each true or false. Anything else stops boot, so a missing
// or mistyped value never falls back to a default.
export function parseWalletNetworkSwitches(value: unknown, source: string): WalletNetworkSwitches {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${source}: walletNetworks must be an object`);
  }
  const record = value as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((key) => !isWalletNetwork(key));
  if (unknownKeys.length > 0) {
    throw new Error(`${source}: unknown wallet networks ${unknownKeys.join(', ')}`);
  }
  const switches = {} as Record<WalletNetwork, boolean>;
  for (const network of WALLET_NETWORKS) {
    const flag = Object.hasOwn(record, network) ? record[network] : undefined;
    if (flag !== true && flag !== false) {
      throw new Error(`${source}: walletNetworks.${network} must be true or false`);
    }
    switches[network] = flag;
  }
  return Object.freeze(switches);
}

/**
 * The network switches of one environment, checked. They are read from the file of `ENVIRONMENT` itself, never from
 * the test profile of a local run (`WALLET_LOC_PROFILE`): the profile changes the families, lookups and features, while
 * the networks of a local run stay those of `loc` (README.md, "Configuration").
 */
export function readWalletNetworks(environment: WalletEnvironment): WalletNetworkSwitches {
  const config = Object.hasOwn(ENVIRONMENT_CONFIGS, environment) ? ENVIRONMENT_CONFIGS[environment] : undefined;
  if (!config) {
    throw new Error(`No environment configuration for ${environment}`);
  }
  return parseWalletNetworkSwitches(config.walletNetworks, `src/config/environments/${environment}.ts`);
}

/**
 * Whether the service can serve a network at all in the environment, whatever its switch says: the constraints that
 * existed before the switches and stay in force. A Bitcoin network needs the family `bitcoin` and must be one the
 * Bitcoin routes answer (`bitcoinBlockchainsOf`: `Bitcoin` and `BitcoinMutinynet` on every hosted environment,
 * `BitcoinTestnet4` and `BitcoinRegtest` only on `loc`); Spark and Lightning need the family `spark` (Lightning is paid
 * only through Spark); Ethereum needs `evm`; the Waystone chain needs the feature `waystoneRegtest` and an environment
 * of the experiment (`REGTEST_ENVIRONMENTS`).
 */
function capable(
  network: WalletNetwork,
  families: Readonly<Record<WalletFamily, boolean>>,
  features: { waystoneRegtest: boolean },
  environment: string | undefined,
): boolean {
  if (network === 'Waystone') {
    return features.waystoneRegtest === true && environment !== undefined && REGTEST_ENVIRONMENTS.includes(environment);
  }
  const family = NETWORK_FAMILIES[network] as WalletFamily;
  if (families[family] !== true) {
    return false;
  }
  return family !== 'bitcoin' || bitcoinBlockchainsOf(environment).includes(network);
}

/**
 * The effective networks: the one policy of this service that decides which network a client may use. A network is
 * `true` only while its switch is on and the service can serve it (`capable`). Every network is present; anything
 * that is not `true` grants nothing.
 */
export function effectiveWalletNetworks(input: {
  switches: WalletNetworkSwitches;
  families: Readonly<Record<WalletFamily, boolean>>;
  features: { waystoneRegtest: boolean };
  environment: string | undefined;
}): Record<WalletNetwork, boolean> {
  const networks = {} as Record<WalletNetwork, boolean>;
  for (const network of WALLET_NETWORKS) {
    networks[network] =
      input.switches[network] === true && capable(network, input.families, input.features, input.environment);
  }
  return networks;
}

/**
 * The network switches of the running process and their effective state, read once when the application starts
 * (WalletConfigModule). The guards refuse a request of a network whose switch is off (`assertSwitchedOn`, 403
 * `WalletNetworkDisabled`); the other constraints of a network keep their own answers where they had them (403
 * `WalletFamilyDisabled`, 404 `EsploraNotConfigured`, 403 `WaystoneRegtestUnavailable`). Lists and
 * `GET /v1/wallet/config` take the effective state (`isEffective`, `toResponse`), which joins all of them.
 */
export class WalletNetworks {
  private readonly switches: WalletNetworkSwitches;
  private readonly effective: Readonly<Record<WalletNetwork, boolean>>;

  constructor(
    switches: WalletNetworkSwitches,
    private readonly families: WalletFamilies,
    features: WalletFeatures,
    environment: string | undefined,
  ) {
    this.switches = parseWalletNetworkSwitches(switches, 'WalletNetworks');
    this.effective = Object.freeze(
      effectiveWalletNetworks({
        switches: this.switches,
        families: families.toResponse().families,
        features: { waystoneRegtest: features.isEnabled('waystoneRegtest') },
        environment,
      }),
    );
  }

  isSwitchedOn(network: WalletNetwork): boolean {
    return this.switches[network] === true;
  }

  // Refuses a request of a network whose switch is off. Callers place it before validation, lookups, database access
  // and outbound requests, after the family check where the route has one.
  assertSwitchedOn(network: WalletNetwork): void {
    if (!this.isSwitchedOn(network)) {
      throw WalletErrors.walletNetworkDisabled();
    }
  }

  // Refuses a request that serves several networks at once (the shared Spark routes serve Spark and Lightning) only
  // while every one of them is switched off.
  assertAnySwitchedOn(networks: readonly WalletNetwork[]): void {
    if (!networks.some((network) => this.isSwitchedOn(network))) {
      throw WalletErrors.walletNetworkDisabled();
    }
  }

  // Refuses a request of the named networks in the order the routes answer: 403 `WalletFamilyDisabled` while the family
  // of every one of them is off, else 403 `WalletNetworkDisabled` while every one of them is switched off. A network
  // without a family (Waystone) is checked by its switch alone.
  assertServed(networks: readonly WalletNetwork[]): void {
    const families = networks.map((network) => NETWORK_FAMILIES[network]);
    if (
      families.length > 0 &&
      families.every((family) => family !== undefined && !this.families.isEnabled(family))
    ) {
      throw WalletErrors.walletFamilyDisabled();
    }
    this.assertAnySwitchedOn(networks);
  }

  // Refuses a value that names a known network of the family whose switch is off. Anything else passes: an unknown id,
  // or the id of a network of another family, keeps the answer its route gave before the switches (for example 404
  // `EsploraNotConfigured` on a Bitcoin route).
  assertNotSwitchedOff(value: unknown, family: WalletFamily): void {
    if (isWalletNetwork(value) && NETWORK_FAMILIES[value] === family) {
      this.assertSwitchedOn(value);
    }
  }

  isEffective(network: WalletNetwork): boolean {
    return this.effective[network] === true;
  }

  // Whether any of the networks is effective (an address chain that serves several networks).
  anyEffective(networks: readonly WalletNetwork[]): boolean {
    return networks.some((network) => this.isEffective(network));
  }

  // The networks a client may use, by id, in the order of `WALLET_NETWORKS`.
  effectiveIds(): WalletNetwork[] {
    return WALLET_NETWORKS.filter((network) => this.isEffective(network));
  }

  // `networks` of GET /v1/wallet/config: every network with its effective state, never a missing key.
  toResponse(): Record<WalletNetwork, boolean> {
    const networks = {} as Record<WalletNetwork, boolean>;
    for (const network of WALLET_NETWORKS) {
      networks[network] = this.effective[network];
    }
    return networks;
  }
}
