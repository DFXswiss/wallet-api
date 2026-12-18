import type { WalletEnvironment } from '../../config/environment';
import { Env, integerVariable, requireVariable } from '../config';
import { SdkModule, SparkSdkLoader } from './sdk-port';
import type { SparkSimulator } from './simulator/spark-simulator';

/**
 * What the Spark part of the sync service runs on (docs/sync-service.md, "Spark simulator"), fail closed:
 *
 * - `prd`: the Breez SDK on mainnet (`sdk`, the default there), with `SPARK_BREEZ_API_KEY`. `simulator` is refused:
 *   production never reaches a simulator.
 * - every other environment (`dev`, `stg`, `loc`): only the simulator (`SPARK_BACKEND=simulator`, required). `sdk` and a
 *   missing value are refused, and so is `SPARK_BREEZ_API_KEY`: no environment outside production reaches mainnet Spark
 *   (CONTRIBUTING.md, "External providers: mocks on Develop and Staging"). The SDK is then never loaded.
 *
 * A refusal throws, so the sync service does not start (no silent fallback). It is read only while the spark family of
 * the environment is on.
 */
export const SPARK_BACKENDS = ['sdk', 'simulator'] as const;

export type SparkBackend =
  | { kind: 'sdk'; apiKey: string }
  | {
      kind: 'simulator';
      /** The play-money faucet: the most sats per invoice (0: off) and per identity and UTC day. */
      faucet: { maxSats: number; dailySats: number };
    };

export function readSparkBackend(env: Env, environment: WalletEnvironment): SparkBackend {
  const value = env.SPARK_BACKEND?.trim() || undefined;
  if (value !== undefined && !(SPARK_BACKENDS as readonly string[]).includes(value)) {
    throw new Error('SPARK_BACKEND must be sdk or simulator');
  }
  if (environment === 'prd') {
    if (value === 'simulator') {
      throw new Error('SPARK_BACKEND simulator is refused in prd');
    }
    return { kind: 'sdk', apiKey: requireVariable(env, 'SPARK_BREEZ_API_KEY') };
  }
  if (value !== 'simulator') {
    throw new Error('SPARK_BACKEND must be simulator outside prd: Spark never reaches mainnet from dev, stg or loc');
  }
  if (env.SPARK_BREEZ_API_KEY?.trim()) {
    throw new Error('SPARK_BREEZ_API_KEY must not be set outside prd');
  }
  return {
    kind: 'simulator',
    faucet: {
      maxSats: integerVariable(env, 'SPARK_SIMULATOR_FAUCET_MAX_SATS', 100_000, 0, 1_000_000),
      dailySats: integerVariable(env, 'SPARK_SIMULATOR_FAUCET_DAILY_SATS', 1_000_000, 0, 100_000_000),
    },
  };
}

/** The SDK's own network name of mainnet (`SPARK_NETWORK`). */
const MAINNET = 'mainnet';

/**
 * The second line: the real SDK's module, whose builder refuses to build an instance on mainnet outside `prd`. Outside
 * `prd` the configuration already refuses `sdk`; this keeps a wrong wiring from ever reaching mainnet all the same.
 */
export function guardMainnet(module: SdkModule, environment: WalletEnvironment): SdkModule {
  return {
    ...module,
    SdkBuilder: {
      newWithSigner: (config, breezSigner, sparkSigner) => {
        if (environment !== 'prd' && config.network === MAINNET) {
          throw new Error('the Spark SDK on mainnet is refused outside prd');
        }
        return module.SdkBuilder.newWithSigner(config, breezSigner, sparkSigner);
      },
    },
  };
}

/**
 * The loader the wallets build their instances with: the simulator's module for `simulator` (the SDK's loader is never
 * called), otherwise the SDK's loader behind `guardMainnet`.
 */
export function sparkBackendLoader(
  backend: SparkBackend,
  environment: WalletEnvironment,
  sdkLoader: SparkSdkLoader,
  simulator: SparkSimulator | undefined,
): SparkSdkLoader {
  if (backend.kind === 'simulator') {
    return new SparkSdkLoader(async () => (simulator as SparkSimulator).module);
  }
  return new SparkSdkLoader(async () => guardMainnet(await sdkLoader.load(), environment));
}
