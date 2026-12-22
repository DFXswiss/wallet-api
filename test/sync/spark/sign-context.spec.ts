import { createHash } from 'node:crypto';
import {
  MAX_CONTEXT_LEAVES,
  MAX_CONTEXT_TX_BYTES,
  PostgresLeafStore,
  SIGN_CONTEXT_REFUSAL,
  SWAP_MAX_SATS,
  claimContext,
  claimLeafIds,
  leafContext,
  minimalSwapLeaves,
  rawTransaction,
  signLeaf,
  swapRefusal,
  transferLeafIds,
} from '../../../src/sync/spark/sign-context';
import { MAX_SIGN_LEAVES } from '../../../src/sync/spark/sign-bridge';
import { RecordingDb } from '../support/fakes';
import {
  PARENT_TXID,
  REFUND_SEQUENCE,
  TAPROOT_SCRIPT,
  VERIFYING_KEY,
  contextLeaf,
  rawTx,
  requestLeaf,
  storedNode,
  storedTx,
} from './sign-context.fixtures';

/**
 * The sign context (docs/spark-spike.md, 6.3): what the sync service hands a device with a request to sign for
 * leaves. The device's decoder (`decodeWalletSparkSignContext` of `@dfx.swiss/core`) reads it strictly, so every
 * field is pinned here in the form that decoder takes.
 */

/** A transaction of bitcoin's test vectors, as `bitcoin` 0.32 writes it to JSON, and its raw bytes. */
const SEGWIT = {
  json: {
    version: 2,
    lock_time: 17,
    input: [
      {
        previous_output: `${'11'.repeat(31)}22:4294967295`,
        script_sig: '0014aa',
        sequence: 4294967294,
        witness: ['3044', ''],
      },
      { previous_output: `${PARENT_TXID}:0`, script_sig: '', sequence: 0, witness: [] },
    ],
    output: [
      { value: 0, script_pubkey: '' },
      { value: 2_100_000_000_000_000, script_pubkey: TAPROOT_SCRIPT },
    ],
  },
  raw: [
    '02000000',
    '0001',
    '02',
    `22${'11'.repeat(31)}`,
    'ffffffff',
    '030014aa',
    'feffffff',
    `ab${'00'.repeat(31)}`,
    '00000000',
    '00',
    '00000000',
    '02',
    '0000000000000000',
    '00',
    '0040075af0750700',
    '22',
    TAPROOT_SCRIPT,
    '02',
    '023044',
    '00',
    '00',
    '11000000',
  ].join(''),
};

/** The transaction id of raw bytes without a witness, as it is displayed. */
function txid(rawHex: string): string {
  const once = createHash('sha256').update(Buffer.from(rawHex, 'hex')).digest();
  return Buffer.from(createHash('sha256').update(once).digest()).reverse().toString('hex');
}

