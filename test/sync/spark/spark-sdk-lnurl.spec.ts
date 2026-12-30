import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SdkConfig, SdkInstance, SdkModule, SdkSignerObject, SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import {
  LNURL_MESSAGE_REFUSAL,
  SESSION_JOB,
  SignBridge,
  SignRefusedError,
  SignRequestStore,
  proxySigners,
} from '../../../src/sync/spark/sign-bridge';
import { SparkChainService } from '../../../src/sync/spark/spark-chain-service';
import { buildSparkSdk } from '../../../src/sync/spark/spark-sdk-build';
import { NetworkGuard } from '../../architecture/network-guard';
import { KEY_G } from '../../spark-address.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';

/**
 * Build step L0 of the Lightning address (docs/lightning-address.md, section 12; finding F4): while the address is off,
 * a `syncWallet` of the pinned SDK writes no sign request and makes no request to an LNURL server.
 *
 * The SDK on regtest has no LNURL domain by default; only mainnet names Breez's hosted server (`breez.tips`). The test
 * therefore hands the sync service's builder the regtest configuration with the mainnet default domain, so the builder
 * has to clear it itself. Offline: the network guard of the architecture test blocks and records every connection
 * and name lookup (the SDK's HTTP goes through `fetch`, so a call to an LNURL server would be recorded); the storage is
 * a directory; regtest needs no Breez API key.
 */
describe('Spark SDK without an LNURL server (real SDK, regtest, offline)', () => {
  const guard = new NetworkGuard();
  const instances: SdkInstance[] = [];
  const directories: string[] = [];
  let real: SdkModule;
  let mainnetDomain: string;

  beforeAll(async () => {
    real = await new SparkSdkLoader().load();
    mainnetDomain = real.defaultServerConfig('mainnet').lnurlDomain as string;
    guard.install();
  });

  afterAll(async () => {
    await Promise.all(instances.map((sdk) => sdk.disconnect().catch(() => undefined)));
    guard.uninstall();
    directories.forEach((directory) => rmSync(directory, { recursive: true, force: true }));
  });

  /** The real SDK whose regtest default carries the mainnet LNURL domain; records the configurations it builds with. */
  function sdkWithMainnetDomain() {
    const built: SdkConfig[] = [];
    const module: SdkModule = {
      ...real,
      defaultServerConfig: (network: string) => ({ ...real.defaultServerConfig(network), lnurlDomain: mainnetDomain }),
      SdkBuilder: {
        newWithSigner: (config: SdkConfig, breez: SdkSignerObject, spark: SdkSignerObject) => {
          built.push({ ...config });
          return real.SdkBuilder.newWithSigner(config, breez, spark);
        },
      },
    };
    return { module, built };
  }

  /** The proxy signers over a real SignBridge whose store records every sign request; signMessage calls recorded. */
  function signers() {
    const store = { insert: jest.fn(async () => 'id-1'), read: jest.fn(async () => undefined) };
    const bridge = new SignBridge(store as unknown as SignRequestStore, {
      signTimeoutMs: 1000,
      loginSignTimeoutMs: 1000,
    });
    const proxy = proxySigners(bridge, ACCOUNT, KEY_G, () => SESSION_JOB);
    const messages: { text: string; outcome: Promise<unknown> }[] = [];
    const signMessage = proxy.spark.signMessage as (message: Uint8Array) => Promise<unknown>;
    proxy.spark.signMessage = (message: Uint8Array) => {
      const outcome = signMessage(message);
      messages.push({ text: Buffer.from(message).toString('utf8'), outcome: outcome.catch((error: unknown) => error) });
      return outcome;
    };
    return { proxy, store, messages };
  }

  const storage = () => {
    const directory = mkdtempSync(join(tmpdir(), 'spark-sdk-lnurl-'));
    directories.push(directory);
    return { kind: 'directory' as const, path: directory };
  };

  /** The hosts of the blocked attempts since the last call. */
  const attemptedHosts = () => guard.take().map((attempt) => attempt.target.replace(/:\d+$/, ''));

  /** The hosts of the Spark operators and the SSP of a configuration: the only ones a sync may try. */
  const sparkHosts = (config: SdkConfig) => {
    const spark = config.sparkConfig as { signingOperators: { address: string }[]; sspConfig: { baseUrl: string } };
    return [...spark.signingOperators.map((operator) => operator.address), spark.sspConfig.baseUrl].map(
      (url) => new URL(url).hostname,
    );
  };

  it('builds no LNURL server client: a syncWallet writes no sign request and calls no LNURL server', async () => {
    expect(mainnetDomain).toBe('breez.tips');
    const { module, built } = sdkWithMainnetDomain();
    const { proxy, store, messages } = signers();
    const sdk = await buildSparkSdk(module, {
      network: 'regtest',
      storage: storage(),
      chain: {} as SparkChainService,
      identityPublicKey: KEY_G,
      signers: proxy,
    });
    instances.push(sdk);
    expect(built).toHaveLength(1);
    expect(built[0].network).toBe('regtest');
    expect(built[0].lnurlDomain).toBeUndefined();
    attemptedHosts();

    // Offline the sync fails at the operators; the LNURL metadata step would ask for its signature all the same (see
    // the next test).
    await sdk.syncWallet({}).catch(() => undefined);

    expect(messages).toEqual([]);
    expect(store.insert).not.toHaveBeenCalled();
    const hosts = attemptedHosts();
    expect(hosts.length).toBeGreaterThan(0);
    expect(hosts).not.toContain(mainnetDomain);
    expect(hosts.filter((host) => !sparkHosts(built[0]).includes(host))).toEqual([]);
  }, 60_000);

  // The control: the same SDK built without clearing the domain, as the sync service did before step L0, asks the
  // proxy for a `metadata` signature on every syncWallet (finding F4); the proxy refuses it without a sign request.
  it('without the cleared domain, a syncWallet asks for a metadata signature, which the proxy refuses', async () => {
    const { module, built } = sdkWithMainnetDomain();
    const { proxy, store, messages } = signers();
    const config = module.defaultServerConfig('regtest');
    config.useDefaultExternalInputParsers = false;
    config.externalInputParsers = [];
    const builder = await module.SdkBuilder.newWithSigner(config, proxy.breez, proxy.spark)
      .withChainService({} as unknown as SparkChainService)
      .withDefaultStorage(join(storage().path, KEY_G));
    const sdk = await builder.build();
    instances.push(sdk);
    expect(built[0].lnurlDomain).toBe(mainnetDomain);
    attemptedHosts();

    await sdk.syncWallet({}).catch(() => undefined);

    expect(messages.map((message) => message.text.split('\n').slice(0, 4))).toEqual([
      ['breez-lnurl:v2', 'metadata', mainnetDomain, KEY_G],
    ]);
    const refusal = (await messages[0].outcome) as SignRefusedError;
    expect(refusal).toBeInstanceOf(SignRefusedError);
    expect(refusal.code).toBe(LNURL_MESSAGE_REFUSAL);
    expect(store.insert).not.toHaveBeenCalled();
    // Refused before it was signed, so the request to the LNURL server is never made.
    expect(attemptedHosts()).not.toContain(mainnetDomain);
  }, 60_000);
});
