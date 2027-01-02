import { ExecutionContext, HttpException, INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AddressFamilyGuard } from '../src/addresses/address-family.guard';
import { AddressesService } from '../src/addresses/addresses.service';
import { AssetsService } from '../src/assets/assets.service';
import { AssetRegistryStore, RegistryFilter } from '../src/assets/asset-registry.store';
import { createWalletNetworks } from '../src/config/config.module';
import {
  WALLET_ENVIRONMENTS,
  WalletEnvironment,
  readWalletRuntimeConfig,
  validateEnvironment,
} from '../src/config/environment';
import { ENVIRONMENT_CONFIGS } from '../src/config/environments';
import { WalletConfigController } from '../src/config/wallet-config.controller';
import { WalletFamilies } from '../src/config/wallet-families';
import { WalletFeatures } from '../src/config/wallet-features';
import { RequireWalletNetwork, WalletNetworkGuard } from '../src/config/wallet-network.guard';
import {
  WALLET_NETWORKS,
  WalletNetwork,
  WalletNetworks,
  addressNetworks,
  assetNetwork,
  bitcoinAddressNetworks,
  chainNetworks,
  effectiveWalletNetworks,
  isTestNetwork,
  networkFamily,
  parseWalletNetworkSwitches,
  readWalletNetworks,
} from '../src/config/wallet-networks';
import { DfxHistoryService, decodeCursor } from '../src/dfx-history/dfx-history.service';
import { DfxHistoryStore } from '../src/dfx-history/dfx-history.store';
import { PortfolioService } from '../src/portfolio/portfolio.service';
import { PortfolioStore } from '../src/portfolio/portfolio.store';
import { SparkReceiveNetworkGuard, SparkSendNetworkGuard } from '../src/spark/spark-network.guard';
import { sparkReceiveNetwork, sparkSendNetwork } from '../src/spark/spark-networks';
import { WalletDataService } from '../src/wallet/wallet-data.service';
import { WalletsNetworkGuard } from '../src/wallets/wallets-network.guard';
import { WalletsService } from '../src/wallets/wallets.service';
import { WalletsStore } from '../src/wallets/wallets.store';
import { EncryptedSecretStore } from '../src/encrypted-secret/encrypted-secret.store';
import { withSwitches } from './environment-switches.fixtures';
import { holdingRow } from './portfolio-rows.fixtures';
import { VALID_SPARK_ADDRESS } from './spark-address.fixtures';
import { acceptingSparkProofs } from './spark-identity-proof.fixtures';
import { allFamiliesOff, allFamiliesOn, launchFamilies } from './wallet-families.fixtures';
import { allFeaturesOn, featuresWith } from './wallet-features.fixtures';
import { lifetimesWith } from './wallet-lifetimes.fixtures';
import { networkSwitches, networksWith } from './wallet-networks.fixtures';
import { CORE } from './wallets/device.fixtures';

const BASE_ENV = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:5432/wallet',
  WALLET_SESSION_SECRET: 'a-session-secret-with-at-least-32-characters',
};

const ALL_ON = { bitcoin: true, spark: true, evm: true };
// A BOLT11 invoice of mainnet (a test vector of BOLT 11).
const BOLT11 =
  'lnbc1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq9qrsgq357wnc5r2ueh7ck6q93dj32dlqnls087fxdwk8qakdyafkq3yap9us6v52vjjsrvywa6rt52cm9r9zqt8r2t7mlcwspyetp5h2tztugp9lfyql';

// The address encodings of each Bitcoin network (BIP-173 test vectors and the forms the device derives).
const BC1 = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const TB1 = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
const BCRT1 = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
const P2PKH_MAIN = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2';
const P2PKH_TEST = 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn';

type Outcome = { status: number; code: string } | 'passed';

function code(work: () => unknown): Outcome {
  try {
    work();
    return 'passed';
  } catch (error) {
    if (error instanceof HttpException) {
      return { status: error.getStatus(), code: (error.getResponse() as { code: string }).code };
    }
    throw error;
  }
}

async function codeAsync(work: () => Promise<unknown>): Promise<Outcome> {
  try {
    await work();
    return 'passed';
  } catch (error) {
    if (error instanceof HttpException) {
      return { status: error.getStatus(), code: (error.getResponse() as { code: string }).code };
    }
    throw error;
  }
}

const NETWORK_OFF = { status: 403, code: 'WalletNetworkDisabled' };
const FAMILY_OFF = { status: 403, code: 'WalletFamilyDisabled' };
const NONE_ON = Object.fromEntries(WALLET_NETWORKS.map((network) => [network, false])) as Record<
  WalletNetwork,
  boolean
>;
const EVM_NETWORKS: WalletNetwork[] = ['Ethereum', 'BinanceSmartChain', 'Polygon', 'Arbitrum', 'Optimism', 'Base'];
const EVM_OFF = Object.fromEntries(EVM_NETWORKS.map((network) => [network, false])) as Partial<
  Record<WalletNetwork, boolean>
>;

function httpContext(request: { body?: unknown; query?: unknown; params?: unknown }): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
}

function effective(
  switches: Partial<Record<WalletNetwork, boolean>>,
  environment: string | undefined,
  families: Record<'bitcoin' | 'spark' | 'evm', boolean> = ALL_ON,
  waystoneRegtest = true,
): Record<WalletNetwork, boolean> {
  return effectiveWalletNetworks({
    switches: networkSwitches(switches),
    families,
    features: { waystoneRegtest },
    environment,
  });
}