describe('rawTransaction', () => {
  it('writes a stored transaction as its consensus bytes, field for field', () => {
    expect(rawTransaction(storedTx(1003))?.toString('hex')).toBe(rawTx(1003));
    expect(rawTransaction(storedTx(1003, REFUND_SEQUENCE))?.toString('hex')).toBe(rawTx(1003, REFUND_SEQUENCE));
    // Version 3, one input (the parent's output 1), one taproot output, lock time 0: 94 bytes.
    expect(rawTx(1003)).toHaveLength(2 * 94);
  });

  it('writes the witness with marker and flag when an input has one, and every number in its full range', () => {
    expect(rawTransaction(SEGWIT.json)?.toString('hex')).toBe(SEGWIT.raw);
  });

  it('spends the outpoint the stored text names: the id byte-reversed, as a transaction id is displayed', () => {
    const parent = rawTx(5000);
    const child = { ...storedTx(1), input: [{ ...storedTx(1).input[0], previous_output: `${txid(parent)}:0` }] };
    const raw = rawTransaction(child) as Buffer;
    // The 32 bytes after version and input count are the double SHA-256 of the parent, in hash order.
    const once = createHash('sha256').update(Buffer.from(parent, 'hex')).digest();
    expect(raw.subarray(5, 37)).toEqual(createHash('sha256').update(once).digest());
  });

  it('writes a negative version and a script of 253 bytes and more', () => {
    const script = 'ab'.repeat(253);
    const tx = { ...storedTx(1), version: -1, output: [{ value: 1, script_pubkey: script }] };
    const raw = (rawTransaction(tx) as Buffer).toString('hex');
    expect(raw.startsWith('ffffffff')).toBe(true);
    expect(raw).toContain(`0100000000000000fdfd00${script}`);
  });

  const input = storedTx(1).input[0];
  const output = storedTx(1).output[0];
  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['null', null],
    ['text', rawTx(1)],
    ['a list', [storedTx(1)]],
    ['no inputs', { ...storedTx(1), input: [] }],
    ['inputs that are no list', { ...storedTx(1), input: {} }],
    ['outputs that are no list', { ...storedTx(1), output: 'none' }],
    ['more inputs than a count of one byte', { ...storedTx(1), input: Array.from({ length: 0xfd }, () => input) }],
    ['more outputs than a count of one byte', { ...storedTx(1), output: Array.from({ length: 0xfd }, () => output) }],
    ['a version that is no integer', { ...storedTx(1), version: 3.5 }],
    ['a version as text', { ...storedTx(1), version: '3' }],
    ['a version beyond 32 bits', { ...storedTx(1), version: 2 ** 31 }],
    ['a lock time beyond 32 bits', { ...storedTx(1), lock_time: 2 ** 32 }],
    ['a negative lock time', { ...storedTx(1), lock_time: -1 }],
    ['no lock time', { ...storedTx(1), lock_time: undefined }],
    ['an input that is no object', { ...storedTx(1), input: ['x'] }],
    ['an outpoint that is no text', { ...storedTx(1), input: [{ ...input, previous_output: { txid: PARENT_TXID } }] }],
    ['an outpoint without an index', { ...storedTx(1), input: [{ ...input, previous_output: PARENT_TXID }] }],
    ['an outpoint with a third part', { ...storedTx(1), input: [{ ...input, previous_output: `${PARENT_TXID}:0:0` }] }],
    [
      'a transaction id in upper case',
      { ...storedTx(1), input: [{ ...input, previous_output: `${'AB'.repeat(32)}:0` }] },
    ],
    [
      'a transaction id of 31 bytes',
      { ...storedTx(1), input: [{ ...input, previous_output: `${'ab'.repeat(31)}:0` }] },
    ],
    ['an index with a sign', { ...storedTx(1), input: [{ ...input, previous_output: `${PARENT_TXID}:+1` }] }],
    ['an index with a leading zero', { ...storedTx(1), input: [{ ...input, previous_output: `${PARENT_TXID}:01` }] }],
    [
      'an index beyond 32 bits',
      { ...storedTx(1), input: [{ ...input, previous_output: `${PARENT_TXID}:4294967296` }] },
    ],
    ['an empty index', { ...storedTx(1), input: [{ ...input, previous_output: `${PARENT_TXID}:` }] }],
    ['a script that is no hex', { ...storedTx(1), input: [{ ...input, script_sig: 'zz' }] }],
    ['a script of bytes', { ...storedTx(1), input: [{ ...input, script_sig: [0] }] }],
    ['a sequence as text', { ...storedTx(1), input: [{ ...input, sequence: '0' }] }],
    ['a sequence beyond 32 bits', { ...storedTx(1), input: [{ ...input, sequence: 2 ** 32 }] }],
    ['no witness list', { ...storedTx(1), input: [{ ...input, witness: undefined }] }],
    ['a witness item that is no hex', { ...storedTx(1), input: [{ ...input, witness: ['0'] }] }],
    [
      'more witness items than a count of one byte',
      { ...storedTx(1), input: [{ ...input, witness: Array(0xfd).fill('') }] },
    ],
    ['an output that is no object', { ...storedTx(1), output: [7] }],
    ['an output script in upper case', { ...storedTx(1), output: [{ ...output, script_pubkey: 'AB' }] }],
    ['an output script of half a byte', { ...storedTx(1), output: [{ ...output, script_pubkey: 'abc' }] }],
    ['a value as text', { ...storedTx(1), output: [{ ...output, value: '1' }] }],
    ['a value that is no integer', { ...storedTx(1), output: [{ ...output, value: 1.5 }] }],
    ['a value beyond a safe integer', { ...storedTx(1), output: [{ ...output, value: 2 ** 53 }] }],
    ['a negative value', { ...storedTx(1), output: [{ ...output, value: -1 }] }],
    [
      'a script longer than a whole transaction may be',
      { ...storedTx(1), output: [{ ...output, script_pubkey: 'ab'.repeat(MAX_CONTEXT_TX_BYTES + 1) }] },
    ],
  ])('reads no transaction from %s', (_label, tx) => {
    expect(rawTransaction(tx)).toBeUndefined();
  });

  it('hands over no transaction longer than the device reads, and the longest one it does', () => {
    // 94 bytes with a script of 34: a script of n bytes makes 60 + n + 2 (its length takes three bytes from 253 on).
    const sized = (bytes: number) => ({
      ...storedTx(1),
      output: [{ value: 1, script_pubkey: 'ab'.repeat(bytes - 62) }],
    });
    expect(rawTransaction(sized(MAX_CONTEXT_TX_BYTES))).toHaveLength(MAX_CONTEXT_TX_BYTES);
    expect(rawTransaction(sized(MAX_CONTEXT_TX_BYTES + 1))).toBeUndefined();
    // The device's decoder takes at most 8192 hex characters per transaction.
    expect(2 * MAX_CONTEXT_TX_BYTES).toBe(8192);
  });
});

