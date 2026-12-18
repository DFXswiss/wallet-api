import fixture from './fixtures/spark-renewal-vectors.json';
import {
  MAX_CONTEXT_LEAVES,
  PostgresLeafStore,
  RENEW_DECREMENT_MIN_TIMELOCK,
  RENEW_NODE_TIMELOCK,
  frostLeafIds,
  parentNodeId,
  rawTransaction,
  renewContext,
  renewKind,
  renewLeaf,
} from '../../../src/sync/spark/sign-context';
import { RecordingDb } from '../support/fakes';
import { storedFromRaw, storedTx } from './sign-context.fixtures';

/**
 * The renewal context (docs/spark-spike.md, 6.6): what the sync service hands the device with the `signFrost` of a
 * renewal, from the wallet's own leaves as SDK 0.28.3 stores them. The vectors are those of the device
 * (`spark-renewal-vectors.json` of `@dfx.swiss/wallet` at 05330e92, copied unchanged): leaves and parents made by the
 * SDK crate at tag 0.28.3, with the arm `RenewalArm::for_leaf` picked for each.
 */

type Vector = (typeof fixture.vectors)[number];

const PARENT = 'parent-1';

/** The stored `TreeNode` of a vector's leaf, as SDK 0.28.3 keeps it in `brz_tree_leaves.data`. */
function storedLeaf(vector: Vector, id = 'leaf-r', change: Record<string, unknown> = {}) {
  return {
    id,
    tree_id: 'tree',
    value: vector.value,
    parent_node_id: PARENT,
    node_tx: storedFromRaw(vector.nodeTx),
    refund_tx: storedTx(vector.value, vector.refundSequence),
    direct_tx: vector.directTx === null ? null : storedFromRaw(vector.directTx),
    verifying_public_key: vector.verifyingKey,
    status: vector.returned ? 'Returned' : 'Available',
    ...change,
  };
}

/** The stored parent of a vector's leaf. */
function storedParent(vector: Vector, id = PARENT) {
  return { id, tree_id: 'tree', value: vector.value, node_tx: storedFromRaw(vector.parentNodeTx), status: 'Splitted' };
}

/** The entry the device reads for a vector's leaf (`decodeWalletSparkRenewContext`). */
function expectedLeaf(vector: Vector, leafId = 'leaf-r') {
  return {
    leafId,
    nodeTx: vector.nodeTx,
    ...(vector.directTx === null ? {} : { directTx: vector.directTx }),
    refundSequence: vector.refundSequence,
    verifyingKey: vector.verifyingKey,
    kind: vector.kind,
    ...(vector.buildsOnParent ? { parentNodeTx: vector.parentNodeTx } : {}),
  };
}

const ARMS: Record<string, string> = {
  Refund: 'refund',
  Node: 'node',
  ZeroTimelock: 'zero',
  DecrementRefund: 'decrement',
};

describe('the stored form of the vectors', () => {
  it.each(fixture.vectors.map((vector) => [vector.name, vector] as const))(
    'writes the stored transactions of %s back as the raw bytes of the SDK',
    (_name, vector) => {
      expect(rawTransaction(storedFromRaw(vector.nodeTx))?.toString('hex')).toBe(vector.nodeTx);
      expect(rawTransaction(storedFromRaw(vector.parentNodeTx))?.toString('hex')).toBe(vector.parentNodeTx);
    },
  );
});

