import { REGTEST_ENVIRONMENTS, bitcoinBlockchainsOf } from '../bitcoin/chain/chain-networks';
import { WalletErrors } from '../common/wallet-error';
import type { WalletChainId } from '../entities/passkey-address.entity';
import type { WalletEnvironment } from './environment';
import { ENVIRONMENT_CONFIGS } from './environments';
import type { WalletFamilies, WalletFamily } from './wallet-families';
import type { WalletFeatures } from './wallet-features';

// The networks of the passkey wallet, by the exact ids of the asset registry and of the Bitcoin routes (README.md,
// "Wallet networks"): the four Bitcoin networks, Spark, Lightning (paid through Spark), the six EVM networks by the
// blockchain names of the DFX API, and the chain of the Waystone regtest experiment, which is its own chain and not
// `BitcoinRegtest`. Each has one activation switch per environment in src/config/environments/<env>.ts
// (`walletNetworks`).
export const WALLET_NETWORKS = [
  'Bitcoin',
  'BitcoinMutinynet',
  'BitcoinTestnet4',
  'BitcoinRegtest',
  'Spark',
  'Lightning',
  'Ethereum',
  'BinanceSmartChain',
  'Polygon',
  'Arbitrum',
  'Optimism',
  'Base',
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
  BinanceSmartChain: 'evm',
  Polygon: 'evm',
  Arbitrum: 'evm',
  Optimism: 'evm',
  Base: 'evm',
  Waystone: undefined,
};

export function networkFamily(network: WalletNetwork): WalletFamily | undefined {
  return NETWORK_FAMILIES[network];
}

// The networks an address chain of `GET /v1/wallet/chains` can serve: the `bitcoin` chain every Bitcoin network (the
// device registers the address of the network its key ring is on), the `ethereum` chain every EVM network (one address
// on all of them), and the `spark` chain Spark and Lightning: the Spark address is the identity of the one Spark wallet
// that Spark transfers and Lightning payments alike run on (a Lightning session needs it). A chain is listed while any
// of them is effective.
const CHAIN_NETWORKS: Readonly<Record<WalletChainId, readonly WalletNetwork[]>> = {
  bitcoin: ['Bitcoin', 'BitcoinMutinynet', 'BitcoinTestnet4', 'BitcoinRegtest'],
  ethereum: ['Ethereum', 'BinanceSmartChain', 'Polygon', 'Arbitrum', 'Optimism', 'Base'],
  spark: ['Spark', 'Lightning'],
};

export function chainNetworks(chain: WalletChainId): readonly WalletNetwork[] {
  return CHAIN_NETWORKS[chain];
}

/**
 * The Bitcoin networks an address can belong to, from its encoding: `bc1` and base58 `1`/`3` are mainnet (`Bitcoin`);
 * `bcrt1` is `BitcoinRegtest`; `tb1` and base58 `m`/`n`/`2` are valid on every signet and testnet alike, so they name
 * both `BitcoinMutinynet` and `BitcoinTestnet4` (base58 `m`/`n`/`2` also `BitcoinRegtest`, which shares their version
 * bytes); the address itself cannot tell them apart, so it is served while either is. The Waystone chain is never
 * named: its addresses are not registered here. Anything else names no network and grants nothing. Case follows
 * bech32 (all upper or all lower case); the address is not decoded further, as before.
 */
export function bitcoinAddressNetworks(address: unknown): readonly WalletNetwork[] {
  if (typeof address !== 'string') {
    return [];
  }
  const bech32 = address === address.toLowerCase() || address === address.toUpperCase() ? address.toLowerCase() : '';
  if (bech32.startsWith('bcrt1')) {
    return ['BitcoinRegtest'];
  }
  if (bech32.startsWith('bc1')) {
    return ['Bitcoin'];
  }
  if (bech32.startsWith('tb1')) {
    return ['BitcoinMutinynet', 'BitcoinTestnet4'];
  }
  if (/^[13][1-9A-HJ-NP-Za-km-z]{24,34}$/.test(address)) {
    return ['Bitcoin'];
  }
  if (/^[mn2][1-9A-HJ-NP-Za-km-z]{24,34}$/.test(address)) {
    return ['BitcoinMutinynet', 'BitcoinTestnet4', 'BitcoinRegtest'];
  }
  return [];
}

