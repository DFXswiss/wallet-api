import { Client } from 'pg';
import { SdkInstance, SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import { SESSION_JOB, SignBridge, proxySigners } from '../../../src/sync/spark/sign-bridge';
import { SparkChainService } from '../../../src/sync/spark/spark-chain-service';
import { PostgresLeafStore } from '../../../src/sync/spark/sign-context';
import { buildSparkSdk } from '../../../src/sync/spark/spark-sdk-build';
import { NetworkGuard } from '../../architecture/network-guard';
import { KEY_2G, KEY_G } from '../../spark-address.fixtures';
import { testDatabaseUrl } from '../support/database';

const ACCOUNT_A = '00000000-0000-4000-8000-0000000000a1';
const ACCOUNT_B = '00000000-0000-4000-8000-0000000000b2';
const IDENTITY_A = KEY_G;
const IDENTITY_B = KEY_2G;

/** The database of the SDK's own storage next to the test database: `<name>_spark_sdk`, made afresh. */
function storageUrl(): string {
  const url = new URL(testDatabaseUrl());
  url.pathname = `${url.pathname}_spark_sdk`;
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
 * Regression (wallet-api:spark-sync:sdk-storage-tenant-collapses-with-remote-signer): two wallets with the device's
 * proxy signers over one Postgres storage, built by the sync service's own builder with the pinned SDK. Breez SDK 0.27.2
 * derived the storage tenant from a placeholder seed, so both instances shared one tenant and each listed the other's
 * data (payments, leaves, operator sessions; contacts here, the one kind of data the SDK writes without the network).
 * From 0.28.3 on the tenant is the signer's identity.
 *
 * Offline: the network guard of the architecture test lets only the storage database through, and the instances run on
 * regtest, which needs no Breez API key; nothing reaches Breez or Spark. Needs SYNC_TEST_DATABASE_URL with a role that
 * may create databases.
 */
describe('Spark SDK storage tenant per identity (real SDK, offline)', () => {
  const guard = new NetworkGuard();
  const instances: SdkInstance[] = [];
  // The proxy signers answer the identity from the session; any other signer call would wait for a device.
  const bridge = {
    call: jest.fn(async () => {
      throw new Error('no device in this test');
    }),
  } as unknown as SignBridge;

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
    await Promise.all(instances.map((sdk) => sdk.disconnect().catch(() => undefined)));
    guard.uninstall();
  });

  async function wallet(accountId: string, identityPublicKey: string) {
    const module = await new SparkSdkLoader().load();
    const sdk = await buildSparkSdk(module, {
      network: 'regtest',
      storage: { kind: 'postgres', url: storageUrl() },
      chain: {} as SparkChainService,
      identityPublicKey,
      signers: proxySigners(bridge, accountId, identityPublicKey, () => SESSION_JOB),
    });
    instances.push(sdk);
    return sdk as SdkInstance & {
      addContact(request: { name: string; paymentIdentifier: string }): Promise<unknown>;
      listContacts(request: Record<string, never>): Promise<{ name: string }[]>;
    };
  }

  it("keeps each identity's data apart in one shared storage", async () => {
    const a = await wallet(ACCOUNT_A, IDENTITY_A);
    const b = await wallet(ACCOUNT_B, IDENTITY_B);
    expect((await a.getInfo({ ensureSynced: false })).identityPubkey).toBe(IDENTITY_A);
    expect((await b.getInfo({ ensureSynced: false })).identityPubkey).toBe(IDENTITY_B);

    await a.addContact({ name: 'only-a', paymentIdentifier: 'alice@example.com' });
    expect((await a.listContacts({})).map((contact) => contact.name)).toEqual(['only-a']);
    expect(await b.listContacts({})).toEqual([]);
    // The payment history SparkWallets copies into spark_payment is read from the same storage, per tenant.
    expect((await b.listPayments({ offset: 0, limit: 50, sortAscending: false })).payments).toEqual([]);

    // A second instance on A's identity (the sync service opens at most one, see SparkWallets.reconcile) sees A's data.
    const again = await wallet(ACCOUNT_A, IDENTITY_A);
    expect((await again.listContacts({})).map((contact) => contact.name)).toEqual(['only-a']);

    expect(guard.take()).toEqual([]);
    expect(bridge.call).not.toHaveBeenCalled();
  }, 60_000);

  it("reads the leaves from the SDK's own leaf table: every leaf, and those the SDK would still select", async () => {
    await wallet(ACCOUNT_A, IDENTITY_A);
    const storage = new Client({ connectionString: storageUrl() });
    await storage.connect();
    try {
      const queryable = { query: async (sql: string, params?: unknown[]) => (await storage.query(sql, params)).rows };
      const leaves = new PostgresLeafStore(queryable as never);
      // The columns both reads name exist in the table of the pinned SDK (a new wallet holds no leaf yet).
      expect([...(await leaves.nodes(IDENTITY_A, ['a']))]).toEqual([]);
      expect([...(await leaves.held(IDENTITY_A, ['a']))]).toEqual([]);
    } finally {
      await storage.end();
    }
    expect(guard.take()).toEqual([]);
  }, 60_000);
});
