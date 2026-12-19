import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeSparkValue, encodeSparkValue } from '../../../src/sync/spark/spark-codec';
import { SPARK_SESSION_LIVE_SECONDS } from '../../../src/spark/spark-session';
import { lnurlDomainOf, postgresDatabaseKey, readSparkSyncConfig } from '../../../src/sync/spark/spark-config';
import { SparkSdkLoader, importSparkSdk } from '../../../src/sync/spark/sdk-port';
import { withSwitches } from '../../environment-switches.fixtures';

describe('Spark codec (wire format shared with the device)', () => {
  it('encodes bytes and bigints and round-trips nested values', () => {
    const value = {
      challenge: new Uint8Array([0, 1, 254, 255]),
      amount: 2_100_000_000_000_000n,
      list: [new Uint8Array([]), -5n, { bytes: [1, 2, 3] }],
      text: 'x',
      empty: null,
      skipped: undefined,
    };
    const encoded = encodeSparkValue(value);
    expect(encoded).toEqual({
      challenge: { $bytes: '0001feff' },
      amount: { $bigint: '2100000000000000' },
      list: [{ $bytes: '' }, { $bigint: '-5' }, { bytes: [1, 2, 3] }],
      text: 'x',
      empty: null,
    });
    const decoded = decodeSparkValue(JSON.parse(JSON.stringify(encoded))) as typeof value;
    expect(decoded.challenge).toEqual(new Uint8Array([0, 1, 254, 255]));
    expect(decoded.amount).toBe(2_100_000_000_000_000n);
    expect(decoded.list).toEqual([new Uint8Array([]), -5n, { bytes: [1, 2, 3] }]);
    expect(decodeSparkValue(7)).toBe(7);
  });

  it.each([
    ['upper-case hex', { $bytes: 'AB' }],
    ['odd hex', { $bytes: 'abc' }],
    ['a number as bytes', { $bytes: 1 }],
    ['a fraction as bigint', { $bigint: '1.5' }],
    ['a number as bigint', { $bigint: 1 }],
  ])('refuses %s', (_label, value) => {
    expect(() => decodeSparkValue([value])).toThrow(/malformed/);
  });

  it('keeps an object that only looks like a marker among other keys', () => {
    expect(decodeSparkValue({ $bytes: 'zz', other: 1 })).toEqual({ $bytes: 'zz', other: 1 });
  });
});

