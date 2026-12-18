import { BlockList, isIP } from 'node:net';
import { WalletEnvironment } from '../../config/environment';
import { readWalletFamilies } from '../../config/wallet-families';
import { readWalletFeatures } from '../../config/wallet-features';
import { SPARK_SESSION_LIVE_SECONDS } from '../../spark/spark-session';
import { Env, integerVariable, requireVariable } from '../config';
import { SparkBackend, readSparkBackend } from './spark-backend';

/**
 * Configuration of the Spark part of the sync service (docs/spark-spike.md, step S2). It runs only while the spark
 * family of the environment is on (`walletFamilies.spark` in `src/config/environments/<env>.ts`); then the backend
 * (`spark-backend.ts`: the SDK with its Breez API key in `prd`, the simulator everywhere else) and the storage are
 * required. Nothing has a default that points at a server.
 */
export type SparkSyncConfig =
  | { enabled: false }
  | {
      enabled: true;
      /** What the wallets run on: the SDK (`prd` only) or the simulator (`spark-backend.ts`). */
      backend: SparkBackend;
      /** Breez API key of the backend `sdk`; read only by the sync service, never by wallet-api or a client. */
      apiKey?: string;
      /**
       * Where the SDK keeps its state: a `postgres://` URL (SDK's Postgres storage) or a directory. The SDK stores the
       * preimages of Lightning payments there, so it must be a database of its own (see `readSparkSyncConfig`).
       */
      storage: { kind: 'postgres'; url: string } | { kind: 'directory'; path: string };
      /** A device session not seen for this long is not live; its SDK instance is closed (shared with the endpoints). */
      sessionLiveSeconds: number;
      sessionIntervalMs: number;
      syncIntervalMs: number;
      requestIntervalMs: number;
      /** Wait for the device's answer to a sign request; the operator login gets its own, shorter one. */
      signTimeoutMs: number;
      loginSignTimeoutMs: number;
      /** How long a prepared send package may be signed and published. */
      packageLifetimeMs: number;
      /**
       * A receive or send request that no open wallet takes up for this long fails with `no-session`, also while its
       * session is live and its wallet waits for an instance (`maxOpenWallets`).
       */
      requestTimeoutMs: number;
      /** How many wallets may open at the same time (building the SDK instance; the device's login waits outside). */
      maxParallelOpens: number;
      /** How many SDK instances (wallets opening, open or closing) may exist at the same time. */
      maxOpenWallets: number;
      /**
       * The wallets' own Lightning address (docs/lightning-address.md): set only while the wallet feature
       * `lightningAddress` is on (`src/config/environments/<env>.ts`); then the job `spark.address` registers it.
       */
      lightningAddress?: LightningAddressConfig;
    };

/**
 * Where the sync service registers the Lightning addresses (docs/lightning-address.md, section 3): the address domain
 * of the environment, which the SDK calls as `http://<domain>` and names in every signed message, and the private
 * address of the LNURL server that the domain resolves to in the sync service's container only (a host entry). Before
 * each register the job checks that the domain resolves to exactly this address; otherwise it registers nothing.
 */
export type LightningAddressConfig = { domain: string; serverAddress: string };

/** A lower-case host name: labels of 1 to 63 letters, digits and inner hyphens, joined by single dots. */
const DOMAIN_LABEL = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_PATTERN = new RegExp(`^${DOMAIN_LABEL}(\\.${DOMAIN_LABEL})+$`);

/** The private and loopback ranges the LNURL server's address may lie in: never a public address. */
const PRIVATE_ADDRESSES = new BlockList();
PRIVATE_ADDRESSES.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_ADDRESSES.addAddress('::1', 'ipv6');

/** The SDK's `Config.lnurlDomain` for `domain`: plain HTTP on the internal route, the scheme's port dropped. */
export function lnurlDomainOf(config: LightningAddressConfig | undefined): string | undefined {
  return config ? `http://${config.domain}` : undefined;
}