// No test here pins the shipped value of a network switch (CONTRIBUTING.md, "Switch changes"): the tests compare with
// the value the file has, or set a switch themselves.
describe('wallet network configuration', () => {
  it('names exactly the networks of the wallet registry and the routes', () => {
    expect([...WALLET_NETWORKS]).toEqual([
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
    ]);
  });

  it('keeps the Waystone chain apart from BitcoinRegtest and from every family', () => {
    expect(networkFamily('Waystone')).toBeUndefined();
    expect(networkFamily('BitcoinRegtest')).toBe('bitcoin');
    expect(networkFamily('Lightning')).toBe('spark');
    expect(networkFamily('Spark')).toBe('spark');
    expect(WALLET_NETWORKS.filter((network) => networkFamily(network) === 'evm')).toEqual(EVM_NETWORKS);
  });

  it.each(WALLET_ENVIRONMENTS)('reads the networks of %s from its file, each true or false', (environment) => {
    const file = ENVIRONMENT_CONFIGS[environment].walletNetworks as Record<string, unknown>;
    expect(Object.keys(file).sort()).toEqual([...WALLET_NETWORKS].sort());
    for (const network of WALLET_NETWORKS) {
      expect(typeof file[network]).toBe('boolean');
    }
    expect(readWalletNetworks(environment)).toEqual(file);
  });

  it.each(WALLET_ENVIRONMENTS)('follows each network switch of %s in both positions', (environment) => {
    for (const network of WALLET_NETWORKS) {
      for (const flag of [true, false]) {
        withSwitches(environment, { walletNetworks: { [network]: flag } }, () => {
          expect(readWalletNetworks(environment)[network]).toBe(flag);
        });
      }
    }
  });

  it.each([
    ['a missing network', { Bitcoin: true }],
    ['a string instead of a boolean', { ...networkSwitches(), Spark: 'true' }],
    ['a number instead of a boolean', { ...networkSwitches(), Lightning: 1 }],
    ['an undefined value', { ...networkSwitches(), Waystone: undefined }],
    ['a null value', { ...networkSwitches(), Ethereum: null }],
    ['an unknown network', { ...networkSwitches(), Litecoin: true }],
    ['a key in another case', { ...networkSwitches(), bitcoin: true }],
    ['an inherited key only', Object.create(networkSwitches())],
    ['an array', WALLET_NETWORKS.map(() => true)],
    ['null', null],
    ['a boolean', true],
  ])('refuses %s', (_case, value) => {
    expect(() => parseWalletNetworkSwitches(value, 'test')).toThrow();
  });

  it.each(WALLET_ENVIRONMENTS)('stops boot of %s when its file misses, mistypes or adds a network', (environment) => {
    for (const [change, message] of [
      [{ Waystone: undefined }, 'walletNetworks.Waystone must be true or false'],
      [{ Lightning: 'yes' }, 'walletNetworks.Lightning must be true or false'],
      [{ Dogecoin: true }, 'unknown wallet networks Dogecoin'],
    ] as const) {
      withSwitches(environment, { walletNetworks: change as never }, () => {
        expect(() => readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: environment })).toThrow(message);
        expect(() => validateEnvironment({ ...BASE_ENV, ENVIRONMENT: environment })).toThrow(message);
      });
    }
  });

  it('refuses a missing or unknown ENVIRONMENT instead of a default', () => {
    for (const value of [undefined, '', 'staging', '__proto__']) {
      expect(() =>
        createWalletNetworks({ get: () => value } as unknown as ConfigService, allFamiliesOn(), allFeaturesOn()),
      ).toThrow('ENVIRONMENT must be one of prd, stg, dev, or loc');
    }
  });

  // A local run with a test profile takes families and features of the profile, and keeps the networks of loc.
  it.each(['dev', 'stg'] as const)(
    'takes the network switches of loc on a local run with the profile %s',
    (profile) => {
      withSwitches(profile, { walletNetworks: { BitcoinRegtest: false } }, () => {
        withSwitches('loc', { walletNetworks: { BitcoinRegtest: true } }, () => {
          const values: Record<string, string> = { ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: profile };
          const config = { get: (key: string) => values[key] };
          const networks = createWalletNetworks(config as unknown as ConfigService, allFamiliesOn(), allFeaturesOn());
          expect(networks.isSwitchedOn('BitcoinRegtest')).toBe(true);
          expect(networks.isEffective('BitcoinRegtest')).toBe(true);
        });
      });
    },
  );

  it.each(WALLET_ENVIRONMENTS)('builds the policy of the running process of %s from its file', (environment) => {
    const config = { get: (key: string) => (key === 'ENVIRONMENT' ? environment : undefined) };
    const families = new WalletFamilies(ENVIRONMENT_CONFIGS[environment].walletFamilies);
    const features = new WalletFeatures(ENVIRONMENT_CONFIGS[environment].walletFeatures);
    const networks = createWalletNetworks(config as unknown as ConfigService, families, features);
    expect(networks.toResponse()).toEqual(
      effectiveWalletNetworks({
        switches: ENVIRONMENT_CONFIGS[environment].walletNetworks,
        families: ENVIRONMENT_CONFIGS[environment].walletFamilies,
        features: { waystoneRegtest: ENVIRONMENT_CONFIGS[environment].walletFeatures.waystoneRegtest },
        environment,
      }),
    );
  });
});

describe('effective networks', () => {
  // The environment matrix with every switch on: only the constraints that existed before the switches decide, so the
  // answer of an environment does not change when the switches are added on.
  it.each<[WalletEnvironment, WalletNetwork[]]>([
    ['prd', ['Bitcoin', 'BitcoinMutinynet', 'Spark', 'Lightning', ...EVM_NETWORKS, 'Waystone']],
    ['stg', ['Bitcoin', 'BitcoinMutinynet', 'Spark', 'Lightning', ...EVM_NETWORKS, 'Waystone']],
    ['dev', ['Bitcoin', 'BitcoinMutinynet', 'Spark', 'Lightning', ...EVM_NETWORKS, 'Waystone']],
    ['loc', [...WALLET_NETWORKS]],
  ])('in %s with every switch and family on', (environment, expected) => {
    const answer = effective({}, environment);
    expect(WALLET_NETWORKS.filter((network) => answer[network])).toEqual(expected);
  });

  it('grants no local test network for an unknown or missing environment', () => {
    for (const environment of [undefined, 'staging']) {
      expect(effective({}, environment)).toMatchObject({
        BitcoinTestnet4: false,
        BitcoinRegtest: false,
        Waystone: false,
      });
    }
  });

  // Zero, one and several networks switched off: exactly those are off, every other one keeps its value.
  it.each(WALLET_NETWORKS)('switches off %s alone and keeps every other network', (off) => {
    const answer = effective({ [off]: false }, 'loc');
    for (const network of WALLET_NETWORKS) {
      expect(answer[network]).toBe(network !== off);
    }
  });

  it('switches off several networks at once, all of them, and none', () => {
    const answer = effective({ BitcoinMutinynet: false, BitcoinTestnet4: false, BitcoinRegtest: false }, 'loc');
    expect(WALLET_NETWORKS.filter((network) => answer[network])).toEqual([
      'Bitcoin',
      'Spark',
      'Lightning',
      ...EVM_NETWORKS,
      'Waystone',
    ]);
    expect(Object.values(effective({}, 'loc')).every(Boolean)).toBe(true);
    expect(Object.values(effective(NONE_ON, 'loc')).some(Boolean)).toBe(false);
  });

  it('keeps Spark and Lightning independent', () => {
    expect(effective({ Spark: false }, 'loc')).toMatchObject({ Spark: false, Lightning: true });
    expect(effective({ Lightning: false }, 'loc')).toMatchObject({ Spark: true, Lightning: false });
  });

  it('keeps Waystone and BitcoinRegtest independent', () => {
    expect(effective({ BitcoinRegtest: false }, 'loc')).toMatchObject({ BitcoinRegtest: false, Waystone: true });
    expect(effective({ Waystone: false }, 'loc')).toMatchObject({ BitcoinRegtest: true, Waystone: false });
    expect(effective({}, 'dev')).toMatchObject({ BitcoinRegtest: false, Waystone: true });
  });

  it('keeps the family constraint: a switch never turns on a network of a family that is off', () => {
    const answer = effective({}, 'loc', { bitcoin: false, spark: false, evm: false });
    expect(WALLET_NETWORKS.filter((network) => answer[network])).toEqual(['Waystone']);
    const evmOff = effective({}, 'loc', { bitcoin: true, spark: true, evm: false });
    expect(WALLET_NETWORKS.filter((network) => !evmOff[network])).toEqual(EVM_NETWORKS);
  });

  it.each(WALLET_ENVIRONMENTS)('keeps the feature waystoneRegtest as a constraint of Waystone on %s', (environment) => {
    expect(effective({}, environment, ALL_ON, false).Waystone).toBe(false);
    expect(effective({}, environment, ALL_ON, true).Waystone).toBe(true);
    expect(effective({ Waystone: false }, environment, ALL_ON, true).Waystone).toBe(false);
  });

  it('keeps the policy of the running process unchanged when its answer is changed', () => {
    const networks = networksWith({ Spark: false });
    const answer = networks.toResponse();
    answer.Spark = true;
    expect(networks.isEffective('Spark')).toBe(false);
    expect(networks.effectiveIds()).not.toContain('Spark');
  });
});