describe('signLeaf', () => {
  it('answers the entry of a leaf field for field as the device reads it, and the value of the leaf', () => {
    expect(signLeaf('leaf-a', storedNode('leaf-a', 1003))).toEqual({
      leaf: { leafId: 'leaf-a', nodeTx: rawTx(1003), refundSequence: REFUND_SEQUENCE, verifyingKey: VERIFYING_KEY },
      value: 1003,
    });
    expect(Object.keys(contextLeaf('leaf-a', 1003)).sort()).toEqual([
      'leafId',
      'nodeTx',
      'refundSequence',
      'verifyingKey',
    ]);
  });

  it('adds the direct transaction of a leaf that has one, and the sequence of the refund as it is', () => {
    const node = { ...storedNode('leaf-a', 1003), direct_tx: storedTx(1003, 7), refund_tx: storedTx(1003, 0xffffffff) };
    expect(signLeaf('leaf-a', node)?.leaf).toEqual({
      leafId: 'leaf-a',
      nodeTx: rawTx(1003),
      directTx: rawTx(1003, 7),
      refundSequence: 0xffffffff,
      verifyingKey: VERIFYING_KEY,
    });
  });

  it('reads a leaf without a direct transaction whether the field is null or absent', () => {
    const node: Record<string, unknown> = storedNode('leaf-a', 5);
    expect(signLeaf('leaf-a', node)?.leaf).toEqual(contextLeaf('leaf-a', 5));
    expect(signLeaf('leaf-a', { ...node, direct_tx: undefined })?.leaf).toEqual(contextLeaf('leaf-a', 5));
    delete node.direct_tx;
    expect(signLeaf('leaf-a', node)?.leaf).toEqual(contextLeaf('leaf-a', 5));
  });

  const node = storedNode('leaf-a', 1003);
  it.each<[string, unknown]>([
    ['no node', undefined],
    ['a node that is a list', [node]],
    ['the node of another leaf', { ...node, id: 'leaf-b' }],
    ['a node without an id', { ...node, id: undefined }],
    ['no node transaction', { ...node, node_tx: null }],
    ['an unreadable node transaction', { ...node, node_tx: { ...storedTx(1), version: 'x' } }],
    ['a node transaction without an output', { ...node, node_tx: { ...storedTx(1), output: [] } }],
    ['an unreadable direct transaction', { ...node, direct_tx: { input: [] } }],
    ['a direct transaction as text', { ...node, direct_tx: rawTx(1) }],
    ['no refund transaction', { ...node, refund_tx: null }],
    ['a refund transaction without inputs', { ...node, refund_tx: { ...storedTx(1), input: [] } }],
    ['a refund transaction whose inputs are no list', { ...node, refund_tx: { input: {} } }],
    ['a refund input that is no object', { ...node, refund_tx: { input: [7] } }],
    ['a refund sequence as text', { ...node, refund_tx: storedTx(1, '2000' as unknown as number) }],
    ['a refund sequence beyond 32 bits', { ...node, refund_tx: storedTx(1, 2 ** 32) }],
    ['a negative refund sequence', { ...node, refund_tx: storedTx(1, -1) }],
    ['no verifying key', { ...node, verifying_public_key: undefined }],
    ['a verifying key of bytes', { ...node, verifying_public_key: [...Buffer.from(VERIFYING_KEY, 'hex')] }],
    ['a verifying key in upper case', { ...node, verifying_public_key: VERIFYING_KEY.toUpperCase() }],
    ['an uncompressed verifying key', { ...node, verifying_public_key: `04${'cd'.repeat(64)}` }],
    ['a verifying key of 32 bytes', { ...node, verifying_public_key: 'cd'.repeat(32) }],
  ])('answers no entry for %s', (_label, stored) => {
    expect(signLeaf('leaf-a', stored)).toBeUndefined();
  });
});