describe('Spark sync configuration', () => {
  const on = () => true;
  // The Lightning address stays off in these cases whatever the environment files say (REVIEW.md, "Switch changes").
  const off = () => false;
  // Production runs the SDK with its key; every other environment only the simulator, without a key (spark-backend.ts).
  const required = { SPARK_BREEZ_API_KEY: 'key', SPARK_STORAGE: 'postgres://spark@db/spark' };
  const simulated = { SPARK_BACKEND: 'simulator', SPARK_STORAGE: 'postgres://spark@db/spark' };
  const envOf = (environment: string) => (environment === 'prd' ? required : simulated);

  // By default it reads the switch spark of the environment file; the test sets it itself (CONTRIBUTING.md, "Switch
  // changes").
  it('is off while the spark family of the environment is off', () => {
    for (const environment of ['loc', 'dev', 'stg', 'prd'] as const) {
      withSwitches(environment, { walletFamilies: { spark: false } }, () => {
        expect(readSparkSyncConfig(envOf(environment), environment)).toEqual({ enabled: false });
        // Off, nothing of the backend is read: not even a refused one stops the sync service.
        expect(readSparkSyncConfig({ SPARK_BACKEND: 'sdk' }, environment)).toEqual({ enabled: false });
      });
    }
  });

  it('is on while the spark family of the environment is on: the SDK in prd, the simulator everywhere else', () => {
    for (const environment of ['loc', 'dev', 'stg', 'prd'] as const) {
      withSwitches(
        environment,
        { walletFamilies: { spark: true }, walletFeatures: { lightningAddress: false } },
        () => {
          expect(readSparkSyncConfig(envOf(environment), environment)).toMatchObject({
            enabled: true,
            backend: { kind: environment === 'prd' ? 'sdk' : 'simulator' },
          });
        },
      );
    }
  });

  it('reads the defaults once the family is on', () => {
    expect(readSparkSyncConfig(simulated, 'stg', on, off)).toEqual({
      enabled: true,
      backend: { kind: 'simulator', faucet: { maxSats: 100_000, dailySats: 1_000_000 } },
      storage: { kind: 'postgres', url: 'postgres://spark@db/spark' },
      sessionLiveSeconds: 60,
      sessionIntervalMs: 5000,
      syncIntervalMs: 30000,
      requestIntervalMs: 2000,
      signTimeoutMs: 60000,
      loginSignTimeoutMs: 30000,
      packageLifetimeMs: 300000,
      requestTimeoutMs: 600000,
      maxParallelOpens: 4,
      maxOpenWallets: 200,
    });
  });

  it('takes a directory as storage and every limit from the environment; the session liveness is the shared one', () => {
    const config = readSparkSyncConfig(
      {
        ...simulated,
        SPARK_STORAGE: '/var/lib/spark',
        SPARK_LOGIN_SIGN_TIMEOUT_SECONDS: '50',
        SPARK_SIGN_TIMEOUT_SECONDS: '90',
        SPARK_SESSION_LIVE_SECONDS: '30',
        SPARK_MAX_PARALLEL_OPENS: '8',
        SPARK_MAX_OPEN_WALLETS: '500',
      },
      'dev',
      on,
      off,
    );
    expect(config).toMatchObject({
      storage: { kind: 'directory', path: '/var/lib/spark' },
      loginSignTimeoutMs: 50000,
      signTimeoutMs: 90000,
      sessionLiveSeconds: SPARK_SESSION_LIVE_SECONDS,
      maxParallelOpens: 8,
      maxOpenWallets: 500,
    });
  });

  it.each([
    [{ SPARK_STORAGE: 'x' }, 'SPARK_BREEZ_API_KEY is required'],
    [{ SPARK_BREEZ_API_KEY: 'k' }, 'SPARK_STORAGE is required'],
    [{ ...required, SPARK_LOGIN_SIGN_TIMEOUT_SECONDS: '60' }, 'SPARK_LOGIN_SIGN_TIMEOUT_SECONDS must be an integer'],
    [
      { ...required, SYNC_DATABASE_URL: 'postgresql://wallet_sync:pw@DB:5432/spark?sslmode=require' },
      'SPARK_STORAGE must be a database of its own, not the one of SYNC_DATABASE_URL',
    ],
    [
      { ...required, SYNC_DATABASE_URL: 'postgres://other/wallet', DATABASE_URL: 'postgres://api@db/spark' },
      'SPARK_STORAGE must be a database of its own, not the one of DATABASE_URL',
    ],
  ])('refuses an incomplete or shared configuration %#', (env, message) => {
    expect(() => readSparkSyncConfig(env, 'prd', on, off)).toThrow(message);
  });

  it('accepts a storage database of its own next to the other databases', () => {
    expect(
      readSparkSyncConfig(
        { ...required, SYNC_DATABASE_URL: 'postgres://db/wallet', DATABASE_URL: 'postgres://db:5433/spark' },
        'prd',
        on,
        off,
      ),
    ).toMatchObject({ enabled: true });
    expect(
      readSparkSyncConfig(
        { ...required, SYNC_DATABASE_URL: 'not a url', DATABASE_URL: 'mysql://db/spark' },
        'prd',
        on,
        off,
      ),
    ).toMatchObject({ enabled: true });
  });

  it('keeps the key of the SDK in prd, which may name the backend sdk itself', () => {
    expect(readSparkSyncConfig({ ...required, SPARK_BACKEND: ' sdk ' }, 'prd', on, off)).toMatchObject({
      backend: { kind: 'sdk', apiKey: 'key' },
      apiKey: 'key',
    });
  });

  it('refuses a simulator storage in the database of wallet-api or the sync service as well', () => {
    expect(() =>
      readSparkSyncConfig({ ...simulated, DATABASE_URL: 'postgres://api@db/spark' }, 'dev', on, off),
    ).toThrow('SPARK_STORAGE must be a database of its own, not the one of DATABASE_URL');
  });

  describe('the Lightning address (docs/lightning-address.md)', () => {
    const address = { SPARK_LIGHTNING_ADDRESS_DOMAIN: 'dfx.swiss', SPARK_LNURL_SERVER_ADDRESS: '10.0.3.7' };

    // By default it reads the feature lightningAddress of the environment file; the test sets it itself.
    it('reads nothing of the Lightning address while the feature is off', () => {
      for (const environment of ['loc', 'dev', 'stg', 'prd'] as const) {
        withSwitches(
          environment,
          { walletFamilies: { spark: true }, walletFeatures: { lightningAddress: false } },
          () => {
            expect(readSparkSyncConfig(envOf(environment), environment)).not.toHaveProperty('lightningAddress');
          },
        );
      }
    });

    it('reads the address domain and the LNURL server address while the feature is on', () => {
      for (const environment of ['loc', 'dev', 'stg', 'prd'] as const) {
        withSwitches(
          environment,
          { walletFamilies: { spark: true }, walletFeatures: { lightningAddress: true } },
          () => {
            expect(readSparkSyncConfig({ ...envOf(environment), ...address }, environment)).toMatchObject({
              lightningAddress: { domain: 'dfx.swiss', serverAddress: '10.0.3.7' },
            });
          },
        );
      }
    });

    it.each([['172.16.0.1'], ['172.31.255.254'], ['192.168.1.2'], ['127.0.0.1'], ['fd00::5'], ['::1']])(
      'accepts the private or loopback server address %s',
      (serverAddress) => {
        expect(
          readSparkSyncConfig({ ...required, ...address, SPARK_LNURL_SERVER_ADDRESS: serverAddress }, 'prd', on, on),
        ).toMatchObject({ lightningAddress: { serverAddress } });
      },
    );

    it.each([
      [{ SPARK_LNURL_SERVER_ADDRESS: '10.0.0.1' }, 'SPARK_LIGHTNING_ADDRESS_DOMAIN is required'],
      [{ SPARK_LIGHTNING_ADDRESS_DOMAIN: 'dfx.swiss' }, 'SPARK_LNURL_SERVER_ADDRESS is required'],
      [{ ...address, SPARK_LIGHTNING_ADDRESS_DOMAIN: 'DFX.swiss' }, 'must be a lower-case host name'],
      [{ ...address, SPARK_LIGHTNING_ADDRESS_DOMAIN: 'localhost' }, 'must be a lower-case host name'],
      [{ ...address, SPARK_LIGHTNING_ADDRESS_DOMAIN: 'dfx.swiss:443' }, 'must be a lower-case host name'],
      [{ ...address, SPARK_LIGHTNING_ADDRESS_DOMAIN: `${'a.'.repeat(126)}ch` }, 'must be a lower-case host name'],
      [{ ...address, SPARK_LNURL_SERVER_ADDRESS: 'lnurl.internal' }, 'must be a private IP address'],
      [{ ...address, SPARK_LNURL_SERVER_ADDRESS: '8.8.8.8' }, 'must be a private IP address'],
      [{ ...address, SPARK_LNURL_SERVER_ADDRESS: '172.32.0.1' }, 'must be a private IP address'],
      [{ ...address, SPARK_LNURL_SERVER_ADDRESS: '2001:db8::1' }, 'must be a private IP address'],
    ])('refuses an incomplete or public Lightning-address configuration %#', (env, message) => {
      expect(() => readSparkSyncConfig({ ...required, ...env }, 'prd', on, on)).toThrow(message);
    });

    it('gives the SDK the address domain over plain HTTP, and nothing while the feature is off', () => {
      expect(lnurlDomainOf({ domain: 'dfx.swiss', serverAddress: '10.0.3.7' })).toBe('http://dfx.swiss');
      expect(lnurlDomainOf(undefined)).toBeUndefined();
    });
  });

  it('compares Postgres databases by host, port and name', () => {
    expect(postgresDatabaseKey('postgres://u:p@Host/db')).toBe('host:5432/db');
    expect(postgresDatabaseKey('postgresql://h:6543/d%20b')).toBe('h:6543/d b');
    expect(postgresDatabaseKey('http://h/db')).toBeUndefined();
    expect(postgresDatabaseKey('::')).toBeUndefined();
  });
});

