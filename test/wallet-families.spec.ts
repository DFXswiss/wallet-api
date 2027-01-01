import { HttpException, INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AddressesService } from '../src/addresses/addresses.service';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { WalletConfigModule, createWalletFamilies } from '../src/config/config.module';
import { WALLET_ENVIRONMENTS, readWalletRuntimeConfig, validateEnvironment } from '../src/config/environment';
import { ENVIRONMENT_CONFIGS } from '../src/config/environments';
import { PrdEnvironment } from '../src/config/environments/prd';
import {
  WALLET_FAMILIES,
  WalletFamilies,
  chainFamily,
  parseWalletFamilySwitches,
  readWalletFamilies,
} from '../src/config/wallet-families';
import { WALLET_FEATURES, WALLET_FEATURE_SIGNALS, effectiveWalletFeatures } from '../src/config/wallet-features';
import { WalletLookups } from '../src/config/wallet-lookups';
import { EnsService } from '../src/ens/ens.service';
import { LnurlService } from '../src/lnurl/lnurl.service';
import { HTTP_TRANSPORT } from '../src/outbound/http-transport';
import { ProxyModule } from '../src/proxy/proxy.module';
import { ChainBalanceHistoryService } from '../src/bitcoin/chain/chain-balance-history.service';
import { ChainStore } from '../src/bitcoin/chain/chain.store';
import { WalletDataService } from '../src/wallet/wallet-data.service';
import { emptyChainService } from './bitcoin-fixtures';
import { VALID_SPARK_ADDRESS } from './spark-address.fixtures';
import { acceptingSparkProofs } from './spark-identity-proof.fixtures';
import { withSwitches } from './environment-switches.fixtures';
import { allFamiliesOff, allFamiliesOn, launchFamilies } from './wallet-families.fixtures';
import { allNetworksOn } from './wallet-networks.fixtures';
import { WALLET_NETWORKS, effectiveWalletNetworks } from '../src/config/wallet-networks';

const BASE_ENV = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:5432/wallet',
  WALLET_SESSION_SECRET: 'a-session-secret-with-at-least-32-characters',
};

const LAUNCH = { bitcoin: true, spark: false, evm: false };
const LOOKUPS_OFF = { lnurl: false, ens: false } as const;