describe('renewKind', () => {
  it.each(fixture.vectors.map((vector) => [vector.name, vector] as const))(
    'picks the arm of the SDK for %s',
    (_name, vector) => {
      expect(renewKind(storedLeaf(vector))).toBe(ARMS[vector.arm]);
      expect(ARMS[vector.arm]).toBe(vector.kind);
    },
  );

  it('reads each timelock as the low 16 bits of its sequence, as the SDK does', () => {
    const at = (node: number, refund: number, status = 'Available') => ({
      node_tx: storedTx(1, node),
      refund_tx: storedTx(1, refund),
      status,
    });
    // The Spark flag (bit 30) and any other high bit do not count.
    expect(renewKind(at((1 << 30) | 0, 2000))).toBe('zero');
    expect(renewKind(at((1 << 30) | RENEW_NODE_TIMELOCK, 2000))).toBe('node');
    expect(renewKind(at(0x10000 | (RENEW_NODE_TIMELOCK + 1), 2000))).toBe('refund');
    expect(renewKind(at(1, 2000))).toBe('node');
    expect(renewKind(at(2000, 0))).toBe('refund');
    // The decrement: a returned leaf whose refund timelock is above the threshold, whatever the node transaction.
    expect(renewKind(at(0, (1 << 30) | (RENEW_DECREMENT_MIN_TIMELOCK + 1), 'Returned'))).toBe('decrement');
    expect(renewKind(at(0, RENEW_DECREMENT_MIN_TIMELOCK, 'Returned'))).toBe('zero');
    expect(renewKind(at(2000, 0x10000 | RENEW_DECREMENT_MIN_TIMELOCK, 'Returned'))).toBe('refund');
    // Only the status `Returned`, in the SDK's spelling.
    for (const status of ['Available', 'returned', 'RETURNED', 'TransferLocked', undefined]) {
      expect(renewKind(at(2000, 2000, status as string))).toBe('refund');
    }
    expect(RENEW_NODE_TIMELOCK).toBe(100);
    expect(RENEW_DECREMENT_MIN_TIMELOCK).toBe(300);
  });

  it.each<[string, unknown]>([
    ['no node', undefined],
    ['a node without a refund transaction', { node_tx: storedTx(1, 2000), refund_tx: null }],
    ['a node transaction without an input', { node_tx: { ...storedTx(1), input: [] }, refund_tx: storedTx(1, 2000) }],
    ['a sequence that is no 32-bit number', { node_tx: storedTx(1, -1), refund_tx: storedTx(1, 2000) }],
    ['a refund sequence as text', { node_tx: storedTx(1, 2000), refund_tx: storedTx(1, '2000' as never) }],
  ])('picks no kind for %s', (_label, node) => {
    expect(renewKind(node)).toBeUndefined();
  });
});

describe('renewLeaf and renewContext', () => {
  it.each(fixture.vectors.map((vector) => [vector.name, vector] as const))(
    'hands over the leaf of %s field for field as the device reads it',
    (_name, vector) => {
      const leaf = renewLeaf('leaf-r', storedLeaf(vector), storedParent(vector));
      expect(leaf).toEqual(expectedLeaf(vector));
      // Exactly the fields of the device's decoder: `parentNodeTx` only for the kinds that build on the parent.
      expect(Object.keys(leaf ?? {}).sort()).toEqual(Object.keys(expectedLeaf(vector)).sort());
    },
  );

  it('needs the parent only for the kinds that build on it, and then exactly the parent the leaf names', () => {
    for (const vector of fixture.vectors) {
      const withoutParent = renewLeaf('leaf-r', storedLeaf(vector), undefined);
      const otherParent = renewLeaf('leaf-r', storedLeaf(vector), storedParent(vector, 'parent-2'));
      const noParentId = renewLeaf(
        'leaf-r',
        storedLeaf(vector, 'leaf-r', { parent_node_id: null }),
        storedParent(vector),
      );
      const brokenParent = renewLeaf('leaf-r', storedLeaf(vector), { ...storedParent(vector), node_tx: { input: [] } });
      if (vector.buildsOnParent) {
        expect([vector.name, withoutParent, otherParent, noParentId, brokenParent]).toEqual([
          vector.name,
          undefined,
          undefined,
          undefined,
          undefined,
        ]);
      } else {
        expect([vector.name, withoutParent, otherParent, noParentId, brokenParent]).toEqual([
          vector.name,
          ...[1, 2, 3, 4].map(() => expectedLeaf(vector)),
        ]);
      }
    }
  });

  it('hands over no entry for a leaf that has no entry of a sign context', () => {
    const vector = fixture.vectors[0];
    expect(renewLeaf('leaf-r', storedLeaf(vector, 'leaf-other'), storedParent(vector))).toBeUndefined();
    expect(
      renewLeaf('leaf-r', storedLeaf(vector, 'leaf-r', { verifying_public_key: 'x' }), storedParent(vector)),
    ).toBeUndefined();
    expect(
      renewLeaf('leaf-r', storedLeaf(vector, 'leaf-r', { refund_tx: null }), storedParent(vector)),
    ).toBeUndefined();
  });

  it('names exactly the leaves asked for, each once, in their order, with the purpose renew', () => {
    const refund = fixture.vectors.find((vector) => vector.kind === 'refund') as Vector;
    const node = fixture.vectors.find((vector) => vector.kind === 'node') as Vector;
    const zero = fixture.vectors.find((vector) => vector.kind === 'zero') as Vector;
    const nodes = new Map<string, unknown>([
      ['a', storedLeaf(refund, 'a')],
      ['b', storedLeaf(zero, 'b')],
      ['c', storedLeaf(node, 'c')],
    ]);
    const parents = new Map<string, unknown>([
      ['a', storedParent(refund)],
      ['c', storedParent(node)],
    ]);
    const context = renewContext(['c', 'b', 'a'], nodes, parents);
    expect(context).toEqual({
      purpose: 'renew',
      leaves: [expectedLeaf(node, 'c'), expectedLeaf(zero, 'b'), expectedLeaf(refund, 'a')],
    });
    expect(Object.keys(context ?? {}).sort()).toEqual(['leaves', 'purpose']);
    expect(renewContext([], nodes, parents)).toBeUndefined();
    expect(renewContext(['a', 'b', 'a'], nodes, parents)).toBeUndefined();
    expect(renewContext(['a', 'missing'], nodes, parents)).toBeUndefined();
    expect(renewContext(['a', 'c'], nodes, new Map([['a', storedParent(refund)]]))).toBeUndefined();
  });

  it('hands over a context for as many leaves as a sign request covers, and none for one more', () => {
    const zero = fixture.vectors.find((vector) => vector.kind === 'zero') as Vector;
    const ids = Array.from({ length: MAX_CONTEXT_LEAVES + 1 }, (_, index) => `leaf-${index}`);
    const nodes = new Map<string, unknown>(ids.map((id) => [id, storedLeaf(zero, id)]));
    expect(renewContext(ids.slice(0, MAX_CONTEXT_LEAVES), nodes, new Map())?.leaves).toHaveLength(48);
    expect(renewContext(ids, nodes, new Map())).toBeUndefined();
  });

  it('reads the parent id of a stored node only as a non-empty string', () => {
    expect(parentNodeId({ parent_node_id: 'p' })).toBe('p');
    for (const node of [{ parent_node_id: '' }, { parent_node_id: 1 }, {}, null, 'p']) {
      expect(parentNodeId(node)).toBeUndefined();
    }
  });
});