describe('Spark SDK loader', () => {
  const module = {
    defaultServerConfig: jest.fn(),
    postgresStorage: jest.fn(),
    SdkBuilder: { newWithSigner: jest.fn() },
  };

  it('loads once and shares the module', async () => {
    const importSdk = jest.fn(async () => module);
    const loader = new SparkSdkLoader(importSdk);
    const [a, b] = await Promise.all([loader.load(), loader.load()]);
    expect(a).toBe(module);
    expect(b).toBe(module);
    expect(importSdk).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no server config', { ...module, defaultServerConfig: undefined }],
    ['no Postgres storage', { ...module, postgresStorage: undefined }],
    ['no builder', { ...module, SdkBuilder: undefined }],
  ])('refuses a module with %s and tries again later', async (_label, bad) => {
    const importSdk = jest.fn().mockResolvedValueOnce(bad).mockResolvedValueOnce(module);
    const loader = new SparkSdkLoader(importSdk);
    await expect(loader.load()).rejects.toThrow('unexpected Breez SDK module');
    await expect(loader.load()).resolves.toBe(module);
  });

  it('keeps a newer load when an older failed one settles late', async () => {
    let fail: (error: Error) => void = () => undefined;
    const importSdk = jest
      .fn()
      .mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)))
      .mockResolvedValue(module);
    const loader = new SparkSdkLoader(importSdk);
    const first = loader.load();
    (loader as unknown as { loading?: Promise<unknown> }).loading = Promise.resolve(module);
    fail(new Error('down'));
    await expect(first).rejects.toThrow('down');
    await expect(loader.load()).resolves.toBe(module);
    expect(importSdk).toHaveBeenCalledTimes(1);
  });

  // 0.28.3 is the first version whose remote-signer instances keep their state under their own identity in a shared
  // storage (see buildSparkSdk); test/sync/spark/spark-sdk-tenant.db-spec.ts checks that behaviour itself.
  it('loads the real Node build of the SDK, pinned to 0.28.3, only when asked', async () => {
    const sdk = (await importSparkSdk()) as { SdkBuilder: { newWithSigner: unknown }; defaultServerConfig: unknown };
    expect(typeof sdk.SdkBuilder.newWithSigner).toBe('function');
    expect(typeof sdk.defaultServerConfig).toBe('function');
    const installed = JSON.parse(
      readFileSync(join(__dirname, '../../../node_modules/@breeztech/breez-sdk-spark/package.json'), 'utf8'),
    ) as { version: string };
    expect(installed.version).toBe('0.28.3');
  });
});
