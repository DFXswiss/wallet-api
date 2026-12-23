import type { Queryable } from '../../../src/sync/database';
import {
  SignBridge,
  SignJob,
  SignRefusedError,
  SignRequestStore,
  SignTimeoutError,
  proxySigners,
} from '../../../src/sync/spark/sign-bridge';
import { decodeSparkValue, encodeSparkValue } from '../../../src/sync/spark/spark-codec';
import {
  SPARK_LEAF_KEY_RETENTION_DAYS,
  SparkLeafKeyStore,
  StoredLeafKeys,
  decodeLeafKey,
  encodeLeafKey,
  isLeafPublicKey,
  isStorableLeafId,
} from '../../../src/sync/spark/spark-leaf-key-store';
import { MemoryLogger } from '../support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000000000a2';
// The Spark identity (`m/8797555'/1'/0'`) of the test mnemonic `abandon … about`, and of another key.
const IDENTITY = '0281363910b0dc0015a4a25e758da30f0e28388ea5252c0e3713936f2d4ef7d3d5';
const OTHER_IDENTITY = `03${'11'.repeat(32)}`;
const JOB: SignJob = { job: 'claim', jobRef: null };
const LEAF = '019b4a7e-1c2d-7e3f-8a9b-0c1d2e3f4a5b';
/**
 * What SDK 0.28.3's own signer (`defaultExternalSigners(mnemonic, null, 'mainnet', 1)`, as the device runs it) answers
 * `getPublicKeyForLeaf({ id: LEAF })` with for the test mnemonic, measured with the SDK: `PublicKeyBytes`, `bytes` a
 * plain array of the compressed key.
 */
const LEAF_KEY_HEX = '03b78348176eebdbf202d25fccd8d59e7e8154a8af5579598bdaf3da0a28c0baa3';
const LEAF_KEY = { bytes: [...Buffer.from(LEAF_KEY_HEX, 'hex')] };
const OTHER_KEY = {
  bytes: [...Buffer.from('03384652ccdb8ab1aeea5ce85fff37d71388e77c0f797a1a6d4b0a5a3647cd9a14', 'hex')],
};

/**
 * `spark_leaf_key` in memory: the statements of `SparkLeafKeyStore` by their parameters, the value kept as `jsonb`
 * keeps it (parsed JSON). `failReads` and `failWrites` make the statements throw, as a lost connection would.
 */
class LeafKeyTable implements Queryable {
  readonly rows = new Map<string, unknown>();
  readonly statements: string[] = [];
  failReads = false;
  failWrites = false;

  async query<R>(sql: string, params: readonly unknown[] = []): Promise<R[]> {
    const key = params.slice(0, 3).join('|');
    if (sql.includes('SELECT')) {
      this.statements.push('read');
      if (this.failReads) {
        throw new Error('connection terminated');
      }
      return (this.rows.has(key) ? [{ public_key: this.rows.get(key) }] : []) as R[];
    }
    if (sql.includes('INSERT')) {
      this.statements.push('write');
      if (this.failWrites) {
        throw new Error('connection terminated');
      }
      this.rows.set(key, JSON.parse(params[3] as string));
      return [];
    }
    this.statements.push('purge');
    return [];
  }

  /** Puts a value into the row of a leaf as it would be stored, bypassing the checks of the writer. */
  put(account: string, identity: string, leafId: string, value: unknown): void {
    this.rows.set(`${account}|${identity}|${leafId}`, value);
  }
}

function setup(answer: () => Promise<unknown> = async () => LEAF_KEY) {
  const table = new LeafKeyTable();
  const log = new MemoryLogger();
  const stored = new StoredLeafKeys(new SparkLeafKeyStore(table), log);
  const bridge = { call: jest.fn(async (..._args: unknown[]) => answer()) };
  /** The proxy signers of one instance of the wallet; a second call is a restart or a reopen. */
  const instance = (account = ACCOUNT, identity = IDENTITY) =>
    proxySigners(bridge as unknown as SignBridge, account, identity, () => JOB, undefined, undefined, Date.now, stored)
      .spark.getPublicKeyForLeaf as (leaf: unknown) => Promise<unknown>;
  const deviceCalls = () => bridge.call.mock.calls.filter((call) => call[3] === 'getPublicKeyForLeaf').length;
  return { table, log, bridge, instance, deviceCalls };
}

