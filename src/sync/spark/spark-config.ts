import { WalletEnvironment } from '../../config/environment';
import { readWalletFamilies } from '../../config/wallet-families';
import { Env, integerVariable, requireVariable } from '../config';

/**
 * Configuration of the Spark part of the sync service (docs/spark-spike.md, step S2). It runs only while the spark
 * family of the environment is on (`src/config/environments/<env>.ts`, off everywhere today); then the Breez API key and
 * the SDK storage are required. Nothing has a default that points at a server.
 */
export type SparkSyncConfig =
  | { enabled: false }
  | {
      enabled: true;
      /** Breez API key; read only by the sync service, never by wallet-api or a client. */
      apiKey: string;
      /** Where the SDK keeps its state: a `postgres://` URL (SDK's Postgres storage) or a directory. */
      storage: { kind: 'postgres'; url: string } | { kind: 'directory'; path: string };
      /** A device session not seen for this long is not live; its SDK instance is closed. */
      sessionLiveSeconds: number;
      sessionIntervalMs: number;
      syncIntervalMs: number;
      requestIntervalMs: number;
      /** Wait for the device's answer to a sign request; the operator login gets its own, shorter one. */
      signTimeoutMs: number;
      loginSignTimeoutMs: number;
      /** How long a prepared send package may be signed. */
      packageLifetimeMs: number;
      /** A receive or send request that finds no live session for this long fails with `no-session`. */
      requestTimeoutMs: number;
    };

export function readSparkSyncConfig(
  env: Env,
  environment: WalletEnvironment,
  sparkEnabled: (environment: WalletEnvironment) => boolean = (name) => readWalletFamilies(name).spark,
): SparkSyncConfig {
  if (!sparkEnabled(environment)) {
    return { enabled: false };
  }
  const apiKey = requireVariable(env, 'SPARK_BREEZ_API_KEY');
  const storage = requireVariable(env, 'SPARK_STORAGE');
  // Operators refuse a login answer after one minute (docs/spark-spike.md, section 4): the device gets at most 50 s.
  const loginSignTimeoutMs = integerVariable(env, 'SPARK_LOGIN_SIGN_TIMEOUT_SECONDS', 30, 5, 50) * 1000;
  return {
    enabled: true,
    apiKey,
    storage: /^postgres(ql)?:\/\//.test(storage)
      ? { kind: 'postgres', url: storage }
      : { kind: 'directory', path: storage },
    sessionLiveSeconds: integerVariable(env, 'SPARK_SESSION_LIVE_SECONDS', 60, 15, 600),
    sessionIntervalMs: integerVariable(env, 'SPARK_SESSION_INTERVAL_SECONDS', 5, 1, 300) * 1000,
    syncIntervalMs: integerVariable(env, 'SPARK_SYNC_INTERVAL_SECONDS', 30, 5, 3600) * 1000,
    requestIntervalMs: integerVariable(env, 'SPARK_REQUEST_INTERVAL_SECONDS', 2, 1, 60) * 1000,
    signTimeoutMs: integerVariable(env, 'SPARK_SIGN_TIMEOUT_SECONDS', 60, 5, 600) * 1000,
    loginSignTimeoutMs,
    packageLifetimeMs: integerVariable(env, 'SPARK_PACKAGE_LIFETIME_SECONDS', 300, 30, 3600) * 1000,
    requestTimeoutMs: integerVariable(env, 'SPARK_REQUEST_TIMEOUT_SECONDS', 600, 60, 86400) * 1000,
  };
}