describe('WalletNetworks refusals', () => {
  it('refuses a switched-off network with 403 WalletNetworkDisabled', () => {
    const networks = networksWith({ Lightning: false });
    expect(code(() => networks.assertSwitchedOn('Lightning'))).toEqual(NETWORK_OFF);
    expect(code(() => networks.assertSwitchedOn('Spark'))).toBe('passed');
  });

  it('keeps shared infrastructure open while any of its networks is on', () => {
    const both: WalletNetwork[] = ['Spark', 'Lightning'];
    expect(code(() => networksWith({ Spark: false }).assertAnySwitchedOn(both))).toBe('passed');
    expect(code(() => networksWith({ Lightning: false }).assertAnySwitchedOn(both))).toBe('passed');
    expect(code(() => networksWith({ Spark: false, Lightning: false }).assertAnySwitchedOn(both))).toEqual(NETWORK_OFF);
  });

  it('answers the family first, then the switch', () => {
    const familyOff = networksWith({ Ethereum: false }, { families: launchFamilies() });
    expect(code(() => familyOff.assertServed(['Ethereum']))).toEqual(FAMILY_OFF);
    expect(code(() => networksWith({ Ethereum: false }).assertServed(['Ethereum']))).toEqual(NETWORK_OFF);
    expect(code(() => networksWith().assertServed(['Ethereum']))).toBe('passed');
    expect(code(() => networksWith({}, { families: allFamiliesOff() }).assertServed(['Waystone']))).toBe('passed');
    expect(code(() => networksWith({ Waystone: false }).assertServed(['Waystone']))).toEqual(NETWORK_OFF);
  });

  it('refuses only a known network of the family named by a route', () => {
    const networks = networksWith({ BitcoinRegtest: false, Waystone: false });
    expect(code(() => networks.assertNotSwitchedOff('BitcoinRegtest', 'bitcoin'))).toEqual(NETWORK_OFF);
    for (const value of ['Waystone', 'Litecoin', '__proto__', undefined, 42, ['BitcoinRegtest']]) {
      expect(code(() => networks.assertNotSwitchedOff(value, 'bitcoin'))).toBe('passed');
    }
  });

  it('grants nothing for an empty list of networks', () => {
    expect(networksWith().anyEffective([])).toBe(false);
    expect(code(() => networksWith().assertAnyEffective([]))).toEqual(NETWORK_OFF);
  });

  it('answers data of a network only while it is effective, and data of no network always', () => {
    const networks = networksWith({ BitcoinMutinynet: false });
    expect(networks.answers('BitcoinMutinynet')).toBe(false);
    expect(networks.answers('Bitcoin')).toBe(true);
    expect(networks.answers('fiat')).toBe(true);
  });
});

describe('WalletNetworkGuard', () => {
  class Named {
    @RequireWalletNetwork('Spark', 'Lightning')
    shared() {}

    @RequireWalletNetwork('Lightning')
    lightning() {}

    bare() {}
  }

  function routeContext(handler: keyof Named): ExecutionContext {
    return {
      getHandler: () => Named.prototype[handler],
      getClass: () => Named,
      switchToHttp: () => ({ getRequest: () => ({}) }),
    } as unknown as ExecutionContext;
  }

  it('fails closed for a route without RequireWalletNetwork', () => {
    const guard = new WalletNetworkGuard(networksWith(), new Reflector());
    expect(() => guard.canActivate(routeContext('bare'))).toThrow('WalletNetworkGuard needs RequireWalletNetwork');
  });

  it('refuses a route while every named network is switched off', () => {
    const guard = new WalletNetworkGuard(networksWith({ Lightning: false }), new Reflector());
    expect(code(() => guard.canActivate(routeContext('lightning')))).toEqual(NETWORK_OFF);
    expect(code(() => guard.canActivate(routeContext('shared')))).toBe('passed');
    const both = new WalletNetworkGuard(networksWith({ Spark: false, Lightning: false }), new Reflector());
    expect(code(() => both.canActivate(routeContext('shared')))).toEqual(NETWORK_OFF);
  });
});

describe('Spark payments by network', () => {
  it('maps a receive method and a send destination to its network', () => {
    expect(sparkReceiveNetwork('sparkAddress')).toBe('Spark');
    expect(sparkReceiveNetwork('bolt11')).toBe('Lightning');
    expect(sparkReceiveNetwork('onchain')).toBeUndefined();
    expect(sparkSendNetwork(VALID_SPARK_ADDRESS)).toBe('Spark');
    expect(sparkSendNetwork(BOLT11)).toBe('Lightning');
    expect(sparkSendNetwork(`lightning:${BOLT11.toUpperCase()}`)).toBe('Lightning');
    expect(sparkSendNetwork('user@example.com')).toBeUndefined();
    expect(sparkSendNetwork(42)).toBeUndefined();
  });

  it('refuses a receive or a send only of the network that is switched off', () => {
    const lightningOff = networksWith({ Lightning: false });
    const sparkOff = networksWith({ Spark: false });
    const receive = (method: string) => httpContext({ body: { method } });
    const send = (destination: string) => httpContext({ body: { destination, amountSats: 1 } });
    expect(code(() => new SparkReceiveNetworkGuard(lightningOff).canActivate(receive('bolt11')))).toEqual(NETWORK_OFF);
    expect(code(() => new SparkReceiveNetworkGuard(lightningOff).canActivate(receive('sparkAddress')))).toBe('passed');
    expect(code(() => new SparkReceiveNetworkGuard(sparkOff).canActivate(receive('sparkAddress')))).toEqual(
      NETWORK_OFF,
    );
    expect(code(() => new SparkReceiveNetworkGuard(sparkOff).canActivate(receive('bolt11')))).toBe('passed');
    expect(code(() => new SparkSendNetworkGuard(lightningOff).canActivate(send(BOLT11)))).toEqual(NETWORK_OFF);
    expect(code(() => new SparkSendNetworkGuard(lightningOff).canActivate(send(VALID_SPARK_ADDRESS)))).toBe('passed');
    expect(code(() => new SparkSendNetworkGuard(sparkOff).canActivate(send(VALID_SPARK_ADDRESS)))).toEqual(NETWORK_OFF);
    expect(code(() => new SparkSendNetworkGuard(sparkOff).canActivate(send(BOLT11)))).toBe('passed');
  });

  it('lets a body that names no network through to validation', () => {
    const none = networksWith({ Spark: false, Lightning: false });
    for (const body of [undefined, null, 'text', {}, { method: 'x' }, { destination: 'nonsense' }]) {
      expect(code(() => new SparkReceiveNetworkGuard(none).canActivate(httpContext({ body })))).toBe('passed');
      expect(code(() => new SparkSendNetworkGuard(none).canActivate(httpContext({ body })))).toBe('passed');
    }
  });
});

