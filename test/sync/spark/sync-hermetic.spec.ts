// The module objects themselves, so the stubs reach every caller.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import dns = require('node:dns');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import http = require('node:http');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import https = require('node:https');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import net = require('node:net');
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lightningAddressDescription } from '../../../src/sync/spark/lightning-address-name';
import { SPARK_NETWORK, SdkInstance, SdkUnsignedPackage } from '../../../src/sync/spark/sdk-port';
import { SignBridge, SignJob, proxySigners } from '../../../src/sync/spark/sign-bridge';
import { claimContext, claimLeafIds, leafContext, transferLeafIds } from '../../../src/sync/spark/sign-context';
import { decodeSparkValue, encodeSparkValue } from '../../../src/sync/spark/spark-codec';
import { buildSparkSdk } from '../../../src/sync/spark/spark-sdk-build';
import { SPARK_JOBS, sparkModule } from '../../../src/sync/spark/spark-module';
import { bitcoinModule } from '../../../src/sync/bitcoin/bitcoin-module';
import { dfxFiatModule } from '../../../src/sync/dfx/dfx-fiat.module';
import { dfxSwapModule } from '../../../src/sync/dfx/dfx-swap.module';
import { dfxModule } from '../../../src/sync/dfx/dfx-module';
import { evmModule } from '../../../src/sync/evm/evm-module';
import { portfolioModule } from '../../../src/sync/portfolio/portfolio.module';
import { pricesModule } from '../../../src/sync/prices/prices.module';
import {
  type RunningSync,
  type SyncContext,
  type SyncModuleFactory,
  coreModule,
  defaultDependencies,
  independentModule,
} from '../../../src/sync/sync-app';
import { waystoneModule } from '../../../src/sync/waystone/waystone.module';
import { SyncDatabase } from '../../../src/sync/database';
// The module object itself, so the stub reaches the default listen client of the deployed LNURL module.
import * as databaseListener from '../../../src/sync/database-listener';
import { LNURL_JOBS } from '../../../src/sync/lnurl/lnurl-module';
import { JsonLogger } from '../../../src/sync/logger';
import { OPEN_CRYPTO_PAY_JOBS } from '../../../src/sync/open-crypto-pay/open-crypto-pay-module';
import { SyncMetrics } from '../../../src/sync/metrics';
import { NetworkGuard } from '../../architecture/network-guard';
import { withSwitchesAsync } from '../../environment-switches.fixtures';
import { sparkErrorCode } from '../../../src/sync/spark/spark-wallets';
import type { SparkSimulatorError } from '../../support/spark-simulator/simulator-error';
import type { SimulatedWallet } from '../../support/spark-simulator/spark-simulator';
import {
  HERMETIC_BREEZ_KEY_PLACEHOLDER,
  defaultHermeticBase,
  hermeticDependencies,
  hermeticEnv,
  hermeticModules,
  hermeticSpark,
  readHermeticFaucet,
  runHermetic,
} from '../../support/sync-hermetic';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../support/fakes';
import { FakeDevice } from './simulator/fake-device';

// The Breez SDK must never load in the hermetic sync service: any import of it records the call and fails.
const mockSdkImported = jest.fn();
jest.mock('@breeztech/breez-sdk-spark/nodejs', () => {
  mockSdkImported();
  throw new Error('the Breez SDK must not load in sync-hermetic');
});

const BASE_ENV = {
  ENVIRONMENT: 'dev',
  SYNC_DATABASE_URL: 'postgres://hermetic@db/sync',
  SYNC_HEALTH_HOST: '127.0.0.1',
  SYNC_HEALTH_PORT: '0',
  SPARK_STORAGE: '/var/lib/spark',
};