function readLightningAddressConfig(env: Env): LightningAddressConfig {
  const domain = requireVariable(env, 'SPARK_LIGHTNING_ADDRESS_DOMAIN');
  if (domain.length > 253 || !DOMAIN_PATTERN.test(domain)) {
    throw new Error('SPARK_LIGHTNING_ADDRESS_DOMAIN must be a lower-case host name');
  }
  const serverAddress = requireVariable(env, 'SPARK_LNURL_SERVER_ADDRESS');
  const family = isIP(serverAddress);
  if (family === 0 || !PRIVATE_ADDRESSES.check(serverAddress, family === 4 ? 'ipv4' : 'ipv6')) {
    throw new Error('SPARK_LNURL_SERVER_ADDRESS must be a private IP address');
  }
  return { domain, serverAddress };
}

/** Host, port and database name of a Postgres URL: two URLs with the same key name the same database. */
export function postgresDatabaseKey(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (!/^postgres(ql)?:$/.test(parsed.protocol)) {
      return undefined;
    }
    return `${parsed.hostname.toLowerCase()}:${parsed.port || '5432'}${decodeURIComponent(parsed.pathname)}`;
  } catch {
    return undefined;
  }
}

/**
 * SPARK_STORAGE must not be the database of wallet-api or of the sync service: the SDK keeps Lightning preimages and
 * its session tokens there, which neither role may read.
 */
function assertOwnStorage(env: Env, storage: string): void {
  const key = postgresDatabaseKey(storage);
  for (const name of ['SYNC_DATABASE_URL', 'DATABASE_URL']) {
    const other = env[name];
    if (key !== undefined && other !== undefined && postgresDatabaseKey(other) === key) {
      throw new Error(`SPARK_STORAGE must be a database of its own, not the one of ${name}`);
    }
  }
}

export function readSparkSyncConfig(
  env: Env,
  environment: WalletEnvironment,
  sparkEnabled: (environment: WalletEnvironment) => boolean = (name) => readWalletFamilies(name).spark,
  lightningAddressEnabled: (environment: WalletEnvironment) => boolean = (name) =>
    readWalletFeatures(name).lightningAddress,
): SparkSyncConfig {
  if (!sparkEnabled(environment)) {
    return { enabled: false };
  }
  const backend = readSparkBackend(env, environment);
  const storage = requireVariable(env, 'SPARK_STORAGE');
  assertOwnStorage(env, storage);
  // Operators refuse a login answer after one minute (docs/spark-spike.md, section 4): the device gets at most 50 s.
  const loginSignTimeoutMs = integerVariable(env, 'SPARK_LOGIN_SIGN_TIMEOUT_SECONDS', 30, 5, 50) * 1000;
  return {
    enabled: true,
    backend,
    ...(backend.kind === 'sdk' ? { apiKey: backend.apiKey } : {}),
    storage: /^postgres(ql)?:\/\//.test(storage)
      ? { kind: 'postgres', url: storage }
      : { kind: 'directory', path: storage },
    sessionLiveSeconds: SPARK_SESSION_LIVE_SECONDS,
    sessionIntervalMs: integerVariable(env, 'SPARK_SESSION_INTERVAL_SECONDS', 5, 1, 300) * 1000,
    syncIntervalMs: integerVariable(env, 'SPARK_SYNC_INTERVAL_SECONDS', 30, 5, 3600) * 1000,
    requestIntervalMs: integerVariable(env, 'SPARK_REQUEST_INTERVAL_SECONDS', 2, 1, 60) * 1000,
    signTimeoutMs: integerVariable(env, 'SPARK_SIGN_TIMEOUT_SECONDS', 60, 5, 600) * 1000,
    loginSignTimeoutMs,
    packageLifetimeMs: integerVariable(env, 'SPARK_PACKAGE_LIFETIME_SECONDS', 300, 30, 3600) * 1000,
    requestTimeoutMs: integerVariable(env, 'SPARK_REQUEST_TIMEOUT_SECONDS', 600, 60, 86400) * 1000,
    maxParallelOpens: integerVariable(env, 'SPARK_MAX_PARALLEL_OPENS', 4, 1, 32),
    maxOpenWallets: integerVariable(env, 'SPARK_MAX_OPEN_WALLETS', 200, 1, 10000),
    ...(lightningAddressEnabled(environment) ? { lightningAddress: readLightningAddressConfig(env) } : {}),
  };
}