async function refusal(operation: Promise<unknown> | (() => unknown)): Promise<HttpException> {
  try {
    await (typeof operation === 'function' ? operation() : operation);
  } catch (error) {
    if (error instanceof HttpException) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the operation to be refused');
}

async function expectFamilyDisabled(operation: Promise<unknown> | (() => unknown)): Promise<void> {
  const error = await refusal(operation);
  expect(error.getStatus()).toBe(403);
  expect(error.getResponse()).toEqual({
    statusCode: 403,
    code: 'WalletFamilyDisabled',
    message: 'WalletFamilyDisabled',
  });
}

function addressesWith(families: WalletFamilies) {
  const rows = [
    { chain: 'bitcoin', address: 'bc1qexample' },
    { chain: 'ethereum', address: '0x1111111111111111111111111111111111111111' },
    { chain: 'spark', address: VALID_SPARK_ADDRESS },
  ];
  const repository = {
    findOneBy: jest.fn(async () => null),
    find: jest.fn(async () => rows),
  };
  const dataSource = {
    transaction: jest.fn(async (work: (manager: unknown) => Promise<unknown>) =>
      work({
        create: (_entity: unknown, value: unknown) => value,
        save: async (value: unknown) => value,
        query: async () => [],
      }),
    ),
  };
  return {
    service: new AddressesService(
      repository as any,
      dataSource as any,
      families,
      acceptingSparkProofs(),
      allNetworksOn(families),
    ),
    repository,
    dataSource,
  };
}

// No test here pins the shipped value of a family switch (CONTRIBUTING.md, "Switch changes"): the tests compare with
// the value the file has, or set a switch themselves (test/environment-switches.fixtures.ts).
describe('wallet family configuration', () => {
  it.each(WALLET_ENVIRONMENTS)('reads the families of %s from its file, each true or false', (environment) => {
    const file = ENVIRONMENT_CONFIGS[environment].walletFamilies as Record<string, unknown>;
    for (const family of WALLET_FAMILIES) {
      expect(typeof file[family]).toBe('boolean');
    }
    expect(readWalletFamilies(environment)).toEqual(file);
  });

  it.each(WALLET_ENVIRONMENTS)('follows each family switch of %s in both positions', (environment) => {
    for (const family of WALLET_FAMILIES) {
      for (const flag of [true, false]) {
        withSwitches(environment, { walletFamilies: { [family]: flag } }, () => {
          expect(readWalletFamilies(environment)[family]).toBe(flag);
          expect(readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: environment }).walletFamilies[family]).toBe(flag);
        });
      }
    }
  });

  it.each(WALLET_ENVIRONMENTS)('lists exactly the known families in %s', (environment) => {
    expect(Object.keys(ENVIRONMENT_CONFIGS[environment].walletFamilies).sort()).toEqual([...WALLET_FAMILIES].sort());
  });

  it.each(WALLET_ENVIRONMENTS)('reads the switches of %s at boot', (environment) => {
    expect(readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: environment }).walletFamilies).toEqual(
      ENVIRONMENT_CONFIGS[environment].walletFamilies,
    );
  });

  it('maps every address chain to its family', () => {
    expect(chainFamily('bitcoin')).toBe('bitcoin');
    expect(chainFamily('spark')).toBe('spark');
    expect(chainFamily('ethereum')).toBe('evm');
  });

  it.each([
    ['a missing family', { bitcoin: true, spark: false }],
    ['a string instead of a boolean', { bitcoin: 'true', spark: false, evm: false }],
    ['a number instead of a boolean', { bitcoin: 1, spark: false, evm: false }],
    ['an undefined value', { bitcoin: true, spark: undefined, evm: false }],
    ['an unknown family', { bitcoin: true, spark: false, evm: false, lightning: true }],
    ['an inherited key only', Object.create({ bitcoin: true, spark: false, evm: false })],
    ['an array', [true, false, false]],
    ['null', null],
  ])('refuses %s', (_case, value) => {
    expect(() => parseWalletFamilySwitches(value, 'test')).toThrow();
  });

  it('stops boot when an environment file misses a switch', () => {
    const switches = PrdEnvironment.walletFamilies as Record<string, boolean>;
    const before = readWalletFamilies('prd');
    const spark = switches.spark;
    delete switches.spark;
    try {
      expect(() => readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'src/config/environments/prd.ts: walletFamilies.spark must be true or false',
      );
      expect(() => validateEnvironment({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'walletFamilies.spark must be true or false',
      );
    } finally {
      switches.spark = spark;
    }
    expect(readWalletFamilies('prd')).toEqual(before);
  });

  it.each([undefined, '', 'staging', 'PRD', '__proto__'])('refuses ENVIRONMENT %p instead of a default', (value) => {
    expect(() => createWalletFamilies({ get: () => value } as unknown as ConfigService)).toThrow(
      'ENVIRONMENT must be one of prd, stg, dev, or loc',
    );
    expect(() => validateEnvironment({ ...BASE_ENV, ENVIRONMENT: value })).toThrow();
  });

  it('keeps the switches of the running process unchanged', () => {
    const families = launchFamilies();
    const response = families.toResponse();
    response.families.evm = true;
    expect(families.isEnabled('evm')).toBe(false);
    expect(families.toResponse()).toEqual({ families: LAUNCH });
  });
});