/** A database that answers every statement but its clock with no rows, and records them. */
function fakeDb() {
  const db = new RecordingDb((sql) => (sql.startsWith('SELECT now() AS "now"') ? [{ now: new Date() }] : []));
  const close = jest.fn(async () => undefined);
  const transaction = <T>(work: (tx: RecordingDb) => Promise<T>) => work(db);
  return {
    db,
    close,
    connect: jest.fn(() => Object.assign(db, { close, transaction }) as unknown as SyncContext['db']),
  };
}

function processOf(env: Record<string, string>) {
  return { env, exitCode: undefined as number | string | undefined, once: jest.fn() };
}

describe('the hermetic sync service (test/support/sync-hermetic.ts)', () => {
  afterEach(() => {
    expect(mockSdkImported).not.toHaveBeenCalled();
  });

  describe('hermeticEnv', () => {
    it('refuses prd and a Breez key, and supplies the placeholder key otherwise', () => {
      expect(() => hermeticEnv({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow('sync-hermetic is refused in prd');
      expect(() => hermeticEnv({ ...BASE_ENV, ENVIRONMENT: 'prd', SPARK_BREEZ_API_KEY: 'k' })).toThrow(
        'sync-hermetic is refused in prd',
      );
      expect(() => hermeticEnv({ ...BASE_ENV, ENVIRONMENT: 'production' })).toThrow('ENVIRONMENT must be one of');
      for (const environment of ['loc', 'dev', 'stg']) {
        expect(() => hermeticEnv({ ...BASE_ENV, ENVIRONMENT: environment, SPARK_BREEZ_API_KEY: 'real-key' })).toThrow(
          'SPARK_BREEZ_API_KEY must not be set for sync-hermetic',
        );
        expect(hermeticEnv({ ...BASE_ENV, ENVIRONMENT: environment, SPARK_BREEZ_API_KEY: ' ' })).toEqual({
          ...BASE_ENV,
          ENVIRONMENT: environment,
          SPARK_BREEZ_API_KEY: HERMETIC_BREEZ_KEY_PLACEHOLDER,
        });
      }
    });

    it('reads the faucet of the simulator with its defaults and bounds', () => {
      expect(readHermeticFaucet({})).toEqual({ maxSats: 100_000, dailySats: 1_000_000 });
      expect(
        readHermeticFaucet({ SPARK_SIMULATOR_FAUCET_MAX_SATS: '0', SPARK_SIMULATOR_FAUCET_DAILY_SATS: '5' }),
      ).toEqual({ maxSats: 0, dailySats: 5 });
      expect(() => readHermeticFaucet({ SPARK_SIMULATOR_FAUCET_MAX_SATS: '1000001' })).toThrow(
        'SPARK_SIMULATOR_FAUCET_MAX_SATS must be an integer between 0 and 1000000',
      );
    });
  });

  describe('runHermetic fails closed', () => {
    it.each([
      ['prd', { ...BASE_ENV, ENVIRONMENT: 'prd' }, 'sync-hermetic is refused in prd'],
      ['a Breez key', { ...BASE_ENV, SPARK_BREEZ_API_KEY: 'real-key' }, 'SPARK_BREEZ_API_KEY must not be set'],
    ])('refuses %s before any connection', async (_name, env, message) => {
      const { connect } = fakeDb();
      const log = new MemoryLogger();
      const proc = processOf(env);
      expect(await runHermetic(proc, { connect, log })).toBeUndefined();
      expect(proc.exitCode).toBe(1);
      expect(connect).not.toHaveBeenCalled();
      expect(log.entries).toEqual([
        { level: 'error', message: 'sync-hermetic did not start', fields: { error: expect.any(Error) } },
      ]);
      expect((log.entries[0].fields.error as Error).message).toContain(message);
    });

    it('refuses a start of its Spark module without hermeticEnv or in prd', async () => {
      const spark = hermeticSpark({ lightningAddressEnabled: () => false });
      const context = (environment: 'prd' | 'dev', env: Record<string, string>): SyncContext => ({
        env,
        config: {
          environment,
          databaseUrl: 'postgres://x',
          health: { host: '127.0.0.1', port: 0 },
          staleAfterMs: 120000,
        },
        db: new RecordingDb() as unknown as SyncContext['db'],
        metrics: new SyncMetrics(),
        log: new MemoryLogger(),
        trigger: () => undefined,
      });
      await expect(spark.factory(context('dev', { ...BASE_ENV, SPARK_BREEZ_API_KEY: 'real-key' }))).rejects.toThrow(
        'the hermetic Spark module runs only behind hermeticEnv, never in prd',
      );
      await expect(
        spark.factory(context('prd', { ...BASE_ENV, SPARK_BREEZ_API_KEY: HERMETIC_BREEZ_KEY_PLACEHOLDER })),
      ).rejects.toThrow('never in prd');
      // The storage rule of the deployed config still holds: never the database of the sync service.
      await expect(
        spark.factory(
          context('dev', {
            ...hermeticEnv(BASE_ENV),
            SYNC_DATABASE_URL: 'postgres://hermetic@db/sync',
            SPARK_STORAGE: 'postgres://hermetic@db/sync',
          }),
        ),
      ).rejects.toThrow('SPARK_STORAGE must be a database of its own');
      expect(spark.simulator()).toBeUndefined();
      await expect(spark.loader.load()).rejects.toThrow('the Spark simulator is not built yet');
      // The leaves the wallets read come from the simulator alone: none before it is built.
      for (const read of [
        spark.leafStore.nodes('02', ['leaf']),
        spark.leafStore.held('02', ['leaf']),
        spark.leafStore.parents('02', [{ leafId: 'leaf', parentId: 'parent' }]),
        spark.claimLeaves('02', { transferId: 'transfer' }),
      ]) {
        await expect(read).rejects.toThrow('the Spark simulator is not built yet');
      }
    });

    it('connects with the sync service database and logs as JSON by default', () => {
      const connected = { close: jest.fn() } as unknown as SyncDatabase;
      const connectSpy = jest.spyOn(SyncDatabase, 'connect').mockReturnValue(connected);
      const base = defaultHermeticBase();
      const log = new MemoryLogger();
      expect(base.connect('postgres://hermetic@db/sync', log)).toBe(connected);
      expect(connectSpy).toHaveBeenCalledWith('postgres://hermetic@db/sync', log);
      expect(base.log).toBeInstanceOf(JsonLogger);
      connectSpy.mockRestore();
    });

    // Parity: the hermetic sync service runs the deployed module list of src/sync/sync-app.ts, in its order, with only
    // the Spark module replaced. A module added to the deployed list without reaching the hermetic one fails here.
    it('runs exactly the deployed module list, only its Spark module replaced', () => {
      const { connect } = fakeDb();
      const spark = hermeticSpark();
      const deployed = defaultDependencies().modules;
      const hermetic = hermeticDependencies({ connect, log: new MemoryLogger() }, spark).modules;
      const sparkSource = String(sparkModule());
      expect(deployed.filter((factory) => String(factory) === sparkSource)).toHaveLength(1);
      expect(hermetic).toHaveLength(deployed.length);
      expect(hermetic.filter((factory) => factory === spark.factory)).toHaveLength(1);
      hermetic.forEach((factory, index) => {
        if (String(deployed[index]) === sparkSource) {
          expect(factory).toBe(spark.factory);
        } else {
          expect(String(factory)).toBe(String(deployed[index]));
        }
      });
      // The module constants of the deployed list are the same objects; the module functions build the same factories.
      for (const constant of [coreModule, pricesModule, portfolioModule]) {
        expect(hermetic).toContain(constant);
      }
      const waystone = independentModule(waystoneModule());
      for (const built of [bitcoinModule(), dfxModule(), dfxFiatModule(), dfxSwapModule(), waystone, evmModule()]) {
        expect(hermetic.map(String)).toContain(String(built));
      }
      expect(hermeticDependencies({ connect, log: new MemoryLogger() }).modules).toHaveLength(deployed.length);
    });

    it('takes every module of the deployed list, also one added later, and needs exactly one Spark module', () => {
      const spark = hermeticSpark();
      const added: SyncModuleFactory = () => ({ jobs: [] });
      const modules = hermeticModules(spark, [...defaultDependencies().modules, added]);
      expect(modules[modules.length - 1]).toBe(added);
      expect(modules).toContain(spark.factory);
      expect(() => hermeticModules(spark, [coreModule, pricesModule])).toThrow(
        'the deployed module list must hold exactly one Spark module, found 0',
      );
      expect(() => hermeticModules(spark, [coreModule, sparkModule(), sparkModule()])).toThrow('found 2');
    });
  });

  describe('a receive, send and Lightning address register with net, http, https and dns stubbed to throw', () => {
    const guard = new NetworkGuard();
    const blocked = () => {
      throw new Error('network blocked by the hermetic test');
    };
    let dir: string;
    const spies: jest.SpyInstance[] = [];
    const started: (RunningSync | undefined)[] = [];
    let listenClientSpy: jest.SpyInstance | undefined;

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'sync-hermetic-'));
      // The guard records every outbound connection, lookup, datagram and child process from here on.
      guard.install();
    });

    /** Stubs net, http, https and dns to throw (after the start: the health listener binds loopback by `listen`). */
    const stubNetwork = () => {
      spies.push(
        jest.spyOn(net, 'connect').mockImplementation(blocked),
        jest.spyOn(net, 'createConnection').mockImplementation(blocked),
        jest.spyOn(http, 'request').mockImplementation(blocked),
        jest.spyOn(http, 'get').mockImplementation(blocked),
        jest.spyOn(https, 'request').mockImplementation(blocked),
        jest.spyOn(https, 'get').mockImplementation(blocked),
        jest.spyOn(dns, 'lookup').mockImplementation(blocked),
        jest.spyOn(dns.promises, 'lookup').mockImplementation(blocked),
      );
    };

    afterAll(async () => {
      await Promise.all(started.map((running) => running?.stop()));
      spies.forEach((spy) => spy.mockRestore());
      listenClientSpy?.mockRestore();
      guard.uninstall();
      await rm(dir, { recursive: true, force: true });
    });

    /** The device behind wallet-api: every argument and answer goes through the wire format of the tables. */
    const wire = <T>(value: T): T => decodeSparkValue(JSON.parse(JSON.stringify(encodeSparkValue(value)))) as T;

    // The switches the expected jobs depend on, set by the test itself (CONTRIBUTING.md, "Switch changes").
    const DEV_SWITCHES = {
      walletFeatures: {
        portfolioHistory: true,
        dfxHistory: true,
        fiatBalances: false,
        dfxSwap: false,
        waystoneRegtest: true,
        waystoneWelcomeGrant: false,
        openCryptoPay: true,
      },
      // The LNURL and the OpenCryptoPay module of the deployed list run as well (spark, lnurl and openCryptoPay on):
      // their jobs below, their listeners on fake clients.
      walletFamilies: { spark: true },
      walletNetworks: { Waystone: true },
      walletLookups: { lnurl: true },
    };

    it('starts the sync service on the simulator and moves play money without any connection', () =>
      withSwitchesAsync('dev', DEV_SWITCHES, async () => {
        const { db, close, connect } = fakeDb();
        const log = new MemoryLogger();
        const listen = new FakeListenClient();
        const spark = hermeticSpark({ lightningAddressEnabled: () => true, listenClient: () => listen });
        // The deployed LNURL, portfolio, OpenCryptoPay and balance reload modules take the default listen client; here each gets a fake one instead
        // of a connection.
        const defaultListens: FakeListenClient[] = [];
        const listenClient = jest.spyOn(databaseListener, 'pgListenClient').mockImplementation(() => {
          const client = new FakeListenClient();
          defaultListens.push(client);
          return client;
        });
        listenClientSpy = listenClient;
        const proc = processOf({
          ...BASE_ENV,
          SPARK_STORAGE: dir,
          SPARK_LIGHTNING_ADDRESS_DOMAIN: 'dfx.example',
          SPARK_LNURL_SERVER_ADDRESS: '10.0.3.7',
        });
        const running = await runHermetic(proc, { connect, log }, spark);
        // Stopped in afterAll as well, should an expectation fail (stop is idempotent).
        started.push(running);
        expect(log.entries.filter((entry) => entry.level === 'error')).toEqual([]);
        expect(proc.exitCode).toBeUndefined();
        // Every deployed module is built, in the deployed order, with the switches of the dev environment file. Without
        // their variables, prices run on the price simulator and the DFX link and Waystone stay off, exactly as on a
        // deployed server, with their warnings; no module opens a connection (the guard is installed and records none
        // below).
        expect(running?.runner.health().map((job) => job.job)).toEqual([
          'database',
          'price-quotes',
          'price-history-1d',
          'price-history-1w',
          'price-history-1m',
          'price-history-1y',
          'price-history-all',
          SPARK_JOBS.sessions,
          SPARK_JOBS.sync,
          SPARK_JOBS.requests,
          SPARK_JOBS.purge,
          SPARK_JOBS.address,
          LNURL_JOBS.lookups,
          LNURL_JOBS.purge,
          'portfolio',
          'history.match',
          OPEN_CRYPTO_PAY_JOBS.payments,
          OPEN_CRYPTO_PAY_JOBS.handovers,
          OPEN_CRYPTO_PAY_JOBS.purge,
          'balance-reloads',
        ]);
        expect(log.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.message)).toEqual([
          'prices are simulated: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset',
          'DFX link sync not configured: SYNC_DFX_API_URL and SYNC_DFX_CREDENTIAL_KEY are unset',
          'waystone regtest node not synced: WAYSTONE_REGTEST_MODE is not set (outside loc it must be isolated or shared)',
        ]);
        expect(proc.once.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGINT']);
        expect(spark.simulator()).toBeDefined();
        expect(guard.take()).toEqual([]);
        stubNetwork();

        // The wallets of the module load exactly this loader; the flow runs through it as the sync service's would.
        const devices = new Map([
          ['account-a', new FakeDevice(1)],
          ['account-b', new FakeDevice(2)],
        ]);
        // The leaves of each claim, with the sign context the sync service hands the device for it from the source
        // the module's wallets read (`claimLeaves`); undefined would end the claim with `sign-context`.
        const claims: { identity: string; leafIds: string[]; context: unknown }[] = [];
        const bridge = {
          call: async (account: string, _job: SignJob, _signer: 'spark' | 'breez', method: string, args: unknown[]) => {
            const device = devices.get(account) as FakeDevice;
            if (method === 'prepareClaim') {
              const leafIds = claimLeafIds(args[0]) as string[];
              const context = claimContext(leafIds, await spark.claimLeaves(device.identity, args[0]));
              claims.push({ identity: device.identity, leafIds, context });
            }
            return wire(await (device.signer()[method] as (...rest: unknown[]) => Promise<unknown>)(...wire(args)));
          },
        } as unknown as SignBridge;
        /** The values of the leaves the wallet now holds of each of its claims, by the module's leaf store. */
        const claimed = async (identity: string) => {
          const mine = claims.filter((claim) => claim.identity === identity);
          expect(mine.every((claim) => claim.context !== undefined)).toBe(true);
          const leafIds = mine.flatMap((claim) => claim.leafIds);
          return leafContext('claim', leafIds, await spark.leafStore.held(identity, leafIds))?.values;
        };
        let job: SignJob = { job: 'session', jobRef: null };
        const open = async (account: string): Promise<SdkInstance> => {
          const device = devices.get(account) as FakeDevice;
          return buildSparkSdk(await spark.loader.load(), {
            network: SPARK_NETWORK,
            apiKey: HERMETIC_BREEZ_KEY_PLACEHOLDER,
            storage: { kind: 'directory', path: dir },
            chain: {} as never,
            identityPublicKey: device.identity,
            signers: proxySigners(bridge, account, device.identity, () => job),
            lnurlDomain: 'http://dfx.example',
          });
        };
        const a = await open('account-a');
        const b = await open('account-b');

        job = { job: 'receive', jobRef: 'r1' };
        await a.receivePayment({ paymentMethod: { type: 'bolt11Invoice', description: 'faucet', amountSats: 50_000 } });
        const address = (await b.receivePayment({ paymentMethod: { type: 'sparkAddress' } })).paymentRequest;
        job = { job: 'claim', jobRef: null };
        await a.syncWallet({});
        expect((await a.getInfo({})).balanceSats).toBe(50_000);
        const identityA = devices.get('account-a')?.identity as string;
        expect(await claimed(identityA)).toEqual([50_000]);

        job = { job: 'send', jobRef: 's1' };
        const prepareResponse = await a.prepareSendPayment({
          paymentRequest: { type: 'input', input: address },
          amount: 5_000n,
        });
        const unsigned = wire(await a.buildUnsignedTransferPackage({ prepareResponse }));
        // The sign context of the package, from the module's leaf store: its leaves are worth amount plus fee, else
        // the send would end with `sign-context` or `package-value`.
        const sendLeaves = transferLeafIds((unsigned as SdkUnsignedPackage).prepareTransfer) as string[];
        expect(leafContext('send', sendLeaves, await spark.leafStore.nodes(identityA, sendLeaves))?.values).toEqual([
          5_000,
        ]);
        expect(await spark.leafStore.parents(identityA, [{ leafId: sendLeaves[0], parentId: 'parent' }])).toEqual(
          new Map(),
        );
        const signature = wire(devices.get('account-a')?.signTransfer(unsigned as SdkUnsignedPackage));
        await a.publishSignedTransferPackage({ signedPackage: { unsigned, signature } });
        // A second publish is a simulator failure (`simulator-package-unknown`); the sync service stores it as unknown.
        const again = await a
          .publishSignedTransferPackage({ signedPackage: { unsigned, signature } })
          .catch((error: SparkSimulatorError) => error);
        expect([(again as SparkSimulatorError).code, sparkErrorCode(again)]).toEqual([
          'simulator-package-unknown',
          'unknown',
        ]);
        job = { job: 'claim', jobRef: null };
        await b.syncWallet({});
        expect((await b.getInfo({})).balanceSats).toBe(5_000);
        expect(await claimed(devices.get('account-b')?.identity as string)).toEqual([5_000]);

        job = { job: 'address', jobRef: 'row-1', register: { domain: 'dfx.example', name: 'alice' } };
        await expect(
          (a as SimulatedWallet).registerLightningAddress({
            username: 'alice',
            // The description the register job sends (spark-addresses.ts); the proxy forwards only this message.
            description: lightningAddressDescription('alice', 'dfx.example'),
          }),
        ).resolves.toMatchObject({
          lightningAddress: 'alice@dfx.example',
        });

        // SIGTERM stops it; stop answers the same shutdown.
        (proc.once.mock.calls[0][1] as () => void)();
        await running?.stop();
        expect(close).toHaveBeenCalled();
        expect(listen.ended).toBe(true);
        // Only the listeners of LNURL, the portfolio, OpenCryptoPay, the prices and the balance reload took the default
        // listen client, on the database of the sync service, and all ended.
        expect(listenClient.mock.calls).toEqual(Array(5).fill([BASE_ENV.SYNC_DATABASE_URL]));
        expect(defaultListens.map((client) => client.ended)).toEqual([true, true, true, true, true]);
        expect(db.calls.length).toBeGreaterThan(0);
        expect(guard.take()).toEqual([]);
        for (const spy of spies) {
          expect(spy).not.toHaveBeenCalled();
        }
      }));
  });
});
