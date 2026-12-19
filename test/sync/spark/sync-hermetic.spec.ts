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
import { decodeSparkValue, encodeSparkValue } from '../../../src/sync/spark/spark-codec';
import { buildSparkSdk } from '../../../src/sync/spark/spark-sdk-build';
import { SPARK_JOBS } from '../../../src/sync/spark/spark-module';
import type { RunningSync, SyncContext } from '../../../src/sync/sync-app';
import { SyncDatabase } from '../../../src/sync/database';
import { JsonLogger } from '../../../src/sync/logger';
import { SyncMetrics } from '../../../src/sync/metrics';
import { NetworkGuard } from '../../architecture/network-guard';
import type { SimulatedWallet } from '../../support/spark-simulator/spark-simulator';
import {
  HERMETIC_BREEZ_KEY_PLACEHOLDER,
  defaultHermeticBase,
  hermeticDependencies,
  hermeticEnv,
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

/** A database that answers every statement with no rows and records them. */
function fakeDb() {
  const db = new RecordingDb(() => []);
  const close = jest.fn(async () => undefined);
  return { db, close, connect: jest.fn(() => Object.assign(db, { close }) as unknown as SyncContext['db']) };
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

    it('builds only the core module and its Spark module', () => {
      const { connect } = fakeDb();
      const spark = hermeticSpark();
      const deps = hermeticDependencies({ connect, log: new MemoryLogger() }, spark);
      expect(deps.modules).toHaveLength(2);
      expect(deps.modules[1]).toBe(spark.factory);
      expect(hermeticDependencies({ connect, log: new MemoryLogger() }).modules).toHaveLength(2);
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
      guard.uninstall();
      await rm(dir, { recursive: true, force: true });
    });

    /** The device behind wallet-api: every argument and answer goes through the wire format of the tables. */
    const wire = <T>(value: T): T => decodeSparkValue(JSON.parse(JSON.stringify(encodeSparkValue(value)))) as T;

    it('starts the sync service on the simulator and moves play money without any connection', async () => {
      const { db, close, connect } = fakeDb();
      const log = new MemoryLogger();
      const listen = new FakeListenClient();
      const spark = hermeticSpark({ lightningAddressEnabled: () => true, listenClient: () => listen });
      const proc = processOf({
        ...BASE_ENV,
        SPARK_STORAGE: dir,
        SPARK_LIGHTNING_ADDRESS_DOMAIN: 'dfx.example',
        SPARK_LNURL_SERVER_ADDRESS: '10.0.3.7',
      });
      const running = await runHermetic(proc, { connect, log }, spark);
      // Stopped in afterAll as well, should an expectation fail (stop is idempotent).
      started.push(running);
      expect(log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
      expect(proc.exitCode).toBeUndefined();
      expect(running?.runner.health().map((job) => job.job)).toEqual([
        'database',
        SPARK_JOBS.sessions,
        SPARK_JOBS.sync,
        SPARK_JOBS.requests,
        SPARK_JOBS.purge,
        SPARK_JOBS.address,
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
      const bridge = {
        call: async (account: string, _job: SignJob, _signer: 'spark' | 'breez', method: string, args: unknown[]) => {
          const device = devices.get(account) as FakeDevice;
          return wire(await (device.signer()[method] as (...rest: unknown[]) => Promise<unknown>)(...wire(args)));
        },
      } as unknown as SignBridge;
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

      job = { job: 'send', jobRef: 's1' };
      const prepareResponse = await a.prepareSendPayment({
        paymentRequest: { type: 'input', input: address },
        amount: 5_000n,
      });
      const unsigned = wire(await a.buildUnsignedTransferPackage({ prepareResponse }));
      const signature = wire(devices.get('account-a')?.signTransfer(unsigned as SdkUnsignedPackage));
      await a.publishSignedTransferPackage({ signedPackage: { unsigned, signature } });
      job = { job: 'claim', jobRef: null };
      await b.syncWallet({});
      expect((await b.getInfo({})).balanceSats).toBe(5_000);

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
      expect(db.calls.length).toBeGreaterThan(0);
      expect(guard.take()).toEqual([]);
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
    });
  });
});
