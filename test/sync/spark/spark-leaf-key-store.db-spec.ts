import { Pool } from 'pg';
import { DataSource } from 'typeorm';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { SyncDatabase } from '../../../src/sync/database';
import { SignBridge, SignJob, proxySigners } from '../../../src/sync/spark/sign-bridge';
import {
  SPARK_LEAF_KEY_RETENTION_DAYS,
  SparkLeafKeyStore,
  StoredLeafKeys,
} from '../../../src/sync/spark/spark-leaf-key-store';
import { MemoryLogger } from '../support/fakes';
import { freshSchema, testDatabaseUrl } from '../support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000b2';
const IDENTITY = '0281363910b0dc0015a4a25e758da30f0e28388ea5252c0e3713936f2d4ef7d3d5';
const OTHER_IDENTITY = `03${'11'.repeat(32)}`;
const LEAF = '019b4a7e-1c2d-7e3f-8a9b-0c1d2e3f4a5b';
const JOB: SignJob = { job: 'claim', jobRef: null };
// SDK 0.28.3's answer for LEAF and the test mnemonic (see sign-bridge-leaf-keys.spec.ts).
const LEAF_KEY = {
  bytes: [...Buffer.from('03b78348176eebdbf202d25fccd8d59e7e8154a8af5579598bdaf3da0a28c0baa3', 'hex')],
};
const OTHER_KEY = {
  bytes: [...Buffer.from('03384652ccdb8ab1aeea5ce85fff37d71388e77c0f797a1a6d4b0a5a3647cd9a14', 'hex')],
};

/**
 * `spark_leaf_key` (migration 1799450000000-SparkLeafKey) as the sync service reads and writes it, run as
 * `wallet_sync`: its grants are enough for read, write, replace and purge, and the proxy signers of a new instance
 * answer a stored leaf without a sign request.
 */
describe('SparkLeafKeyStore as wallet_sync', () => {
  let owner: DataSource;
  let db: SyncDatabase;
  let store: SparkLeafKeyStore;

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1), ($2)', [ACCOUNT, OTHER]);
    db = new SyncDatabase(new Pool({ connectionString: testDatabaseUrl(), max: 1 }));
    await db.query(`SET ROLE "${SYNC_ROLE}"`);
    store = new SparkLeafKeyStore(db);
  });

  afterAll(async () => {
    await db?.close();
    await owner?.destroy();
  });

  afterEach(async () => {
    await owner.query('DELETE FROM spark_leaf_key');
  });

  it('writes, reads and replaces the key of a leaf, by account, identity and leaf id', async () => {
    expect(await store.read(ACCOUNT, IDENTITY, LEAF)).toBeUndefined();
    await store.write(ACCOUNT, IDENTITY, LEAF, LEAF_KEY);
    expect(await store.read(ACCOUNT, IDENTITY, LEAF)).toEqual(LEAF_KEY);
    expect(await store.read(OTHER, IDENTITY, LEAF)).toBeUndefined();
    expect(await store.read(ACCOUNT, OTHER_IDENTITY, LEAF)).toBeUndefined();
    expect(await store.read(ACCOUNT, IDENTITY, 'other-leaf')).toBeUndefined();
    // A second write replaces the value and renews its time.
    await owner.query(`UPDATE spark_leaf_key SET stored_at = now() - interval '2 days'`);
    await store.write(ACCOUNT, IDENTITY, LEAF, OTHER_KEY);
    expect(await store.read(ACCOUNT, IDENTITY, LEAF)).toEqual(OTHER_KEY);
    expect(await owner.query(`SELECT stored_at > now() - interval '1 minute' AS fresh FROM spark_leaf_key`)).toEqual([
      { fresh: true },
    ]);
  });

  it(`purges only the rows stored more than ${SPARK_LEAF_KEY_RETENTION_DAYS} days ago`, async () => {
    await store.write(ACCOUNT, IDENTITY, 'old', LEAF_KEY);
    await store.write(ACCOUNT, IDENTITY, 'recent', LEAF_KEY);
    await owner.query(
      `UPDATE spark_leaf_key SET stored_at = now() - make_interval(days => $1, secs => 1)
      WHERE leaf_id = 'old'`,
      [SPARK_LEAF_KEY_RETENTION_DAYS],
    );
    await owner.query(
      `UPDATE spark_leaf_key SET stored_at = now() - make_interval(days => $1, secs => -60)
      WHERE leaf_id = 'recent'`,
      [SPARK_LEAF_KEY_RETENTION_DAYS],
    );
    await store.purge();
    expect(await owner.query(`SELECT leaf_id FROM spark_leaf_key`)).toEqual([{ leaf_id: 'recent' }]);
  });

  it('answers a known leaf in a new instance of the proxy signers without a sign request, scoped as stored', async () => {
    const bridge = { call: jest.fn(async (..._args: unknown[]) => LEAF_KEY) };
    const log = new MemoryLogger();
    const stored = new StoredLeafKeys(store, log);
    const leafKey = (account: string, identity: string) =>
      proxySigners(
        bridge as unknown as SignBridge,
        account,
        identity,
        () => JOB,
        undefined,
        undefined,
        Date.now,
        stored,
      ).spark.getPublicKeyForLeaf as (leaf: { id: string }) => Promise<unknown>;

    await expect(leafKey(ACCOUNT, IDENTITY)({ id: LEAF })).resolves.toEqual(LEAF_KEY);
    expect(bridge.call).toHaveBeenCalledTimes(1);
    // The restart: a new instance, the same table.
    await expect(leafKey(ACCOUNT, IDENTITY)({ id: LEAF })).resolves.toStrictEqual(LEAF_KEY);
    expect(bridge.call).toHaveBeenCalledTimes(1);
    // Another account, and the account with another identity key, are asked on the device.
    bridge.call.mockImplementation(async () => OTHER_KEY);
    await expect(leafKey(OTHER, IDENTITY)({ id: LEAF })).resolves.toEqual(OTHER_KEY);
    await expect(leafKey(ACCOUNT, OTHER_IDENTITY)({ id: LEAF })).resolves.toEqual(OTHER_KEY);
    expect(bridge.call).toHaveBeenCalledTimes(3);
    expect(
      await owner.query(
        `SELECT wallet_account_id AS account, identity_public_key AS identity, public_key AS key
         FROM spark_leaf_key ORDER BY wallet_account_id, identity_public_key`,
      ),
    ).toEqual([
      { account: ACCOUNT, identity: IDENTITY, key: LEAF_KEY },
      { account: ACCOUNT, identity: OTHER_IDENTITY, key: OTHER_KEY },
      { account: OTHER, identity: IDENTITY, key: OTHER_KEY },
    ]);
    expect(log.entries).toEqual([]);
  });
});
