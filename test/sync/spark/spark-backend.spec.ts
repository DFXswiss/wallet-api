import { SdkModule, SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import { createSparkSimulator } from '../../../src/sync/spark/simulator/spark-simulator';
import {
  SparkBackend,
  guardMainnet,
  readSparkBackend,
  sparkBackendLoader,
} from '../../../src/sync/spark/spark-backend';

const SIMULATOR: SparkBackend = { kind: 'simulator', faucet: { maxSats: 100_000, dailySats: 1_000_000 } };

describe('Spark backend: never mainnet outside prd (fail closed)', () => {
  it('runs the SDK in prd, by default or named, with its key', () => {
    expect(readSparkBackend({ SPARK_BREEZ_API_KEY: 'k' }, 'prd')).toEqual({ kind: 'sdk', apiKey: 'k' });
    expect(readSparkBackend({ SPARK_BACKEND: 'sdk', SPARK_BREEZ_API_KEY: 'k' }, 'prd')).toEqual({
      kind: 'sdk',
      apiKey: 'k',
    });
    expect(() => readSparkBackend({ SPARK_BACKEND: 'sdk' }, 'prd')).toThrow('SPARK_BREEZ_API_KEY is required');
  });

  it('refuses the simulator in prd', () => {
    expect(() => readSparkBackend({ SPARK_BACKEND: 'simulator', SPARK_BREEZ_API_KEY: 'k' }, 'prd')).toThrow(
      'SPARK_BACKEND simulator is refused in prd',
    );
  });

  it.each(['dev', 'stg', 'loc'] as const)('runs only the simulator in %s, without a key', (environment) => {
    expect(readSparkBackend({ SPARK_BACKEND: 'simulator' }, environment)).toEqual(SIMULATOR);
    // dev + sdk, and a missing value, are refused: no silent fallback.
    for (const env of [{ SPARK_BACKEND: 'sdk', SPARK_BREEZ_API_KEY: 'k' }, {}, { SPARK_BACKEND: ' ' }]) {
      expect(() => readSparkBackend(env, environment)).toThrow('SPARK_BACKEND must be simulator outside prd');
    }
    expect(() => readSparkBackend({ SPARK_BACKEND: 'simulator', SPARK_BREEZ_API_KEY: 'k' }, environment)).toThrow(
      'SPARK_BREEZ_API_KEY must not be set outside prd',
    );
  });

  it('refuses an unknown backend everywhere', () => {
    for (const environment of ['prd', 'dev'] as const) {
      expect(() => readSparkBackend({ SPARK_BACKEND: 'regtest' }, environment)).toThrow(
        'SPARK_BACKEND must be sdk or simulator',
      );
    }
  });

  it('reads the faucet caps of the simulator', () => {
    expect(
      readSparkBackend(
        { SPARK_BACKEND: 'simulator', SPARK_SIMULATOR_FAUCET_MAX_SATS: '0', SPARK_SIMULATOR_FAUCET_DAILY_SATS: '5' },
        'dev',
      ),
    ).toEqual({ kind: 'simulator', faucet: { maxSats: 0, dailySats: 5 } });
    expect(() =>
      readSparkBackend({ SPARK_BACKEND: 'simulator', SPARK_SIMULATOR_FAUCET_MAX_SATS: '1000001' }, 'dev'),
    ).toThrow('SPARK_SIMULATOR_FAUCET_MAX_SATS must be an integer between 0 and 1000000');
  });
});

describe('Spark backend loader', () => {
  const realLike = () => {
    const newWithSigner = jest.fn(() => 'builder');
    const module = {
      defaultServerConfig: jest.fn(),
      defaultPostgresStorageConfig: jest.fn(),
      postgresStorage: jest.fn(),
      SdkBuilder: { newWithSigner },
    } as unknown as SdkModule;
    return { module, newWithSigner };
  };

  it('refuses to build any SDK instance on mainnet outside prd, and passes everything else', () => {
    const { module, newWithSigner } = realLike();
    for (const environment of ['dev', 'stg', 'loc'] as const) {
      expect(() => guardMainnet(module, environment).SdkBuilder.newWithSigner({ network: 'mainnet' }, {}, {})).toThrow(
        'the Spark SDK on mainnet is refused outside prd',
      );
    }
    expect(newWithSigner).not.toHaveBeenCalled();
    expect(guardMainnet(module, 'dev').SdkBuilder.newWithSigner({ network: 'regtest' }, {}, {})).toBe('builder');
    expect(guardMainnet(module, 'prd').SdkBuilder.newWithSigner({ network: 'mainnet' }, {}, {})).toBe('builder');
    expect(guardMainnet(module, 'dev').postgresStorage).toBe(module.postgresStorage);
  });

  it('gives the simulator module for the simulator and never calls the SDK import', async () => {
    const importSdk = jest.fn();
    const simulator = createSparkSimulator({
      storage: { kind: 'directory', path: '/nonexistent/spark' },
      faucet: SIMULATOR.kind === 'simulator' ? SIMULATOR.faucet : { maxSats: 0, dailySats: 0 },
    });
    const loader = sparkBackendLoader(SIMULATOR, 'dev', new SparkSdkLoader(importSdk), simulator);
    await expect(loader.load()).resolves.toBe(simulator.module);
    expect(importSdk).not.toHaveBeenCalled();
  });

  it('gives the guarded SDK module for the SDK', async () => {
    const { module, newWithSigner } = realLike();
    const loader = sparkBackendLoader(
      { kind: 'sdk', apiKey: 'k' },
      'prd',
      new SparkSdkLoader(async () => module),
      undefined,
    );
    const loaded = await loader.load();
    expect(loaded).not.toBe(module);
    loaded.SdkBuilder.newWithSigner({ network: 'mainnet' }, {}, {});
    expect(newWithSigner).toHaveBeenCalledTimes(1);
  });
});
