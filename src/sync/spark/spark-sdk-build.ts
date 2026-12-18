import { join } from 'node:path';
import { SdkChainService, SdkConfig, SdkInstance, SdkModule, SdkSignerObject } from './sdk-port';
import { sparkFiatService, sparkLnurlClient } from './spark-chain-service';
import type { SparkSyncConfig } from './spark-config';

type EnabledConfig = Extract<SparkSyncConfig, { enabled: true }>;

export type SparkSdkBuild = {
  /** `mainnet` in every DFX environment (SPARK_NETWORK); the tests build offline on `regtest`, which needs no key. */
  network: string;
  apiKey?: string;
  storage: EnabledConfig['storage'];
  chain: SdkChainService;
  identityPublicKey: string;
  signers: { breez: SdkSignerObject; spark: SdkSignerObject };
};

/**
 * Builds the SDK instance of one wallet in server mode with the device's proxy signers.
 *
 * The SDK keeps the state of every wallet in one storage. With Postgres storage, each row carries the tenant the SDK
 * derives in `build()`; SDK 0.28.3 derives it from the signer's identity key (Breez SDK commit a2732768). Before that,
 * `newWithSigner` derived it from a placeholder seed, so every wallet with a remote signer shared one tenant and saw the
 * others' payments. The package pin (package.json) must therefore stay at 0.28.3 or later;
 * test/sync/spark/spark-sdk-tenant.db-spec.ts builds two instances over one storage and fails otherwise. Directory
 * storage keeps each identity in a directory of its own.
 */
export async function buildSparkSdk(module: SdkModule, build: SparkSdkBuild): Promise<SdkInstance> {
  const config = sparkSdkConfig(module, build);
  let builder = module.SdkBuilder.newWithSigner(config, build.signers.breez, build.signers.spark)
    .withChainService(build.chain)
    .withFiatService(sparkFiatService)
    .withLnurlClient(sparkLnurlClient);
  builder =
    build.storage.kind === 'postgres'
      ? builder.withStorageBackend(module.postgresStorage(module.defaultPostgresStorageConfig(build.storage.url)))
      : await builder.withDefaultStorage(join(build.storage.path, build.identityPublicKey));
  return builder.build();
}

/**
 * The configuration the SDK instance of a wallet is built with: the server preset of the network with the settings
 * below. It also names the operators the instance talks to (`sparkConfig`), which is where the sync service asks for
 * the leaves of a pending transfer (`claim-leaves.ts`).
 */
export function sparkSdkConfig(module: SdkModule, build: Pick<SparkSdkBuild, 'network' | 'apiKey'>): SdkConfig {
  const config = module.defaultServerConfig(build.network);
  if (build.apiKey !== undefined) {
    config.apiKey = build.apiKey;
  }
  // Only Spark addresses and BOLT11 invoices reach the SDK (wallet-api refuses the rest); no parser of the SDK may
  // ask a third-party server about an input.
  config.useDefaultExternalInputParsers = false;
  config.externalInputParsers = [];
  // No LNURL server: the SDK's mainnet preset names Breez's hosted one (`lnurlDomain`), and with a domain every
  // `syncWallet` reads the wallet's Lightning address from that server with a request the identity key signs
  // (`signMessage`), on the SDK's own HTTP client, not the one of `withLnurlClient`. The sync service registers no
  // Lightning address, so the SDK gets no domain and builds no client for such a server.
  config.lnurlDomain = undefined;
  return config;
}