/** The networks one stored or sent address of `PUT` and `GET /v1/wallet/addresses` serves. */
export function addressNetworks(chain: WalletChainId, address: unknown): readonly WalletNetwork[] {
  return chain === 'bitcoin' ? bitcoinAddressNetworks(address) : CHAIN_NETWORKS[chain];
}

/**
 * The networks a business entry of DFX may name in the history while their family is off: such an entry was answered
 * before the wallet knew these networks, and the switched-off family must not hide it (`answersInHistory`).
 */
const NAMED_IN_HISTORY_WHILE_FAMILY_OFF: readonly WalletNetwork[] = [
  'BinanceSmartChain',
  'Polygon',
  'Arbitrum',
  'Optimism',
  'Base',
];

/** The networks the one Spark wallet serves: its balance (`Spark:BTC`) belongs to both. */
const SPARK_WALLET_SHARED: readonly WalletNetwork[] = ['Spark', 'Lightning'];

/**
 * The networks of a payment of the Spark wallet by the method the Breez SDK reported (`spark_payment.method`, `spark`
 * of a history detail): `lightning` is Lightning; `spark` (a transfer), `token`, `deposit` and `withdraw` are Spark; a
 * method this service does not know belongs to both, so it is answered only while both are effective (fail closed).
 */
export function sparkMethodNetworks(method: unknown): readonly WalletNetwork[] {
  if (method === 'lightning') {
    return ['Lightning'];
  }
  if (method === 'spark' || method === 'token' || method === 'deposit' || method === 'withdraw') {
    return ['Spark'];
  }
  return SPARK_WALLET_SHARED;
}