describe('wallet routes that name a Bitcoin network', () => {
  it('refuses a switched-off network in the query or the body, and nothing else', () => {
    const guard = new WalletsNetworkGuard(networksWith({ BitcoinMutinynet: false }));
    expect(code(() => guard.canActivate(httpContext({ query: { blockchain: 'BitcoinMutinynet' } })))).toEqual(
      NETWORK_OFF,
    );
    expect(code(() => guard.canActivate(httpContext({ body: { blockchain: 'BitcoinMutinynet' } })))).toEqual(
      NETWORK_OFF,
    );
    for (const request of [
      {},
      { query: { blockchain: 'Bitcoin' } },
      { body: { blockchain: 'Litecoin' } },
      { body: [] },
    ]) {
      expect(code(() => guard.canActivate(httpContext(request)))).toBe('passed');
    }
  });
});

describe('Bitcoin addresses by their own network', () => {
  it.each<[string, WalletNetwork[]]>([
    [BC1, ['Bitcoin']],
    [BC1.toUpperCase(), ['Bitcoin']],
    [P2PKH_MAIN, ['Bitcoin']],
    ['3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', ['Bitcoin']],
    // tb1 is the same on Mutinynet and testnet4: both are named, neither is taken for the other.
    [TB1, ['BitcoinMutinynet', 'BitcoinTestnet4']],
    [P2PKH_TEST, ['BitcoinMutinynet', 'BitcoinTestnet4', 'BitcoinRegtest']],
    [BCRT1, ['BitcoinRegtest']],
    [BCRT1.toUpperCase(), ['BitcoinRegtest']],
  ])('names the networks of %s', (address, expected) => {
    expect(bitcoinAddressNetworks(address)).toEqual(expected);
    expect(addressNetworks('bitcoin', address)).toEqual(expected);
  });

  it('never names the Waystone chain, and nothing for text that is no Bitcoin address', () => {
    for (const address of [BCRT1, TB1, BC1, P2PKH_TEST]) {
      expect(bitcoinAddressNetworks(address)).not.toContain('Waystone');
    }
    for (const address of ['', 'x', 'Bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'ltc1qexample', '0xabc', 42, null]) {
      expect(bitcoinAddressNetworks(address)).toEqual([]);
    }
  });

  it('maps the other chains and the chain list to their networks', () => {
    expect(addressNetworks('spark', 'anything')).toEqual(['Spark', 'Lightning']);
    expect(addressNetworks('ethereum', 'anything')).toEqual(EVM_NETWORKS);
    expect(chainNetworks('ethereum')).toEqual(EVM_NETWORKS);
    expect(chainNetworks('bitcoin')).toEqual(['Bitcoin', 'BitcoinMutinynet', 'BitcoinTestnet4', 'BitcoinRegtest']);
    expect(chainNetworks('spark')).toEqual(['Spark', 'Lightning']);
  });
});

describe('addresses and chains by network', () => {
  function addresses(networks: WalletNetworks, rows: { chain: string; address: string }[]) {
    const repository = { findOneBy: jest.fn(async () => null), find: jest.fn(async () => rows) };
    const dataSource = {
      transaction: jest.fn(async (work: (manager: unknown) => Promise<unknown>) =>
        work({ create: (_entity: unknown, value: unknown) => value, save: async (value: unknown) => value }),
      ),
    };
    const service = new AddressesService(
      repository as any,
      dataSource as any,
      allFamiliesOn(),
      acceptingSparkProofs(),
      networks,
    );
    return { service, repository, dataSource };
  }

  const STORED = [
    { chain: 'bitcoin', address: BC1 },
    { chain: 'ethereum', address: '0x1111111111111111111111111111111111111111' },
    { chain: 'spark', address: VALID_SPARK_ADDRESS },
  ];

  it.each<[Partial<Record<WalletNetwork, boolean>>, string[]]>([
    [{}, ['bitcoin', 'ethereum', 'spark']],
    [{ Bitcoin: false }, ['ethereum', 'spark']],
    // One address serves every EVM network, so it stays while any of them is effective.
    [{ Ethereum: false }, ['bitcoin', 'ethereum', 'spark']],
    [{ ...EVM_OFF, Base: true }, ['bitcoin', 'ethereum', 'spark']],
    [EVM_OFF, ['bitcoin', 'spark']],
    [{ Spark: false }, ['bitcoin', 'ethereum', 'spark']],
    [{ Lightning: false }, ['bitcoin', 'ethereum', 'spark']],
    [{ Spark: false, Lightning: false }, ['bitcoin', 'ethereum']],
    [NONE_ON, []],
  ])('lists the stored addresses of the effective networks with %p off', async (off, expected) => {
    const listed = await addresses(networksWith(off), STORED).service.list('account');
    expect(listed.map((entry) => entry.chain)).toEqual(expected);
  });

  // Mainnet only: a testnet or regtest address stored earlier is not answered.
  it('lists a Bitcoin address only while one of its own networks is effective', async () => {
    const rowsOf = (address: string) => [{ chain: 'bitcoin', address }];
    const mainnetOnly = networksWith({ BitcoinMutinynet: false, BitcoinTestnet4: false, BitcoinRegtest: false });
    for (const address of [TB1, BCRT1, P2PKH_TEST, 'x']) {
      await expect(addresses(mainnetOnly, rowsOf(address)).service.list('a')).resolves.toEqual([]);
    }
    await expect(addresses(mainnetOnly, rowsOf(BC1)).service.list('a')).resolves.toHaveLength(1);
    // Mainnet off: the regtest address of a local run and the tb1 address of a test network are still answered.
    const testOnly = networksWith({ Bitcoin: false });
    for (const address of [TB1, BCRT1]) {
      await expect(addresses(testOnly, rowsOf(address)).service.list('a')).resolves.toHaveLength(1);
    }
    await expect(addresses(testOnly, rowsOf(BC1)).service.list('a')).resolves.toEqual([]);
    // tb1 while only one of Mutinynet and testnet4 is effective.
    for (const off of ['BitcoinMutinynet', 'BitcoinTestnet4'] as const) {
      await expect(addresses(networksWith({ [off]: false }), rowsOf(TB1)).service.list('a')).resolves.toHaveLength(1);
    }
    const noTb1 = networksWith({ BitcoinMutinynet: false, BitcoinTestnet4: false });
    await expect(addresses(noTb1, rowsOf(TB1)).service.list('a')).resolves.toEqual([]);
  });

  it('lists the address chains of the effective networks', async () => {
    const chainsWith = async (off: Partial<Record<WalletNetwork, boolean>>) =>
      ((await new WalletDataService(allFamiliesOn(), networksWith(off)).chains()) as { id: string }[]).map((c) => c.id);
    await expect(chainsWith({})).resolves.toEqual(['bitcoin', 'ethereum', 'spark']);
    // The bitcoin chain stays while any Bitcoin network is effective; its addresses are judged one by one.
    await expect(chainsWith({ Bitcoin: false })).resolves.toEqual(['bitcoin', 'ethereum', 'spark']);
    await expect(
      chainsWith({ Bitcoin: false, BitcoinMutinynet: false, BitcoinTestnet4: false, BitcoinRegtest: false }),
    ).resolves.toEqual(['ethereum', 'spark']);
    await expect(chainsWith({ ...EVM_OFF, Polygon: true })).resolves.toEqual(['bitcoin', 'ethereum', 'spark']);
    await expect(chainsWith({ ...EVM_OFF, Spark: false, Lightning: false })).resolves.toEqual(['bitcoin']);
    await expect(chainsWith(NONE_ON)).resolves.toEqual([]);
  });

  it('refuses storing an address of no effective network before any database access', async () => {
    const mainnetOnly = networksWith({ BitcoinMutinynet: false, BitcoinTestnet4: false, BitcoinRegtest: false });
    for (const address of [TB1, BCRT1, 'x']) {
      const { service, repository } = addresses(mainnetOnly, []);
      await expect(codeAsync(() => service.upsert('account', { chain: 'bitcoin', address }))).resolves.toEqual(
        NETWORK_OFF,
      );
      expect(repository.findOneBy).not.toHaveBeenCalled();
    }
    const stored = addresses(mainnetOnly, []);
    await expect(stored.service.upsert('account', { chain: 'bitcoin', address: BC1 })).resolves.toEqual({
      chain: 'bitcoin',
      address: BC1,
    });
    const testOnly = addresses(networksWith({ Bitcoin: false }), []);
    await expect(testOnly.service.upsert('account', { chain: 'bitcoin', address: BCRT1 })).resolves.toEqual({
      chain: 'bitcoin',
      address: BCRT1,
    });
  });

  it('refuses PUT of an address of no effective network in the guard, after the family check', () => {
    const body = (chain: string, address: unknown) => httpContext({ body: { chain, address } });
    const guard = new AddressFamilyGuard(allFamiliesOn(), networksWith({ ...EVM_OFF, Spark: false, Bitcoin: false }));
    expect(code(() => guard.canActivate(body('ethereum', '0x1')))).toEqual(NETWORK_OFF);
    const baseOnly = new AddressFamilyGuard(allFamiliesOn(), networksWith({ ...EVM_OFF, Base: true }));
    expect(code(() => baseOnly.canActivate(body('ethereum', '0x1')))).toBe('passed');
    expect(code(() => guard.canActivate(body('bitcoin', BC1)))).toEqual(NETWORK_OFF);
    expect(code(() => guard.canActivate(body('bitcoin', TB1)))).toBe('passed');
    // The Spark identity serves Lightning as well, so it stays storable while Lightning is on.
    expect(code(() => guard.canActivate(body('spark', VALID_SPARK_ADDRESS)))).toBe('passed');
    // A missing address, or an unknown chain, is left to the ValidationPipe (400).
    expect(code(() => guard.canActivate(httpContext({ body: { chain: 'bitcoin' } })))).toBe('passed');
    expect(code(() => guard.canActivate(body('unknown', 'x')))).toBe('passed');
    const familyOff = new AddressFamilyGuard(
      launchFamilies(),
      networksWith({ Ethereum: false }, { families: launchFamilies() }),
    );
    expect(code(() => familyOff.canActivate(body('ethereum', '0x1')))).toEqual(FAMILY_OFF);
  });
});

describe('portfolio and history by network', () => {
  const NOW = Date.parse('2026-12-21T12:00:00Z');
  const holding = (assetId: string, value: number | null, testValue: boolean) =>
    holdingRow(assetId, { balance: value === null ? null : '100', testValue, value });

  const POINTS = [
    { time: 1, value: 14 },
    { time: 2, value: 15.25 },
  ];

  function portfolio(networks: WalletNetworks, holdings: ReturnType<typeof holding>[], total: number) {
    const account = { walletsKey: 'k', checkedAt: new Date(NOW), syncedAt: new Date(NOW), total };
    const store = {
      quoteSyncedAt: async () => new Date(NOW),
      seriesSyncedAt: async () => new Date(NOW),
      walletsKey: async () => 'k',
      account: async () => account,
      holdings: async () => holdings,
      totalPoints: async () => POINTS,
    };
    const snapshotStore = { ...store, snapshot: async (work: (s: unknown) => unknown) => work(store) };
    return new PortfolioService(
      snapshotStore as unknown as PortfolioStore,
      featuresWith({}),
      allFamiliesOn(),
      networks,
    );
  }

  const HOLDINGS = [
    holding('Bitcoin:BTC', 10, false),
    holding('BitcoinMutinynet:BTC', 1, true),
    holding('fiat:EUR', 5.25, false),
  ];

  it('answers every holding and the stored total while every network is effective', async () => {
    const view = await portfolio(networksWith(), HOLDINGS, 15.25).portfolio('a', 'chf', NOW);
    expect(view.assets.map((asset) => asset.assetId)).toEqual(['Bitcoin:BTC', 'BitcoinMutinynet:BTC', 'fiat:EUR']);
    expect(view.total).toBe(15.25);
  });

  it('leaves out the holdings of a network that is not effective and their value', async () => {
    const view = await portfolio(networksWith({ Bitcoin: false }), HOLDINGS, 15.25).portfolio('a', 'chf', NOW);
    expect(view.assets.map((asset) => asset.assetId)).toEqual(['BitcoinMutinynet:BTC', 'fiat:EUR']);
    expect(view.holdings.map((entry) => entry.asset)).toEqual(['test:BTC', 'fiat:EUR']);
    // The test network counts only when nothing else is held: here the fiat balance is the total.
    expect(view.total).toBe(5.25);
    const testOff = await portfolio(networksWith({ BitcoinMutinynet: false }), HOLDINGS, 15.25).portfolio(
      'a',
      'chf',
      NOW,
    );
    expect(testOff.assets.map((asset) => asset.assetId)).toEqual(['Bitcoin:BTC', 'fiat:EUR']);
    expect(testOff.total).toBe(15.25);
    // A counted value that is not known leaves the total of what is still answered unknown.
    const unknown = [holding('Bitcoin:BTC', null, false), ...HOLDINGS.slice(1)];
    const unknownView = await portfolio(networksWith({ BitcoinMutinynet: false }), unknown, 15.25).portfolio(
      'a',
      'chf',
      NOW,
    );
    expect(unknownView.assets.map((asset) => asset.assetId)).toEqual(['Bitcoin:BTC', 'fiat:EUR']);
    expect(unknownView.total).toBeNull();
  });

  // The stored points total every held asset; they cannot be split at request time, so they are withheld whole.
  it('withholds the points of the portfolio history while a held asset is on a network that is not effective', async () => {
    const all = await portfolio(networksWith(), HOLDINGS, 15.25).history('a', 'chf', '1d', NOW);
    expect(all.points).toEqual(POINTS);
    const off = await portfolio(networksWith({ BitcoinMutinynet: false }), HOLDINGS, 15.25).history(
      'a',
      'chf',
      '1d',
      NOW,
    );
    expect(off.points).toEqual([
      { time: 1, value: null },
      { time: 2, value: null },
    ]);
    expect(off.testValue).toBe(false);
    // A network that is off but holds nothing of the account changes nothing.
    const notHeld = await portfolio(networksWith({ BitcoinRegtest: false, Spark: false }), HOLDINGS, 15.25).history(
      'a',
      'chf',
      '1d',
      NOW,
    );
    expect(notHeld.points).toEqual(POINTS);
  });

  it('keeps an account of fiat balances only as before, whatever the networks', async () => {
    const fiat = [holding('fiat:EUR', 5.25, false), holding('fiat:CHF', 4, false)];
    const none = Object.fromEntries(WALLET_NETWORKS.map((network) => [network, false]));
    const view = await portfolio(networksWith(none), fiat, 9.25).portfolio('a', 'chf', NOW);
    expect(view.assets.map((asset) => asset.assetId)).toEqual(['fiat:EUR', 'fiat:CHF']);
    expect(view.total).toBe(9.25);
    await expect(portfolio(networksWith(none), fiat, 9.25).history('a', 'chf', '1d', NOW)).resolves.toMatchObject({
      points: POINTS,
    });
  });

  it('keeps assetNetwork to the registry ids', () => {
    expect(assetNetwork('BitcoinMutinynet:BTC')).toBe('BitcoinMutinynet');
    expect(assetNetwork('fiat:EUR')).toBeUndefined();
    expect(assetNetwork('Litecoin:LTC')).toBeUndefined();
  });

  function history(networks: WalletNetworks) {
    const entry = (id: string, networkIds: string[], legAssets: string[] = []) => ({
      id,
      time: '2026-12-21T10:00:00.000Z',
      chainTxIds: networkIds.map((networkId) => ({ networkId, txId: 'a'.repeat(64) })),
      legs: legAssets.map((assetId) => ({ assetId, amount: '0.001', direction: 'in' })),
    });
    const entries = [
      entry('c-1', ['Bitcoin']),
      entry('c-2', ['BitcoinMutinynet']),
      entry('d-3', []),
      entry('d-4', ['BitcoinMutinynet', 'Bitcoin']),
      // An open buy of DFX: no chain transaction yet, its payout asset on Lightning.
      entry('d-5', [], ['Lightning:BTC']),
    ];
    const store = {
      page: async () => ({
        entries,
        networkParts: entries.map(() => ({ rates: [], fees: [], chainTransactions: [] })),
        matchedAt: null,
      }),
      entry: async (_account: string, id: string) => entries.find((candidate) => candidate.id === id),
    };
    const config = { get: () => undefined };
    return new DfxHistoryService(store as unknown as DfxHistoryStore, config as unknown as ConfigService, networks);
  }

  it('keeps every history entry of the production networks and leaves out those of a test network that is off', async () => {
    const all = await history(networksWith()).page('a', '10', undefined);
    expect(all.entries.map((entry) => entry.id)).toEqual(['c-1', 'c-2', 'd-3', 'd-4', 'd-5']);
    // d-4 mixes Mutinynet with mainnet: it is withheld whole.
    const mutinyOff = networksWith({ BitcoinMutinynet: false });
    const page = await history(mutinyOff).page('a', '10', undefined);
    expect(page.entries.map((entry) => entry.id)).toEqual(['c-1', 'd-3', 'd-5']);
    for (const id of ['c-2', 'd-4']) {
      await expect(codeAsync(() => history(mutinyOff).entry('a', id))).resolves.toEqual(NETWORK_OFF);
    }
    // Every network off, and no family on: the entries of Bitcoin and Lightning stay, list and detail alike.
    for (const none of [networksWith(NONE_ON), networksWith(NONE_ON, { families: allFamiliesOff() })]) {
      const kept = await history(none).page('a', '10', undefined);
      expect(kept.entries.map((entry) => entry.id)).toEqual(['c-1', 'd-3', 'd-5']);
      for (const { id } of kept.entries) {
        await expect(codeAsync(() => history(none).entry('a', id))).resolves.toBe('passed');
      }
    }
  });

  it('withholds an entry of a mixed chain transaction list through answersChainTxs', () => {
    const networks = networksWith({ BitcoinMutinynet: false, Ethereum: false });
    expect(networks.answersChainTxs([])).toBe(true);
    expect(networks.answersChainTxs([{ networkId: 'Bitcoin' }])).toBe(true);
    expect(networks.answersChainTxs([{ networkId: 'Bitcoin' }, { networkId: 'BitcoinMutinynet' }])).toBe(false);
    // A production network that is off, and an id that is no network of the wallet.
    expect(networks.answersChainTxs([{ networkId: 'Ethereum' }, { networkId: 'Litecoin' }])).toBe(true);
  });

  it('keeps the cursor on the last entry read when it is left out', async () => {
    const service = history(networksWith({ BitcoinMutinynet: false }));
    const page = await service.page('a', '2', undefined);
    expect(page.entries.map((entry) => entry.id)).toEqual(['c-1']);
    expect(decodeCursor(page.nextCursor as string)).toMatchObject({ id: 'c-2' });
  });

  it('fills a page with the entries of a production network that is off', async () => {
    const page = await history(networksWith({ Bitcoin: false })).page('a', '1', undefined);
    expect(page.entries.map((entry) => entry.id)).toEqual(['c-1']);
    expect(decodeCursor(page.nextCursor as string)).toMatchObject({ id: 'c-1' });
  });
});

describe('GET /v1/wallet/assets and GET /v1/wallet/config agree', () => {
  function assetsWith(networks: WalletNetworks, environment = 'loc') {
    const filters: RegistryFilter[] = [];
    const store = {
      read: jest.fn(async (filter: RegistryFilter) => {
        filters.push(filter);
        return { networks: [], assets: [], changedAt: new Date('2026-12-21T00:00:00Z') };
      }),
    };
    const config = { get: (key: string) => (key === 'ENVIRONMENT' ? environment : undefined) };
    const service = new AssetsService(
      store as unknown as AssetRegistryStore,
      allFamiliesOn(),
      config as unknown as ConfigService,
      networks,
    );
    return { service, filters };
  }

  it.each<[string, Partial<Record<WalletNetwork, boolean>>]>([
    ['none', {}],
    ['Mutinynet', { BitcoinMutinynet: false }],
    ['the test networks', { BitcoinMutinynet: false, BitcoinTestnet4: false, BitcoinRegtest: false }],
    ['Spark', { Spark: false }],
    ['Lightning and Ethereum', { Lightning: false, Ethereum: false }],
    ['every network', NONE_ON],
  ])('asks the registry for exactly the effective networks with %s off', async (_case, off) => {
    const networks = networksWith(off);
    const { service, filters } = assetsWith(networks);
    await service.list();
    const config = networks.toResponse();
    expect(filters[0].networks).toEqual(WALLET_NETWORKS.filter((network) => config[network]));
  });

  describe('over HTTP', () => {
    let app: INestApplication;

    beforeAll(async () => {
      const families = allFamiliesOn();
      const features = featuresWith({ emailPasswordLogin: false });
      const networks = networksWith(
        { BitcoinMutinynet: false, BitcoinTestnet4: false, BitcoinRegtest: false, Lightning: false, Polygon: false },
        { families, features, environment: 'dev' },
      );
      const moduleRef = await Test.createTestingModule({
        controllers: [WalletConfigController],
        providers: [
          { provide: WalletFamilies, useValue: families },
          { provide: WalletFeatures, useValue: features },
          { provide: ConfigService, useValue: { get: () => undefined } },
          { provide: WalletNetworks, useValue: networks },
        ],
      }).compile();
      app = moduleRef.createNestApplication({ logger: false });
      app.setGlobalPrefix('v1');
      await app.listen(0, '127.0.0.1');
    });

    afterAll(async () => {
      await app?.close();
    });

    it('answers every network with its effective state next to the unchanged families and features', async () => {
      const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
      const response = await fetch(`${baseUrl}/v1/wallet/config`);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.networks).toEqual({
        Bitcoin: true,
        BitcoinMutinynet: false,
        BitcoinTestnet4: false,
        BitcoinRegtest: false,
        Spark: true,
        Lightning: false,
        Ethereum: true,
        BinanceSmartChain: true,
        Polygon: false,
        Arbitrum: true,
        Optimism: true,
        Base: true,
        Waystone: true,
      });
      expect(Object.keys(body).sort()).toEqual(['families', 'features', 'networks']);
      expect(body.families).toEqual(ALL_ON);
      expect(typeof body.features.assetList).toBe('boolean');
    });
  });
});

