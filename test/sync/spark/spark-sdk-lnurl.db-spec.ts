import { Client } from 'pg';
import { SdkInstance, SdkModule, SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import { SESSION_JOB, SignBridge, proxySigners } from '../../../src/sync/spark/sign-bridge';
import { SparkChainService } from '../../../src/sync/spark/spark-chain-service';
import { buildSparkSdk } from '../../../src/sync/spark/spark-sdk-build';
import { NetworkGuard } from '../../architecture/network-guard';
import { KEY_G } from '../../spark-address.fixtures';
import { testDatabaseUrl } from '../support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = KEY_G;

/** The database of the SDK's own storage next to the test database: `<name>_spark_sdk_lnurl`, made afresh. */
function storageUrl(): string {
  const url = new URL(testDatabaseUrl());
  url.pathname = `${url.pathname}_spark_sdk_lnurl`;
  return url.toString();
}

/** Host and port (or unix socket) of a Postgres URL, for the network guard. */
function endpointOf(raw: string): { host?: string; port?: string; path?: string } {
  const url = new URL(raw);
  const port = url.port || '5432';
  const socket = url.searchParams.get('host');
  return socket?.startsWith('/') ? { path: `${socket}/.s.PGSQL.${port}` } : { host: url.hostname, port };
}

/**
 * A `syncWallet` of the pinned SDK, built by the sync service's own builder, asks the device for no `signMessage` and
 * reaches for no LNURL server. The SDK's mainnet preset names Breez's hosted LNURL server; with that domain every
 * `syncWallet` first has the identity key sign a `breez-lnurl:v2` `metadata` statement and then reads the wallet's
 * Lightning address from that server on the SDK's own HTTP client (measured on the hosted regtest, docs/spark-spike.md,
 * section 7). The instance here runs on regtest, which needs no Breez API key, with the mainnet preset's domain in its
 * preset, so the builder sees what it sees on mainnet.
 *
 * Offline: the network guard of the architecture test lets only the storage database through and records every other
 * attempt, so the sync itself fails at the Spark operators; nothing reaches Breez or Spark. Needs
 * SYNC_TEST_DATABASE_URL with a role that may create databases.
 */
describe('Spark SDK without an LNURL server (real SDK, offline)', () => {
  const guard = new NetworkGuard();
  let sdk: SdkInstance | undefined;
  // A device that would sign anything: whatever the proxy forwards is answered, so nothing stops the SDK from going
  // on to the request that follows a signature.
  const bridge = { call: jest.fn(async (..._args: unknown[]) => ({ bytes: [...Buffer.alloc(64, 1)] })) };

  beforeAll(async () => {
    const url = new URL(storageUrl());
    const name = decodeURIComponent(url.pathname.slice(1));
    const admin = new Client({ connectionString: testDatabaseUrl() });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.query(`CREATE DATABASE "${name}"`);
    } finally {
      await admin.end();
    }
    guard.allow(endpointOf(storageUrl()));
    guard.install();
  });

  afterAll(async () => {
    await sdk?.disconnect().catch(() => undefined);
    guard.uninstall();
  });

  it('syncs without a signMessage sign request and without a request to an LNURL server', async () => {
    const real = await new SparkSdkLoader().load();
    const lnurlDomain = real.defaultServerConfig('mainnet').lnurlDomain as string;
    expect(lnurlDomain).toMatch(/^[a-z0-9.-]+$/);
    const module: SdkModule = {
      defaultServerConfig: () => ({ ...real.defaultServerConfig('regtest'), lnurlDomain }),
      defaultPostgresStorageConfig: (url) => real.defaultPostgresStorageConfig(url),
      postgresStorage: (config) => real.postgresStorage(config),
      SdkBuilder: real.SdkBuilder,
    };
    sdk = await buildSparkSdk(module, {
      network: 'regtest',
      storage: { kind: 'postgres', url: storageUrl() },
      chain: {} as SparkChainService,
      identityPublicKey: IDENTITY,
      signers: proxySigners(bridge as unknown as SignBridge, ACCOUNT, IDENTITY, () => SESSION_JOB),
    });
    expect((await sdk.getInfo({ ensureSynced: false })).identityPubkey).toBe(IDENTITY);

    // Offline the sync cannot reach the operators; how it ends does not matter here.
    await sdk.syncWallet({}).catch(() => undefined);

    const attempts = guard.take();
    // The sync did run: it reached for the Spark operators, and the guard stopped it there.
    expect(attempts.length).toBeGreaterThan(0);
    expect(attempts.filter((attempt) => attempt.target.includes(lnurlDomain))).toEqual([]);
    expect(bridge.call.mock.calls.filter((call) => call[3] === 'signMessage')).toEqual([]);
  }, 60_000);
});
