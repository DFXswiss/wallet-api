import { SdkBuilderLike, SdkConfig, SdkModule, SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import { SparkChainService, sparkFiatService, sparkLnurlClient } from '../../../src/sync/spark/spark-chain-service';
import { SparkSdkBuild, buildSparkSdk } from '../../../src/sync/spark/spark-sdk-build';

const IDENTITY = `02${'ab'.repeat(32)}`;

/** A module whose builder records what it is given; `defaultServerConfig` is the one of `presets`. */
function recordingModule(defaultServerConfig: (network: string) => SdkConfig) {
  const instance = { disconnect: jest.fn() };
  const builder = {
    withChainService: jest.fn(() => builder),
    withFiatService: jest.fn(() => builder),
    withLnurlClient: jest.fn(() => builder),
    withStorageBackend: jest.fn(() => builder),
    withDefaultStorage: jest.fn(async () => builder),
    build: jest.fn(async () => instance),
  };
  const newWithSigner = jest.fn((..._args: unknown[]) => builder as unknown as SdkBuilderLike);
  const module: SdkModule = {
    defaultServerConfig,
    defaultPostgresStorageConfig: jest.fn((url: string) => ({ url })),
    postgresStorage: jest.fn((config: unknown) => ({ storage: config })),
    SdkBuilder: { newWithSigner },
  };
  const config = () => newWithSigner.mock.calls[0][0] as SdkConfig;
  return { module, builder, instance, newWithSigner, config };
}

const build = (storage: SparkSdkBuild['storage'], apiKey?: string): SparkSdkBuild => ({
  network: 'mainnet',
  apiKey,
  storage,
  chain: {} as SparkChainService,
  identityPublicKey: IDENTITY,
  signers: { breez: { name: 'breez' }, spark: { name: 'spark' } },
});

describe('buildSparkSdk', () => {
  const preset = (network: string): SdkConfig => ({
    network,
    lnurlDomain: 'lnurl.example',
    useDefaultExternalInputParsers: true,
    backgroundTasksEnabled: false,
  });

  it('hands the builder a server config without an LNURL domain and without input parsers', async () => {
    const { module, builder, instance, newWithSigner, config } = recordingModule(preset);
    const request = build({ kind: 'postgres', url: 'postgres://spark@db/spark' }, 'key');
    await expect(buildSparkSdk(module, request)).resolves.toBe(instance);

    expect(newWithSigner).toHaveBeenCalledTimes(1);
    expect(config().lnurlDomain).toBeUndefined();
    expect(config()).toMatchObject({
      network: 'mainnet',
      apiKey: 'key',
      useDefaultExternalInputParsers: false,
      externalInputParsers: [],
      backgroundTasksEnabled: false,
    });
    expect(newWithSigner.mock.calls[0].slice(1)).toEqual([request.signers.breez, request.signers.spark]);
    expect(builder.withChainService).toHaveBeenCalledWith(request.chain);
    expect(builder.withFiatService).toHaveBeenCalledWith(sparkFiatService);
    expect(builder.withLnurlClient).toHaveBeenCalledWith(sparkLnurlClient);
    expect(builder.withStorageBackend).toHaveBeenCalledWith({ storage: { url: 'postgres://spark@db/spark' } });
    expect(builder.withDefaultStorage).not.toHaveBeenCalled();
  });

  it('keeps a directory storage per identity and sets no key when none is given', async () => {
    const { module, builder, config } = recordingModule(preset);
    await buildSparkSdk(module, build({ kind: 'directory', path: '/var/lib/spark' }));
    expect(builder.withDefaultStorage).toHaveBeenCalledWith(`/var/lib/spark/${IDENTITY}`);
    expect(builder.withStorageBackend).not.toHaveBeenCalled();
    expect('apiKey' in config()).toBe(false);
    expect(config().lnurlDomain).toBeUndefined();
  });

  // The pinned SDK's mainnet preset names an LNURL server (Breez's hosted one). With a domain, every syncWallet reads
  // the wallet's Lightning address from that server with a request the identity key signs (measured with SDK 0.28.3,
  // docs/spark-spike.md, section 7); test/sync/spark/spark-sdk-lnurl.db-spec.ts runs that sync.
  it("removes the LNURL domain of the pinned SDK's mainnet preset", async () => {
    const sdk = await new SparkSdkLoader().load();
    expect(typeof sdk.defaultServerConfig('mainnet').lnurlDomain).toBe('string');
    const { module, config } = recordingModule((network) => sdk.defaultServerConfig(network));
    await buildSparkSdk(module, build({ kind: 'directory', path: '/var/lib/spark' }));
    expect(config().network).toBe('mainnet');
    expect(config().lnurlDomain).toBeUndefined();
  });
});