describe('the wallet list by network', () => {
  const W_MAIN = '00000000-0000-4000-8000-0000000000a1';
  const W_TEST = '00000000-0000-4000-8000-0000000000a2';
  const W_XPUB = '00000000-0000-4000-8000-0000000000a3';
  const XPUB_DESCRIPTOR = CORE.descriptor;
  const CREATED = new Date('2026-12-01T00:00:00Z');
  const descriptor = (id: string, blockchain: string) => ({
    id,
    wallet: null,
    blockchain,
    descriptor: `wpkh([00000000/84h/1h/0h]tpub${id})`,
    scannedAt: CREATED,
    unsynced: 0,
    errors: 0,
  });
  const address = (wallet: string, blockchain: string, value: string) => ({
    wallet,
    blockchain,
    address: value,
    scriptType: 'wpkh',
    descriptor: null,
    chain: null,
    index: null,
    status: 'synced' as const,
    visible: true,
    refused: false,
  });

  function wallets(networks: WalletNetworks) {
    const store = {
      topUpXpubWallets: async () => new Set<string>(),
      accountCreatedAt: async () => CREATED,
      wallets: async () => [
        {
          id: W_XPUB,
          kind: 'xpub',
          blockchain: 'BitcoinMutinynet',
          descriptor: XPUB_DESCRIPTOR,
          createdAt: CREATED,
          name: null,
          scannedAt: null,
          bound: false,
        },
        {
          id: W_MAIN,
          kind: 'address',
          blockchain: 'Bitcoin',
          descriptor: null,
          createdAt: CREATED,
          name: null,
          scannedAt: null,
          bound: false,
        },
        {
          id: W_TEST,
          kind: 'address',
          blockchain: 'BitcoinMutinynet',
          descriptor: null,
          createdAt: CREATED,
          name: null,
          scannedAt: null,
          bound: false,
        },
      ],
      descriptors: async () => [descriptor('d1', 'Bitcoin'), descriptor('d2', 'BitcoinMutinynet')],
      rename: async () => true,
      markScanned: async () => undefined,
      addresses: async () => [address(W_MAIN, 'Bitcoin', BC1), address(W_TEST, 'BitcoinMutinynet', TB1)],
    };
    const secrets = { list: async () => [] };
    const config = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) };
    return new WalletsService(
      config as unknown as ConfigService,
      allFamiliesOn(),
      store as unknown as WalletsStore,
      secrets as unknown as EncryptedSecretStore,
      featuresWith({ walletNames: false }),
      networks,
      lifetimesWith(),
    );
  }

  it('answers every wallet with all of its networks while every network is effective', async () => {
    const { items } = await wallets(networksWith()).list('a');
    expect(items.map((item) => [item.id, item.blockchains])).toEqual([
      ['passkey', ['Bitcoin', 'BitcoinMutinynet']],
      [W_MAIN, ['Bitcoin']],
      [W_TEST, ['BitcoinMutinynet']],
      [W_XPUB, ['BitcoinMutinynet']],
    ]);
  });

  // The wallets stay (a device still opens their keys), but nothing they hold on a network that is off is answered.
  it('leaves out the blockchains, descriptors and addresses of a network that is not effective', async () => {
    const { items } = await wallets(networksWith({ BitcoinMutinynet: false })).list('a');
    expect(items.map((item) => item.id)).toEqual(['passkey', W_MAIN, W_TEST, W_XPUB]);
    const shown = JSON.stringify(items);
    expect(shown).not.toContain('BitcoinMutinynet');
    expect(shown).not.toContain(TB1);
    expect(items[0].descriptors.map((row) => row.blockchain)).toEqual(['Bitcoin']);
    expect(items[1].addresses.map((row) => row.address)).toEqual([BC1]);
    expect(items[2]).toMatchObject({ blockchains: [], descriptors: [], addresses: [] });
  });

  // POST /v1/wallet/wallets/:id/name names no blockchain, so the guard cannot refuse it; its answer follows the list.
  it('answers a renamed wallet as the list shows it, without what it holds on a network that is off', async () => {
    const renamed = await wallets(networksWith({ BitcoinMutinynet: false })).rename('a', W_TEST, { name: 'Test' });
    expect(renamed).toMatchObject({ id: W_TEST, blockchains: [], descriptors: [], addresses: [] });
    expect(JSON.stringify(renamed)).not.toContain(TB1);
    const shown = await wallets(networksWith()).rename('a', W_TEST, { name: 'Test' });
    expect(shown.addresses.map((row) => row.address)).toEqual([TB1]);
  });

  it('leaves out the account descriptor of an xpub wallet on a network that is off, also after a rename', async () => {
    const off = networksWith({ BitcoinMutinynet: false });
    const { items } = await wallets(off).list('a');
    const xpub = items.find((item) => item.id === W_XPUB);
    expect(xpub).toMatchObject({ kind: 'xpub', blockchains: [], descriptor: null, descriptors: [], addresses: [] });
    expect(xpub).toMatchObject({ receive: null, receiveMissing: 'sync-error' });
    // Its state comes from what is shown: nothing, so `none`.
    expect(xpub?.syncState).toBe('none');
    expect(JSON.stringify(items)).not.toContain('tpubDDPRy5');
    const renamed = await wallets(off).rename('a', W_XPUB, { name: 'Cold' });
    expect(renamed.descriptor).toBeNull();
    const on = await wallets(networksWith()).list('a');
    expect(on.items.find((item) => item.id === W_XPUB)).toMatchObject({
      blockchains: ['BitcoinMutinynet'],
      descriptor: XPUB_DESCRIPTOR,
    });
  });
});