describe('the stored leaf keys of the proxy signers', () => {
  it('answers a known leaf after a restart without a sign request', async () => {
    const { table, instance, deviceCalls } = setup();
    await expect(instance()({ id: LEAF })).resolves.toEqual(LEAF_KEY);
    expect(deviceCalls()).toBe(1);
    expect(table.rows.get(`${ACCOUNT}|${IDENTITY}|${LEAF}`)).toEqual(LEAF_KEY);

    // A second instance: the sync service restarted, or the wallet was closed and opened again.
    const restarted = instance();
    const key = await restarted({ id: LEAF });
    expect(key).toStrictEqual(LEAF_KEY);
    expect(Array.isArray((key as { bytes: unknown }).bytes)).toBe(true);
    // The table is read once; after that the map of the instance answers.
    await expect(restarted({ id: LEAF })).resolves.toStrictEqual(LEAF_KEY);
    expect(deviceCalls()).toBe(1);
    expect(table.statements).toEqual(['read', 'write', 'read']);
  });

  it('asks the device once for an unknown leaf, exactly as before, and then stores the answer', async () => {
    const { table, bridge, instance, deviceCalls } = setup();
    const leafKey = instance();
    await leafKey({ id: LEAF });
    await leafKey({ id: LEAF });
    expect(deviceCalls()).toBe(1);
    expect(bridge.call).toHaveBeenCalledWith(ACCOUNT, JOB, 'spark', 'getPublicKeyForLeaf', [{ id: LEAF }]);
    expect(table.statements).toEqual(['read', 'write']);
    expect([...table.rows.keys()]).toEqual([`${ACCOUNT}|${IDENTITY}|${LEAF}`]);
  });

  it('never serves a key to another account, or to the account after its identity key changed', async () => {
    const { table, bridge, instance, deviceCalls } = setup();
    await instance()({ id: LEAF });
    bridge.call.mockImplementation(async () => OTHER_KEY);
    await expect(instance(OTHER_ACCOUNT)({ id: LEAF })).resolves.toEqual(OTHER_KEY);
    await expect(instance(ACCOUNT, OTHER_IDENTITY)({ id: LEAF })).resolves.toEqual(OTHER_KEY);
    expect(deviceCalls()).toBe(3);
    expect(bridge.call.mock.calls.map((call) => call[0])).toEqual([ACCOUNT, OTHER_ACCOUNT, ACCOUNT]);
    // Each scope keeps its own row, and the first one is unchanged.
    expect(table.rows.get(`${ACCOUNT}|${IDENTITY}|${LEAF}`)).toEqual(LEAF_KEY);
    expect(table.rows.get(`${OTHER_ACCOUNT}|${IDENTITY}|${LEAF}`)).toEqual(OTHER_KEY);
    expect(table.rows.get(`${ACCOUNT}|${OTHER_IDENTITY}|${LEAF}`)).toEqual(OTHER_KEY);
    await expect(instance()({ id: LEAF })).resolves.toEqual(LEAF_KEY);
    expect(deviceCalls()).toBe(3);
  });

  it.each([
    ['no object', 'key'],
    ['null', null],
    ['a key without bytes', { key: LEAF_KEY.bytes }],
    ['an extra key', { ...LEAF_KEY, id: LEAF }],
    ['bytes as text', { bytes: LEAF_KEY_HEX }],
    ['too few bytes', { bytes: LEAF_KEY.bytes.slice(1) }],
    ['a byte out of range', { bytes: [...LEAF_KEY.bytes.slice(0, 32), 256] }],
    ['an uncompressed prefix', { bytes: [4, ...LEAF_KEY.bytes.slice(1)] }],
    ['no point of the curve', { bytes: [2, ...new Array<number>(32).fill(255)] }],
    ['malformed $bytes', { bytes: { $bytes: 'zz' } }],
    ['an array', [LEAF_KEY]],
  ])('asks the device when the stored value is %s, and replaces it with the answer', async (_name, value) => {
    const { table, log, instance, deviceCalls } = setup();
    table.put(ACCOUNT, IDENTITY, LEAF, value);
    await expect(instance()({ id: LEAF })).resolves.toEqual(LEAF_KEY);
    expect(deviceCalls()).toBe(1);
    expect(log.messages('warn')).toEqual(['spark leaf key malformed']);
    expect(log.entries[0].fields).toEqual({ account: ACCOUNT });
    expect(table.rows.get(`${ACCOUNT}|${IDENTITY}|${LEAF}`)).toEqual(LEAF_KEY);
  });

  it('carries on with the device when the table cannot be read or written', async () => {
    const { table, log, instance, deviceCalls } = setup();
    table.failReads = true;
    await expect(instance()({ id: LEAF })).resolves.toEqual(LEAF_KEY);
    expect(log.messages('warn')).toEqual(['spark leaf key not read']);
    expect(log.entries[0].fields).toEqual({ account: ACCOUNT, error: expect.any(Error) });
    // The read failed, the write did not: the answer is stored.
    expect(table.rows.size).toBe(1);

    table.rows.clear();
    table.failReads = false;
    table.failWrites = true;
    await expect(instance()({ id: LEAF })).resolves.toEqual(LEAF_KEY);
    expect(log.messages('warn')).toEqual(['spark leaf key not read', 'spark leaf key not stored']);
    expect(table.rows.size).toBe(0);
    // Nothing was stored, so the next instance asks the device again.
    table.failWrites = false;
    await expect(instance()({ id: LEAF })).resolves.toEqual(LEAF_KEY);
    expect(deviceCalls()).toBe(3);
  });

  it('stores no refusal, no timeout and no answer that is no leaf public key', async () => {
    const refused = setup(async () => {
      throw new SignRefusedError('policy');
    });
    await expect(refused.instance()({ id: LEAF })).rejects.toBeInstanceOf(SignRefusedError);
    const timedOut = setup(async () => {
      throw new SignTimeoutError();
    });
    await expect(timedOut.instance()({ id: LEAF })).rejects.toBeInstanceOf(SignTimeoutError);
    const odd = setup(async () => ({ bytes: [1] }));
    // The answer goes to the SDK as before; it is only not stored.
    await expect(odd.instance()({ id: LEAF })).resolves.toEqual({ bytes: [1] });
    for (const { table, log } of [refused, timedOut, odd]) {
      expect(table.statements).toEqual(['read']);
      expect(table.rows.size).toBe(0);
      expect(log.entries).toEqual([]);
    }
  });

  it('keeps a leaf id it cannot store only in the map, as before', async () => {
    const { table, instance, deviceCalls } = setup();
    const leafKey = instance();
    for (const id of [undefined, 7, '', 'x'.repeat(129)]) {
      await leafKey({ id });
      await leafKey({ id });
    }
    expect(deviceCalls()).toBe(4);
    expect(table.statements).toEqual([]);
    expect(isStorableLeafId('x'.repeat(128))).toBe(true);
  });

  it('touches the table for leaf keys only', async () => {
    const { table, bridge } = setup();
    const signers = proxySigners(
      bridge as unknown as SignBridge,
      ACCOUNT,
      IDENTITY,
      () => JOB,
      undefined,
      undefined,
      Date.now,
      new StoredLeafKeys(new SparkLeafKeyStore(table), new MemoryLogger()),
    );
    await (signers.spark.prepareLightningReceive as (...args: unknown[]) => Promise<unknown>)({ amount: 1 });
    await (signers.breez.encryptEcies as (...args: unknown[]) => Promise<unknown>)([1], "1'/0");
    await (signers.spark.getIdentityPublicKey as () => Promise<unknown>)();
    expect(table.statements).toEqual([]);
  });

  it('purges the rows past their retention', async () => {
    const table = new LeafKeyTable();
    const query = jest.spyOn(table, 'query');
    await new SparkLeafKeyStore(table).purge();
    expect(query).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM "spark_leaf_key"'), [
      SPARK_LEAF_KEY_RETENTION_DAYS,
    ]);
    expect(table.statements).toEqual(['purge']);
  });
});