/** The network of an asset id of the registry, `<network id>:<symbol>`; undefined for anything else (`fiat:EUR`). */
export function assetNetwork(assetId: string): WalletNetwork | undefined {
  const network = assetId.split(':', 1)[0];
  return isWalletNetwork(network) ? network : undefined;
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
 * only through Spark); the EVM networks need `evm`; the Waystone chain needs the feature `waystoneRegtest` and an
 * environment of the experiment (`REGTEST_ENVIRONMENTS`).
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
    private readonly environment: string | undefined,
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
    if (families.length > 0 && families.every((family) => family !== undefined && !this.families.isEnabled(family))) {
      throw WalletErrors.walletFamilyDisabled();
    }
    this.assertAnySwitchedOn(networks);
  }

  // Refuses a value that names a known network of the family whose switch is off. Anything else passes: an unknown id,
  // or the id of a network of another family, keeps the answer its route gave before the switches (for example 404
  // `EsploraNotConfigured` on a Bitcoin route).
  //
  // A Bitcoin network the environment does not answer at all (`bitcoinBlockchainsOf`, testnet4 and regtest outside
  // `loc`) passes as well: its route keeps the 404 `EsploraNotConfigured` it answered before the switches, whatever its
  // switch says.
  assertNotSwitchedOff(value: unknown, family: WalletFamily): void {
    if (!isWalletNetwork(value) || NETWORK_FAMILIES[value] !== family) {
      return;
    }
    if (family === 'bitcoin' && !bitcoinBlockchainsOf(this.environment).includes(value)) {
      return;
    }
    this.assertSwitchedOn(value);
  }

  isEffective(network: WalletNetwork): boolean {
    return this.effective[network] === true;
  }

  // Whether any of the networks is effective (an address chain that serves several networks); false for none.
  anyEffective(networks: readonly WalletNetwork[]): boolean {
    return networks.some((network) => this.isEffective(network));
  }

  // Refuses with 403 `WalletNetworkDisabled` unless one of the networks is effective; an empty list grants nothing.
  assertAnyEffective(networks: readonly WalletNetwork[]): void {
    if (!this.anyEffective(networks)) {
      throw WalletErrors.walletNetworkDisabled();
    }
  }

  // Whether data of the network id may be answered: false only for a known network that is not effective. An id that
  // is no network of the wallet (the fiat balances, a business entry of DFX) is not this policy's to hide.
  answers(networkId: string): boolean {
    return !isWalletNetwork(networkId) || this.isEffective(networkId);
  }

  // `answers` for a network a history entry names, with one exception: while the family of the network is off, the
  // networks of `NAMED_IN_HISTORY_WHILE_FAMILY_OFF` are answered whatever their switch says, so a purchase or sale of
  // DFX on Polygon stays in the history. With the family on their switch decides like every other.
  private answersInHistory(networkId: string): boolean {
    if (isWalletNetwork(networkId) && NAMED_IN_HISTORY_WHILE_FAMILY_OFF.includes(networkId)) {
      const family = NETWORK_FAMILIES[networkId] as WalletFamily;
      return !this.families.isEnabled(family) || this.isEffective(networkId);
    }
    return this.answers(networkId);
  }

  // Whether a history entry with these chain transactions may be answered: only when every one of them is answered
  // (`answersInHistory`). An entry with one transaction on a network that is not effective is withheld whole, also when
  // its other transactions are on effective networks, so no part of it reveals the network that is off. An entry without
  // a chain transaction (a business transaction still open, a movement of the fiat balance) belongs to no network.
  answersChainTxs(chainTxIds: readonly { networkId: string }[]): boolean {
    return chainTxIds.every((tx) => this.answersInHistory(tx.networkId));
  }

  // Whether a history entry may be answered: only when nothing of it names a network that is not effective, neither a
  // chain transaction nor the asset (`<network id>:<symbol>`) of a leg, a fee, a rate or a chain transaction of its
  // detail. So an open business transaction of DFX, which has no chain transaction yet but pays out on such a network,
  // is withheld as well, also when only a rate names its payout asset (no output amount yet). An entry that names no
  // network of the wallet (a movement of the fiat balance, a fiat-only leg) answers as before, and so does one that
  // names an EVM network other than Ethereum while the family `evm` is off (`answersInHistory`).
  //
  // A payment of the Spark wallet (detail `spark`) is judged by its method as well: a Lightning payment is withheld while
  // Lightning is not effective, a Spark transfer while Spark is not, though both move the one Spark wallet's BTC.
  answersEntry(entry: {
    chainTxIds: readonly { networkId: string }[];
    legs?: readonly { assetId: string }[];
    fees?: readonly { assetId?: string; currency?: string }[];
    chainTransactions?: readonly { networkId: string; assetId: string }[];
    rates?: readonly { from: string; to: string }[];
    spark?: { method?: unknown } | null;
  }): boolean {
    const assetAnswered = (assetId: string | undefined) => {
      const network = assetId === undefined ? undefined : assetNetwork(assetId);
      // `answersAsset` alone knows that `Spark:BTC` belongs to Spark and Lightning.
      return (
        network === undefined || (network === 'Spark' ? this.answersAsset(assetId) : this.answersInHistory(network))
      );
    };
    return (
      this.answersChainTxs(entry.chainTxIds) &&
      (entry.legs ?? []).every((leg) => assetAnswered(leg.assetId)) &&
      (entry.fees ?? []).every((fee) => assetAnswered(fee.assetId)) &&
      (entry.chainTransactions ?? []).every((tx) => this.answersInHistory(tx.networkId) && assetAnswered(tx.assetId)) &&
      (entry.rates ?? []).every((rate) => assetAnswered(rate.from) && assetAnswered(rate.to)) &&
      (entry.spark ? sparkMethodNetworks(entry.spark.method).every((network) => this.isEffective(network)) : true)
    );
  }

  // Whether data of an asset (`<network id>:<symbol>` of the registry) may be answered: not while its network is not
  // effective. The asset of the Spark wallet (`Spark:BTC`) is the one balance Spark transfers and Lightning payments
  // share, so it is answered while either of them is effective. An id that names no network (`fiat:EUR`) is answered.
  answersAsset(assetId: string): boolean {
    const network = assetNetwork(assetId);
    if (network === undefined) {
      return true;
    }
    return network === 'Spark' ? this.anyEffective(SPARK_WALLET_SHARED) : this.isEffective(network);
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