describe('answersEntry', () => {
  const TEST_NETWORKS: WalletNetwork[] = ['BitcoinMutinynet', 'BitcoinTestnet4', 'BitcoinRegtest', 'Waystone'];

  /** Entries that name the network in one place each: a chain transaction, a leg, a fee, a rate, or the detail. */
  const naming = (network: string) => {
    const assetId = `${network}:BTC`;
    return [
      { chainTxIds: [{ networkId: 'Bitcoin' }, { networkId: network }] },
      { chainTxIds: [], legs: [{ assetId: 'Bitcoin:BTC' }, { assetId }] },
      { chainTxIds: [], fees: [{ currency: 'EUR' }, { assetId }] },
      { chainTxIds: [], rates: [{ from: 'EUR', to: assetId }] },
      { chainTxIds: [], rates: [{ from: assetId, to: 'EUR' }] },
      { chainTxIds: [], chainTransactions: [{ networkId: network, assetId: 'Bitcoin:BTC' }] },
      { chainTxIds: [], chainTransactions: [{ networkId: 'Bitcoin', assetId }] },
    ];
  };

  it('tells the test networks from the production networks', () => {
    expect(WALLET_NETWORKS.filter(isTestNetwork)).toEqual(TEST_NETWORKS);
  });

  it.each(WALLET_NETWORKS.filter((network) => !isTestNetwork(network)))(
    'answers an entry that names %s anywhere, whether it is switched off, its family is off, or it is on',
    (network) => {
      for (const networks of [
        networksWith(),
        networksWith({ [network]: false }),
        networksWith({}, { families: allFamiliesOff() }),
      ]) {
        expect(naming(network).map((entry) => networks.answersEntry(entry))).toEqual(naming(network).map(() => true));
      }
      // The switch and the family keep their purpose everywhere else.
      expect(networksWith({ [network]: false }).answers(network)).toBe(false);
      expect(networksWith({}, { families: allFamiliesOff() }).answersAsset(`${network}:BTC`)).toBe(false);
    },
  );

  it.each(TEST_NETWORKS)('withholds an entry that names %s anywhere while it is not effective', (network) => {
    const on = networksWith();
    expect(naming(network).map((entry) => on.answersEntry(entry))).toEqual(naming(network).map(() => true));
    const off = networksWith({ [network]: false });
    expect(naming(network).map((entry) => off.answersEntry(entry))).toEqual(naming(network).map(() => false));
  });

  // The switch alone does not make a test network effective: prd answers neither testnet4 nor regtest.
  it('withholds an entry of a test network the environment does not serve, though its switch is on', () => {
    const prd = networksWith({}, { environment: 'prd' });
    for (const network of ['BitcoinTestnet4', 'BitcoinRegtest']) {
      expect(naming(network).map((entry) => prd.answersEntry(entry))).toEqual(naming(network).map(() => false));
    }
  });

  it('answers an entry of an unknown network and of fiat only, whatever is off', () => {
    const none = networksWith(NONE_ON);
    expect(naming('Litecoin').map((entry) => none.answersEntry(entry))).toEqual(naming('Litecoin').map(() => true));
    expect(none.answersEntry({ chainTxIds: [], legs: [], fees: [{ currency: 'CHF' }] })).toBe(true);
    expect(none.answersEntry({ chainTxIds: [], legs: [{ assetId: 'fiat:EUR' }] })).toBe(true);
  });
});