describe('the stored form of a leaf key', () => {
  /** What `SignBridge.call` returns for an answer `wire` the device wrote (its decoding of `spark_sign_request.answer`). */
  async function freshAnswer(wire: unknown): Promise<unknown> {
    const store = {
      insert: jest.fn(async () => 'id-1'),
      read: jest.fn(async () => ({ status: 'answered', answer: wire })),
    };
    const bridge = new SignBridge(store as unknown as SignRequestStore, {
      signTimeoutMs: 1000,
      loginSignTimeoutMs: 1000,
    });
    return bridge.call(ACCOUNT, JOB, 'spark', 'getPublicKeyForLeaf', [{ id: LEAF }]);
  }

  // The device writes `encodeSparkJson` of the SDK's answer: `bytes` as a plain array (SDK 0.28.3), or as `$bytes` if
  // a signer ever answered a `Uint8Array`. Both must come back from the table as exactly the value and type of a fresh
  // answer; the table keeps `jsonb`, so the value goes through JSON text on the way.
  it.each([
    ['bytes as an array', { bytes: LEAF_KEY.bytes }, Array],
    ['bytes as $bytes', { bytes: { $bytes: LEAF_KEY_HEX } }, Uint8Array],
  ])('gives the SDK the value and type of a fresh answer for %s', async (_name, wire, type) => {
    const fresh = await freshAnswer(wire);
    const stored = JSON.parse(JSON.stringify(encodeLeafKey(fresh)));
    expect(stored).toEqual(wire);
    const reused = decodeLeafKey(stored);
    expect(reused).toStrictEqual(fresh);
    expect((reused as { bytes: unknown }).bytes).toBeInstanceOf(type);
    expect(Object.getPrototypeOf(reused)).toBe(Object.getPrototypeOf(fresh));
    expect(reused).toStrictEqual(decodeSparkValue(encodeSparkValue(fresh)));
  });

  it('takes only a compressed point of secp256k1 in the form of PublicKeyBytes', () => {
    expect(isLeafPublicKey(LEAF_KEY)).toBe(true);
    expect(isLeafPublicKey({ bytes: Uint8Array.from(LEAF_KEY.bytes) })).toBe(true);
    expect(isLeafPublicKey(undefined)).toBe(false);
    expect(isLeafPublicKey(Object.assign(Object.create(null), LEAF_KEY))).toBe(false);
    expect(isLeafPublicKey({ bytes: Buffer.from(LEAF_KEY.bytes) })).toBe(true);
    expect(isLeafPublicKey({ bytes: { length: 33 } })).toBe(false);
    expect(encodeLeafKey({ bytes: [2] })).toBeUndefined();
    expect(decodeLeafKey({ bytes: { $bigint: '1' } })).toBeUndefined();
  });
});
