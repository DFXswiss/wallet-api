import { join } from 'node:path';
import { SdkChainService, SdkInstance, SdkModule, SdkSignerObject } from './sdk-port';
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
  /**
   * `Config.lnurlDomain` while the Lightning address is on: `http://<address domain>` (`lnurlDomainOf`,
   * docs/lightning-address.md, section 3). The SDK calls the LNURL server there and names the domain in every message
   * it signs, so the address domain resolves to the LNURL server only in the sync service's container.
   */
  lnurlDomain?: string;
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
  const config = module.defaultServerConfig(build.network);
  if (build.apiKey !== undefined) {
    config.apiKey = build.apiKey;
  }
  // Only Spark addresses and BOLT11 invoices reach the SDK (wallet-api refuses the rest); no parser of the SDK may
  // ask a third-party server about an input.
  config.useDefaultExternalInputParsers = false;
  config.externalInputParsers = [];
  // The SDK's mainnet default names Breez's hosted server (`breez.tips`); with it, every `syncWallet` would read the
  // payment metadata from that server and ask the device to sign a `metadata` message for it. So the domain is never
  // the default: while the Lightning address is off it is unset (step L0), and the SDK builds no LNURL server client,
  // neither asking for that signature nor calling such a server (test/sync/spark/spark-sdk-lnurl.spec.ts); while it is
  // on, it is the environment's own LNURL server (`lnurlDomainOf`, step L2).
  config.lnurlDomain = build.lnurlDomain;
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