describe('the detail of an open DFX entry by network', () => {
  // A buy that is still processing: no output amount, so no asset leg and no chain transaction, but its rate names the
  // payout asset.
  const openBuy = (network: WalletNetwork) => ({
    id: 'd-7',
    time: '2026-12-21T10:00:00.000Z',
    legs: [],
    fiatLegs: [{ currency: 'EUR', amount: '100.00', direction: 'out' }],
    chainTxIds: [],
    fees: [{ kind: 'dfx', amount: '1.00', currency: 'EUR' }],
    rates: [{ from: 'EUR', to: `${network}:BTC`, rate: '0.00001', kind: 'exchange' }],
    chainTransactions: [],
  });

  function service(networks: WalletNetworks, payout: WalletNetwork) {
    const { rates, fees, chainTransactions, ...listView } = openBuy(payout);
    const store = {
      entry: async () => openBuy(payout),
      page: async () => ({ entries: [listView], networkParts: [{ rates, fees, chainTransactions }], matchedAt: null }),
    };
    const config = { get: () => undefined };
    return new DfxHistoryService(store as unknown as DfxHistoryStore, config as unknown as ConfigService, networks);
  }

  it('answers it while its payout network is a production network that is off, in list and detail', async () => {
    const lightningOff = service(networksWith({ Lightning: false }), 'Lightning');
    await expect(lightningOff.entry('a', 'd-7')).resolves.toEqual(openBuy('Lightning'));
    expect((await lightningOff.page('a', '10', undefined)).entries.map((entry) => entry.id)).toEqual(['d-7']);
  });

  it('answers 403 WalletNetworkDisabled while its payout network is a test network that is off', async () => {
    const off = networksWith({ BitcoinMutinynet: false });
    await expect(codeAsync(() => service(off, 'BitcoinMutinynet').entry('a', 'd-7'))).resolves.toEqual(NETWORK_OFF);
    await expect(service(networksWith(), 'BitcoinMutinynet').entry('a', 'd-7')).resolves.toMatchObject({ id: 'd-7' });
  });

  // The list view has no rates: the store reads them from the detail for the policy, so list and detail agree.
  it('leaves it out of the history list while that test network is off, and lists it while it is on', async () => {
    const off = await service(networksWith({ BitcoinMutinynet: false }), 'BitcoinMutinynet').page('a', '10', undefined);
    expect(off.entries).toEqual([]);
    const on = await service(networksWith(), 'BitcoinMutinynet').page('a', '10', undefined);
    expect(on.entries.map((entry) => entry.id)).toEqual(['d-7']);
    // The list answers only the fields of the list view, never the parts of the detail read for the policy.
    expect(Object.keys(on.entries[0])).not.toContain('rates');
  });
});