describe('leafContext', () => {
  const nodes = new Map<string, unknown>([
    ['a', storedNode('a', 600)],
    ['b', storedNode('b', 500)],
    ['c', storedNode('c', 2)],
  ]);

  it.each(['send', 'swap', 'claim'] as const)(
    'names exactly the leaves asked for, each once, in their order (%s)',
    (purpose) => {
      expect(leafContext(purpose, ['b', 'a'], nodes)).toEqual({
        context: { purpose, leaves: [contextLeaf('b', 500), contextLeaf('a', 600)] },
        values: [500, 600],
      });
    },
  );

  it('has exactly the two keys of a context', () => {
    expect(Object.keys(leafContext('send', ['a'], nodes)?.context ?? {}).sort()).toEqual(['leaves', 'purpose']);
  });

  it.each<[string, string[]]>([
    ['no leaf', []],
    ['a leaf twice', ['a', 'b', 'a']],
    ['a leaf without a stored node', ['a', 'missing']],
  ])('hands over no context for %s', (_label, leafIds) => {
    expect(leafContext('send', leafIds, nodes)).toBeUndefined();
  });

  it('hands over a context for as many leaves as a sign request covers, and none for one more', () => {
    const ids = Array.from({ length: MAX_CONTEXT_LEAVES + 1 }, (_, index) => `leaf-${index}`);
    const many = new Map<string, unknown>(ids.map((id) => [id, storedNode(id, 1)]));
    expect(leafContext('send', ids.slice(0, MAX_CONTEXT_LEAVES), many)?.context.leaves).toHaveLength(
      MAX_CONTEXT_LEAVES,
    );
    expect(leafContext('send', ids, many)).toBeUndefined();
    expect(MAX_CONTEXT_LEAVES).toBe(48);
    expect(MAX_CONTEXT_LEAVES).toBe(MAX_SIGN_LEAVES);
  });

  it('hands over a claim context for as many leaves as a sign request covers, and none for one more', () => {
    const ids = Array.from({ length: MAX_CONTEXT_LEAVES + 1 }, (_, index) => `leaf-${index}`);
    const entries = new Map<string, unknown>(ids.map((id) => [id, contextLeaf(id, 1)]));
    expect(claimContext(ids.slice(0, MAX_CONTEXT_LEAVES), entries)?.leaves).toHaveLength(MAX_CONTEXT_LEAVES);
    expect(claimContext(ids, entries)).toBeUndefined();
  });

  // The device reads leaf ids of 1 to 128 characters only (`WALLET_SPARK_SIGN_MAX_ID_LENGTH`) and refuses a context
  // with a longer one as a whole: such a context is not handed over, so no device is asked in vain.
  it('hands over no context with a leaf id longer than the device reads, for its own leaves and for a claim', () => {
    const longest = 'l'.repeat(128);
    const tooLong = 'l'.repeat(129);
    const stored = new Map<string, unknown>([
      [longest, storedNode(longest, 5)],
      [tooLong, storedNode(tooLong, 5)],
    ]);
    expect(leafContext('send', [longest], stored)?.context.leaves).toEqual([contextLeaf(longest, 5)]);
    expect(leafContext('send', [tooLong], stored)).toBeUndefined();
    expect(signLeaf(tooLong, storedNode(tooLong, 5))).toBeUndefined();
    const entries = new Map<string, unknown>([
      [longest, contextLeaf(longest, 5)],
      [tooLong, contextLeaf(tooLong, 5)],
    ]);
    expect(claimContext([longest], entries)).toEqual({ purpose: 'claim', leaves: [contextLeaf(longest, 5)] });
    expect(claimContext([longest, tooLong], entries)).toBeUndefined();
  });

  it('hands over no context when one node is unreadable, also not for the other leaves', () => {
    const broken = new Map(nodes).set('b', { ...storedNode('b', 500), verifying_public_key: 'x' });
    expect(leafContext('swap', ['a', 'b'], broken)).toBeUndefined();
  });
});