describe('wallet families in the launch configuration', () => {
  const families = launchFamilies();

  it('returns every family with its switch', () => {
    expect(families.toResponse()).toEqual({ families: { bitcoin: true, spark: false, evm: false } });
  });

  it('serves the public Esplora paths from the database', async () => {
    const error = await refusal(emptyChainService('loc', families).esplora('Bitcoin', 'blocks/tip/height'));
    // Past the family switch: the empty test database has no tip row yet.
    expect(error.getResponse()).toMatchObject({ statusCode: 503, code: 'ChainNotSynced' });
  });

  it('refuses ENS lookups with the family switch', async () => {
    await expectFamilyDisabled(new EnsService(families, new WalletLookups(LOOKUPS_OFF)).lookup());
  });

  it('refuses LNURL and Lightning-address lookups with the family switch', async () => {
    await expectFamilyDisabled(new LnurlService(families, new WalletLookups(LOOKUPS_OFF)).lookup());
  });

  it.each(['spark', 'ethereum'] as const)('refuses storing a %s address before any database access', async (chain) => {
    const { service, repository, dataSource } = addressesWith(families);
    await expectFamilyDisabled(service.upsert('account', { chain, address: 'x' }));
    expect(repository.findOneBy).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('stores a Bitcoin address', async () => {
    const { service } = addressesWith(families);
    await expect(service.upsert('account', { chain: 'bitcoin', address: 'bc1qexample' })).resolves.toEqual({
      chain: 'bitcoin',
      address: 'bc1qexample',
    });
  });

  it('lists only the addresses of families that are on', async () => {
    const { service } = addressesWith(families);
    await expect(service.list('account')).resolves.toEqual([{ chain: 'bitcoin', address: 'bc1qexample' }]);
  });

  it('lists only the chains of families that are on', async () => {
    await expect(new WalletDataService(families, allNetworksOn(families)).chains()).resolves.toEqual([
      { id: 'bitcoin', name: 'Bitcoin', family: 'bitcoin' },
    ]);
  });
});

describe('wallet families with every family on', () => {
  const families = allFamiliesOn();

  it('returns every family as on', () => {
    expect(families.toResponse()).toEqual({ families: { bitcoin: true, spark: true, evm: true } });
  });

  it('still refuses ENS and LNURL lookups, which have no sync yet', async () => {
    for (const operation of [
      new EnsService(families, new WalletLookups(LOOKUPS_OFF)).lookup(),
      new LnurlService(families, new WalletLookups(LOOKUPS_OFF)).lookup(),
    ]) {
      const error = await refusal(operation);
      expect(error.getResponse()).toEqual({ statusCode: 403, code: 'LookupDisabled', message: 'LookupDisabled' });
    }
  });

  it.each([
    ['spark', VALID_SPARK_ADDRESS],
    ['ethereum', '0x1111111111111111111111111111111111111111'],
  ] as const)('stores a %s address', async (chain, address) => {
    const { service } = addressesWith(families);
    await expect(service.upsert('account', { chain, address })).resolves.toEqual({ chain, address });
  });

  it('lists every stored address', async () => {
    const { service } = addressesWith(families);
    await expect(service.list('account')).resolves.toHaveLength(3);
  });

  it('lists every chain', async () => {
    const chains = await new WalletDataService(families, allNetworksOn(families)).chains();
    expect(chains.map((chain) => (chain as { id: string }).id)).toEqual(['bitcoin', 'ethereum', 'spark']);
  });
});

describe('wallet families with Bitcoin off', () => {
  const families = allFamiliesOff();

  it('refuses the public Esplora paths with the family switch', async () => {
    await expectFamilyDisabled(emptyChainService('loc', families).esplora('Bitcoin', 'blocks/tip/height'));
  });

  it('refuses storing a Bitcoin address', async () => {
    const { service, repository } = addressesWith(families);
    await expectFamilyDisabled(service.upsert('account', { chain: 'bitcoin', address: 'bc1qexample' }));
    expect(repository.findOneBy).not.toHaveBeenCalled();
  });

  it('lists no address and no chain', async () => {
    const { service } = addressesWith(families);
    await expect(service.list('account')).resolves.toEqual([]);
    await expect(new WalletDataService(families, allNetworksOn(families)).chains()).resolves.toEqual([]);
  });
});

describe('GET /v1/wallet/config', () => {
  let app: INestApplication;
  let baseUrl: string;
  const transport = { request: jest.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ ENVIRONMENT: 'loc' })] }),
        WalletConfigModule,
        ProxyModule,
      ],
    })
      .overrideProvider(HTTP_TRANSPORT)
      .useValue(transport)
      // The Esplora paths and balance-history read the database (steps 3 and 5); this test has none.
      .overrideProvider(ChainStore)
      .useValue({})
      .overrideProvider(ChainBalanceHistoryService)
      .useValue({})
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  it('returns the families and every feature of the environment file without a session', async () => {
    const response = await fetch(`${baseUrl}/v1/wallet/config`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const body = await response.json();
    expect(body).toEqual({
      families: { ...ENVIRONMENT_CONFIGS.loc.walletFamilies },
      // The effective state of each feature; this module has no secrets of the e-mail login.
      features: effectiveWalletFeatures(
        { ...ENVIRONMENT_CONFIGS.loc.walletFeatures },
        false,
        ENVIRONMENT_CONFIGS.loc.walletFamilies,
      ),
      // The effective state of each network, from the switches of the file and the constraints of loc.
      networks: effectiveWalletNetworks({
        switches: ENVIRONMENT_CONFIGS.loc.walletNetworks,
        families: ENVIRONMENT_CONFIGS.loc.walletFamilies,
        features: { waystoneRegtest: ENVIRONMENT_CONFIGS.loc.walletFeatures.waystoneRegtest },
        environment: 'loc',
      }),
    });
    expect(Object.keys(body.families).sort()).toEqual([...WALLET_FAMILIES].sort());
    expect(Object.keys(body.features).sort()).toEqual(
      [...WALLET_FEATURES, ...Object.keys(WALLET_FEATURE_SIGNALS)].sort(),
    );
    expect(Object.keys(body.networks).sort()).toEqual([...WALLET_NETWORKS].sort());
  });

  it('has no EVM JSON-RPC route any more', async () => {
    const response = await fetch(`${baseUrl}/v1/wallet/evm/1/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId' }),
    });
    expect(response.status).toBe(404);
    expect(transport.request).not.toHaveBeenCalled();
  });
});