describe('frostLeafIds', () => {
  const job = (id: unknown) => ({ derivation: { type: 'signingLeaf', leafId: { id } }, sighash: [1] });

  it('reads the leaf of every FROST job, each once, in the order they first appear', () => {
    expect(frostLeafIds([job('b'), job('a'), job('b'), job('c')])).toEqual(['b', 'a', 'c']);
  });

  it.each<[string, unknown]>([
    ['no list', { 0: job('a') }],
    ['an empty list', []],
    ['a job without a derivation', [job('a'), { sighash: [1] }]],
    ['a job whose leaf id is no text', [job(1)]],
    ['a job with an empty leaf id', [job('')]],
    ['a job that is no object', ['x']],
  ])('reads no leaves from %s', (_label, jobs) => {
    expect(frostLeafIds(jobs)).toBeUndefined();
  });
});

describe('PostgresLeafStore.parents', () => {
  it("reads the stored parents of the wallet's own tenant and keeps only the parent each leaf names", async () => {
    const identity = `02${'ab'.repeat(32)}`;
    const db = new RecordingDb(() => [
      { leaf_id: 'a', id: 'pa', data: { id: 'pa' } },
      { leaf_id: 'a', id: 'grand', data: { id: 'grand' } },
      { leaf_id: 'b', id: 'other', data: { id: 'other' } },
    ]);
    const parents = await new PostgresLeafStore(db).parents(identity, [
      { leafId: 'a', parentId: 'pa' },
      { leafId: 'b', parentId: 'pb' },
    ]);
    expect([...parents]).toEqual([['a', { id: 'pa' }]]);
    expect(db.calls).toEqual([
      {
        sql: `SELECT "leaf_id", "id", "data" FROM "brz_tree_ancestors" WHERE "user_id" = $1 AND "leaf_id" = ANY($2::text[])`,
        params: [Buffer.from(identity, 'hex'), ['a', 'b']],
      },
    ]);
  });
});