describe('the leaves a request names', () => {
  it('reads the leaves of a prepareTransfer request by the id their signing key is derived from', () => {
    expect(transferLeafIds({ transferId: 't', leaves: [requestLeaf('a'), requestLeaf('b')] })).toEqual(['a', 'b']);
    expect(transferLeafIds({ leaves: [] })).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['a request without leaves', { transferId: 't' }],
    ['leaves that are no list', { leaves: { 0: requestLeaf('a') } }],
    ['a leaf that is no object', { leaves: ['a'] }],
    ['a leaf without a node id', { leaves: [{ signingKey: { derivedFrom: { id: 'a' } } }] }],
    ['a leaf without a signing key', { leaves: [{ nodeId: { id: 'a' } }] }],
    ['a signing key that is derived from nothing', { leaves: [{ nodeId: { id: 'a' }, signingKey: {} }] }],
    [
      'a signing key derived from another leaf',
      { leaves: [{ nodeId: { id: 'a' }, signingKey: { derivedFrom: { id: 'b' } } }] },
    ],
    ['an id that is no text', { leaves: [{ nodeId: { id: 7 }, signingKey: { derivedFrom: { id: 7 } } }] }],
    ['an empty id', { leaves: [{ nodeId: { id: '' }, signingKey: { derivedFrom: { id: '' } } }] }],
  ])('reads no leaves of a prepareTransfer request with %s', (_label, request) => {
    expect(transferLeafIds(request)).toBeUndefined();
  });

  it('reads the leaves of a prepareClaim request by their node id', () => {
    expect(claimLeafIds({ transferId: 't', leaves: [{ nodeId: { id: 'a' } }, requestLeaf('b')] })).toEqual(['a', 'b']);
    expect(claimLeafIds({ leaves: [] })).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['nothing', null],
    ['leaves that are no list', { leaves: 'a' }],
    ['a leaf that is no object', { leaves: [null] }],
    ['a leaf without a node id', { leaves: [{ id: 'a' }] }],
    ['a node id that is text', { leaves: [{ nodeId: 'a' }] }],
  ])('reads no leaves of a prepareClaim request with %s', (_label, request) => {
    expect(claimLeafIds(request)).toBeUndefined();
  });
});

describe('the leaf swap the device answers', () => {
  it('names the bound of the device', () => {
    expect(SWAP_MAX_SATS).toBe(1_000_000);
    expect(SIGN_CONTEXT_REFUSAL).toBe('sign-context');
  });

  it.each<[string, number[], number, string | undefined]>([
    ['one leaf above the total', [5000], 1003, undefined],
    ['leaves that reach the total only together', [600, 500], 1003, undefined],
    ['leaves worth exactly the total', [1000, 3], 1003, undefined],
    ['exactly the most a swap gives away', [600_000, 400_000], 700_000, undefined],
    ['one sat more than a swap gives away', [600_000, 400_001], 700_000, 'swap-cap'],
    ['a leaf the others make unnecessary', [2, 600, 500], 1003, 'swap-not-minimal'],
    ['a smallest leaf the others reach the total without, exactly', [3, 1000, 3], 1003, 'swap-not-minimal'],
    ['too much and not minimal: the cap is named first', [1, 2_000_000], 1003, 'swap-cap'],
  ])('judges %s as the device does', (_label, values, total, refusal) => {
    expect(swapRefusal(values, total)).toBe(refusal);
  });

  it.each<[string, number[], number, number[]]>([
    ['nothing to drop', [600, 500], 1003, [0, 1]],
    ['a small leaf first in the store order', [2, 600, 500], 1003, [1, 2]],
    ['several small leaves', [1, 2, 4, 8, 1024], 1003, [4]],
    ['the smaller of two leaves that each reach the total', [5000, 3000], 1003, [0]],
    ['equal leaves: the later ones go first', [500, 500, 500, 500], 1003, [0, 1, 2]],
    ['a single leaf below the total stays', [5], 1003, [0]],
    ['leaves worth exactly the total stay', [1000, 3], 1003, [0, 1]],
    ['a leaf whose drop leaves exactly the total goes', [500, 3, 500], 1000, [0, 2]],
  ])('keeps a set without a leaf the total does not need: %s', (_label, values, total, kept) => {
    expect(minimalSwapLeaves(values, total)).toEqual(kept);
    // What is kept is a swap the device answers, whenever the leaves reach the total at all.
    const keptValues = kept.map((index) => values[index]);
    expect(swapRefusal(keptValues, total)).toBeUndefined();
  });

  it('keeps the leaves reaching the total for every small set of values', () => {
    const pool = [1, 2, 3, 5, 8, 13, 400, 600];
    for (let mask = 1; mask < 1 << pool.length; mask++) {
      const values = pool.filter((_, index) => mask & (1 << index));
      const total = 606;
      const kept = minimalSwapLeaves(values, total).map((index) => values[index]);
      const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
      if (sum(values) >= total) {
        expect(sum(kept)).toBeGreaterThanOrEqual(total);
        expect(sum(kept) - Math.min(...kept)).toBeLessThan(total);
      } else {
        expect(kept).toHaveLength(values.length);
      }
    }
  });
});

describe('PostgresLeafStore', () => {
  it('reads the nodes of exactly the leaves asked for, of the wallet alone, from the SDK leaf table, and writes nothing', async () => {
    const db = new RecordingDb(() => [
      { id: 'a', data: storedNode('a', 600) },
      { id: 'b', data: storedNode('b', 500) },
    ]);
    const nodes = await new PostgresLeafStore(db).nodes(VERIFYING_KEY, ['a', 'b', 'c']);
    expect([...nodes]).toEqual([
      ['a', storedNode('a', 600)],
      ['b', storedNode('b', 500)],
    ]);
    expect(db.calls).toEqual([
      {
        sql: `SELECT "id", "data" FROM "brz_tree_leaves" WHERE "user_id" = $1 AND "id" = ANY($2::text[])`,
        // The tenant of the SDK's storage is the identity key as its 33 bytes.
        params: [Buffer.from(VERIFYING_KEY, 'hex'), ['a', 'b', 'c']],
      },
    ]);
  });

  it('reads as held only the leaves the SDK would still select: available, not reserved, not missing', async () => {
    const db = new RecordingDb(() => [{ id: 'a', data: storedNode('a', 600) }]);
    const held = await new PostgresLeafStore(db).held(VERIFYING_KEY, ['a', 'b']);
    expect([...held]).toEqual([['a', storedNode('a', 600)]]);
    expect(db.calls).toEqual([
      {
        // The conditions of SDK 0.28.3's own selection (`SLIM_LEAF_CANDIDATES_SQL` of its Postgres tree store).
        sql: `SELECT "id", "data" FROM "brz_tree_leaves" WHERE "user_id" = $1 AND "id" = ANY($2::text[])
         AND "status" = 'Available' AND "is_missing_from_operators" = FALSE AND "reservation_id" IS NULL`,
        params: [Buffer.from(VERIFYING_KEY, 'hex'), ['a', 'b']],
      },
    ]);
  });
});
