import { SPARK_LIMITS } from '../../../src/spark/spark.service';
import {
  ANSWER_TOO_LARGE_REFUSAL,
  MAX_EARLY_KEY_REQUESTS,
  MAX_SIGN_LEAVES,
  SignBridge,
  SignContextSource,
  SignJob,
  SignRefusedError,
  SignRequestStore,
  SignStoppedError,
  SignTimeoutError,
  proxySigners,
} from '../../../src/sync/spark/sign-bridge';
import type { StoredLeafKeys } from '../../../src/sync/spark/spark-leaf-key-store';
import { requestLeaf } from './sign-context.fixtures';

/**
 * Early leaf keys (`proxySigners`, docs/sync-service.md, Spark, "Signers"): when the proxy forwards a `prepareClaim` in
 * a claim job, it asks the device for the public keys of the claim's leaves it does not know yet as soon as the
 * `prepareClaim` row is written, so the SDK's key calls that follow (SDK 0.28.3, `sign_claim_refunds`) find them
 * answered or on their way. These tests run the real `SignBridge` over a store that keeps the rows in memory, so the
 * rows, their order and their job labels are those the device's poll would see.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;
const CLAIM: SignJob = { job: 'claim', jobRef: null };
const SEND: SignJob = { job: 'send', jobRef: 's1' };

type Row = {
  id: string;
  job: SignJob;
  method: string;
  args: unknown[];
  status: string;
  answer: unknown;
  refusal_code: string | null;
};

/** `spark_sign_request` in memory, oldest row first, as the device's poll reads it. */
class MemoryRequests {
  readonly rows: Row[] = [];
  failInsert = false;

  async insert(_account: string, job: SignJob, _signer: string, method: string, request: { args: unknown[] }) {
    if (this.failInsert) {
      throw new Error('insert failed');
    }
    const row: Row = {
      id: `r${this.rows.length + 1}`,
      job,
      method,
      args: request.args,
      status: 'pending',
      answer: null,
      refusal_code: null,
    };
    this.rows.push(row);
    return row.id;
  }

  async read(id: string) {
    const row = this.rows.find((entry) => entry.id === id);
    return row && { status: row.status, answer: row.answer, refusal_code: row.refusal_code };
  }
}

/** The key the device answers for a leaf (a different one per leaf). */
const keyOf = (leafId: string) => ({ bytes: [2, ...Buffer.from(leafId)] });

const claimOf = (ids: readonly string[], transferId = 't1') => ({ transferId, leaves: ids.map(requestLeaf) });

const leaves = (count: number, prefix = 'leaf') => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

/** Lets every pending promise chain of the fake store and the bridge run. */
async function settle(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function setup(options: { job?: SignJob; contextOf?: SignContextSource; stored?: StoredLeafKeys } = {}) {
  const store = new MemoryRequests();
  // The poll never fires: a waiting call reads its row only when the test wakes the bridge, as after a notification.
  const bridge = new SignBridge(
    store as unknown as SignRequestStore,
    { signTimeoutMs: 60_000, loginSignTimeoutMs: 30_000 },
    () => 0,
    () => new Promise<void>(() => undefined),
  );
  const state = { job: options.job ?? CLAIM };
  const signers = proxySigners(
    bridge,
    ACCOUNT,
    IDENTITY,
    () => state.job,
    undefined,
    options.contextOf,
    undefined,
    options.stored,
  );
  const prepareClaim = signers.spark.prepareClaim as (request: unknown) => Promise<unknown>;
  const leafKey = signers.spark.getPublicKeyForLeaf as (leaf: unknown) => Promise<unknown>;
  const keyRows = () => store.rows.filter((row) => row.method === 'getPublicKeyForLeaf');
  const leafOf = (row: Row) => (row.args[0] as { id: string }).id;
  const pendingKey = (leafId: string) =>
    keyRows().find((row) => leafOf(row) === leafId && row.status === 'pending') as Row;
  type Outcome = { answer: unknown } | { refusal: string } | 'expired';
  // Closes the row without waking the bridge: rows closed together are read in one wake, in the order of the calls.
  const mark = (row: Row, outcome: Outcome) => {
    if (outcome === 'expired') {
      row.status = 'expired';
    } else if ('answer' in outcome) {
      row.status = 'answered';
      row.answer = outcome.answer;
    } else {
      row.status = 'refused';
      row.refusal_code = outcome.refusal;
    }
  };
  const close = async (row: Row, outcome: Outcome) => {
    mark(row, outcome);
    bridge.wake();
    await settle();
  };
  const answerKey = (leafId: string) => close(pendingKey(leafId), { answer: keyOf(leafId) });
  const claimRow = () => store.rows.find((row) => row.method === 'prepareClaim') as Row;
  const answerClaim = () => close(claimRow(), { answer: { operatorPackages: [] } });
  return {
    store,
    bridge,
    state,
    prepareClaim,
    leafKey,
    keyRows,
    leafOf,
    pendingKey,
    mark,
    close,
    answerKey,
    claimRow,
    answerClaim,
  };
}

describe('early leaf keys of a claim', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(async () => {
    await settle();
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
  });

  it('keeps a round of early key requests and its prepareClaim within one poll of the device', () => {
    expect(MAX_EARLY_KEY_REQUESTS).toBe(19);
    expect(MAX_EARLY_KEY_REQUESTS + 1).toBe(SPARK_LIMITS.signRequestBatch);
  });

  it('writes the key requests of every leaf right after the prepareClaim row, without waiting for an answer', async () => {
    const { store, prepareClaim, leafKey, keyRows, leafOf, answerKey, answerClaim } = setup();
    const ids = ['a', 'b', 'c'];
    const claim = prepareClaim(claimOf(ids));
    await settle();
    // Oldest first: the device's poll hands out the claim before its keys.
    expect(store.rows.map((row) => row.method)).toEqual([
      'prepareClaim',
      'getPublicKeyForLeaf',
      'getPublicKeyForLeaf',
      'getPublicKeyForLeaf',
    ]);
    expect(keyRows().map((row) => row.args)).toEqual([[{ id: 'a' }], [{ id: 'b' }], [{ id: 'c' }]]);
    expect(store.rows.every((row) => row.status === 'pending')).toBe(true);
    await answerClaim();
    await claim;
    // The SDK then asks for each key in turn: answered, on its way, or answered meanwhile; none is written again.
    await answerKey('a');
    expect(await leafKey({ id: 'a' })).toEqual(keyOf('a'));
    const b = leafKey({ id: 'b' });
    await settle();
    await answerKey('b');
    expect(await b).toEqual(keyOf('b'));
    await answerKey('c');
    expect(await leafKey({ id: 'c' })).toEqual(keyOf('c'));
    expect(keyRows().map(leafOf)).toEqual(ids);
    expect(store.rows).toHaveLength(4);
  });

  it('asks only for leaves it does not know: a key in memory or on its way is not asked for again', async () => {
    const { store, prepareClaim, leafKey, keyRows, leafOf, answerKey, answerClaim } = setup();
    const known = leafKey({ id: 'a' });
    await settle();
    await answerKey('a');
    expect(await known).toEqual(keyOf('a'));
    const onItsWay = leafKey({ id: 'b' });
    await settle();
    const claim = prepareClaim(claimOf(['a', 'b', 'c', 'c']));
    await settle();
    expect(keyRows().map(leafOf)).toEqual(['a', 'b', 'c']);
    expect(store.rows.map((row) => row.method).slice(2)).toEqual(['prepareClaim', 'getPublicKeyForLeaf']);
    await answerKey('b');
    await answerKey('c');
    await answerClaim();
    await claim;
    expect(await onItsWay).toEqual(keyOf('b'));
    expect(await leafKey({ id: 'b' })).toEqual(keyOf('b'));
    expect(await leafKey({ id: 'c' })).toEqual(keyOf('c'));
    expect(keyRows()).toHaveLength(3);
  });

  it('asks the device early only for leaves without a stored key, and stores what it answers', async () => {
    const table = new Map<string, unknown>([['a', keyOf('a')]]);
    const stored = {
      read: jest.fn(async (_account: string, _identity: string, leafId: string) => table.get(leafId)),
      write: jest.fn(async (_account: string, _identity: string, leafId: string, key: unknown) => {
        table.set(leafId, key);
      }),
    };
    const { prepareClaim, leafKey, keyRows, leafOf, answerKey, answerClaim } = setup({
      stored: stored as unknown as StoredLeafKeys,
    });
    const claim = prepareClaim(claimOf(['a', 'b']));
    await settle();
    // `a` is answered from the table, before and without a sign request; only `b` goes to the device.
    expect(keyRows().map(leafOf)).toEqual(['b']);
    await answerKey('b');
    await answerClaim();
    await claim;
    expect(stored.write.mock.calls).toEqual([[ACCOUNT, IDENTITY, 'b', keyOf('b')]]);
    expect(await leafKey({ id: 'a' })).toEqual(keyOf('a'));
    expect(await leafKey({ id: 'b' })).toEqual(keyOf('b'));
    expect(keyRows()).toHaveLength(1);
  });

  it('makes no early request when every leaf is known', async () => {
    const { store, prepareClaim, leafKey, answerKey, answerClaim } = setup();
    const known = leafKey({ id: 'a' });
    await settle();
    await answerKey('a');
    await known;
    const claim = prepareClaim(claimOf(['a']));
    await settle();
    expect(store.rows.map((row) => row.method)).toEqual(['getPublicKeyForLeaf', 'prepareClaim']);
    await answerClaim();
    await claim;
  });

  it('shares one request between concurrent key calls for one leaf, its answer and its refusal', async () => {
    const { prepareClaim, leafKey, keyRows, pendingKey, close, answerKey } = setup();
    const first = leafKey({ id: 'x' });
    const second = leafKey({ id: 'x' });
    await settle();
    expect(keyRows()).toHaveLength(1);
    await answerKey('x');
    expect(await first).toEqual(keyOf('x'));
    expect(await second).toEqual(keyOf('x'));

    const refused = [leafKey({ id: 'y' }), leafKey({ id: 'y' })].map((call) => call.catch((error: unknown) => error));
    await settle();
    expect(keyRows()).toHaveLength(2);
    await close(pendingKey('y'), { refusal: 'policy' });
    const errors = await Promise.all(refused);
    expect(errors[0]).toBeInstanceOf(SignRefusedError);
    expect(errors[1]).toBe(errors[0]);
    // Not remembered: the next call asks the device again.
    const again = leafKey({ id: 'y' });
    await settle();
    expect(keyRows()).toHaveLength(3);
    await answerKey('y');
    expect(await again).toEqual(keyOf('y'));

    // A key call of the SDK that is on its way is shared with the early requests of a claim as well.
    const mine = leafKey({ id: 'z' });
    await settle();
    void prepareClaim(claimOf(['z']));
    await settle();
    expect(keyRows().filter((row) => (row.args[0] as { id: string }).id === 'z')).toHaveLength(1);
    await answerKey('z');
    expect(await mine).toEqual(keyOf('z'));
  });

  it.each([
    ['refuses', { refusal: 'policy' }],
    ['does not answer in time', 'expired'],
  ] as const)('falls back to the SDK own key call when the device %s an early request', async (_label, outcome) => {
    const { prepareClaim, leafKey, keyRows, leafOf, pendingKey, close, answerKey, answerClaim } = setup();
    const claim = prepareClaim(claimOf(['a', 'b']));
    await settle();
    await answerClaim();
    await claim;
    // The SDK waits for the early request of `a`, which fails: it asks the device itself, as without early requests.
    const a = leafKey({ id: 'a' });
    await settle();
    await close(pendingKey('a'), outcome);
    expect(keyRows().map(leafOf)).toEqual(['a', 'b', 'a']);
    await answerKey('a');
    expect(await a).toEqual(keyOf('a'));
    // A failed early request is not remembered; the other one is unaffected.
    await answerKey('b');
    expect(await leafKey({ id: 'b' })).toEqual(keyOf('b'));
    expect(keyRows()).toHaveLength(3);
  });

  it('starts no further early request of a claim after one failed', async () => {
    const ids = leaves(MAX_EARLY_KEY_REQUESTS + 2);
    const { prepareClaim, keyRows, pendingKey, close, answerKey, answerClaim } = setup();
    const claim = prepareClaim(claimOf(ids));
    await settle();
    expect(keyRows()).toHaveLength(MAX_EARLY_KEY_REQUESTS);
    await answerClaim();
    await claim;
    await close(pendingKey(ids[0]), { refusal: 'policy' });
    for (const id of ids.slice(1, MAX_EARLY_KEY_REQUESTS)) {
      await answerKey(id);
    }
    expect(keyRows()).toHaveLength(MAX_EARLY_KEY_REQUESTS);
  });

  it('starts the next round only once the prepareClaim and every request of the round before are answered', async () => {
    const ids = leaves(MAX_EARLY_KEY_REQUESTS + 2);
    const { prepareClaim, keyRows, leafOf, answerKey, answerClaim } = setup();
    const claim = prepareClaim(claimOf(ids));
    await settle();
    for (const id of ids.slice(0, MAX_EARLY_KEY_REQUESTS)) {
      await answerKey(id);
    }
    // Every key of the round is answered, the claim is not: no further request yet.
    expect(keyRows()).toHaveLength(MAX_EARLY_KEY_REQUESTS);
    await answerClaim();
    await claim;
    expect(keyRows().map(leafOf)).toEqual(ids);
  });

  it.each([0, 9, MAX_EARLY_KEY_REQUESTS - 1])(
    'starts no further round when early request %i fails and the others are read in the same wake',
    async (failing) => {
      const ids = leaves(MAX_EARLY_KEY_REQUESTS + 2);
      const { bridge, prepareClaim, keyRows, pendingKey, mark, answerClaim } = setup();
      const claim = prepareClaim(claimOf(ids));
      await settle();
      await answerClaim();
      await claim;
      // Every outcome of the round is there at once; whatever order the reads settle in, no request follows.
      for (let index = 0; index < MAX_EARLY_KEY_REQUESTS; index++) {
        const id = ids[index];
        mark(pendingKey(id), index === failing ? { refusal: 'policy' } : { answer: keyOf(id) });
      }
      bridge.wake();
      await settle();
      expect(keyRows()).toHaveLength(MAX_EARLY_KEY_REQUESTS);
    },
  );

  it.each([
    ['refuses', { refusal: 'policy' }, SignRefusedError],
    ['does not answer', 'expired', SignTimeoutError],
  ] as const)(
    'starts no further round when the device %s the prepareClaim, also read in the same wake as its keys',
    async (_label, outcome, error) => {
      const ids = leaves(MAX_EARLY_KEY_REQUESTS + 2);
      const { bridge, prepareClaim, keyRows, pendingKey, mark, claimRow } = setup();
      const claim = prepareClaim(claimOf(ids)).catch((thrown: unknown) => thrown);
      await settle();
      for (const id of ids.slice(0, MAX_EARLY_KEY_REQUESTS)) {
        mark(pendingKey(id), { answer: keyOf(id) });
      }
      mark(claimRow(), outcome);
      bridge.wake();
      await settle();
      expect(await claim).toBeInstanceOf(error);
      expect(keyRows()).toHaveLength(MAX_EARLY_KEY_REQUESTS);
    },
  );

  it('ends the early requests with the bridge: the key call then fails as without them, and nothing is unhandled', async () => {
    const { bridge, store, prepareClaim, leafKey, keyRows } = setup();
    const claim = prepareClaim(claimOf(leaves(MAX_EARLY_KEY_REQUESTS + 1))).catch((error: unknown) => error);
    await settle();
    const waiting = leafKey({ id: 'leaf-0' }).catch((error: unknown) => error);
    await settle();
    bridge.stop();
    await settle();
    expect(await claim).toBeInstanceOf(SignStoppedError);
    expect(await waiting).toBeInstanceOf(SignStoppedError);
    // No early request after the stop, and the waiting call wrote none either: the bridge refuses new calls.
    expect(keyRows()).toHaveLength(MAX_EARLY_KEY_REQUESTS);
    expect(store.rows).toHaveLength(MAX_EARLY_KEY_REQUESTS + 1);
  });

  it.each([
    ['refuses', { refusal: 'policy' }, SignRefusedError],
    ['does not answer', 'expired', SignTimeoutError],
  ] as const)('stops the early requests when the device %s the prepareClaim', async (_label, outcome, error) => {
    const ids = leaves(MAX_EARLY_KEY_REQUESTS + 2);
    const { prepareClaim, keyRows, close, claimRow, answerKey } = setup();
    const claim = prepareClaim(claimOf(ids)).catch((thrown: unknown) => thrown);
    await settle();
    await close(claimRow(), outcome);
    expect(await claim).toBeInstanceOf(error);
    for (const id of ids.slice(0, MAX_EARLY_KEY_REQUESTS)) {
      await answerKey(id);
    }
    expect(keyRows()).toHaveLength(MAX_EARLY_KEY_REQUESTS);
  });

  it('asks for the keys of a claim with the most leaves, at most one poll at a time, and the SDK writes none again', async () => {
    const ids = leaves(MAX_SIGN_LEAVES);
    const { store, prepareClaim, leafKey, keyRows, leafOf, answerKey, answerClaim } = setup();
    const claim = prepareClaim(claimOf(ids));
    await settle();
    // The claim and its first keys fill exactly one poll of the device.
    expect(store.rows).toHaveLength(SPARK_LIMITS.signRequestBatch);
    expect(store.rows[0].method).toBe('prepareClaim');
    await answerClaim();
    await claim;
    for (const id of ids) {
      const pending = keyRows().filter((row) => row.status === 'pending');
      expect(pending.length).toBeLessThanOrEqual(MAX_EARLY_KEY_REQUESTS);
      await answerKey(id);
      expect(await leafKey({ id })).toEqual(keyOf(id));
    }
    expect(keyRows().map(leafOf)).toEqual(ids);
  });

  it('lets the SDK ask at once for a leaf whose early request has not started yet, and does not ask for it again', async () => {
    const ids = leaves(MAX_EARLY_KEY_REQUESTS + 1);
    const last = ids[MAX_EARLY_KEY_REQUESTS];
    const { prepareClaim, leafKey, keyRows, leafOf, answerKey, answerClaim } = setup();
    const claim = prepareClaim(claimOf(ids));
    await settle();
    await answerClaim();
    await claim;
    expect(keyRows().map(leafOf)).not.toContain(last);
    const own = leafKey({ id: last });
    await settle();
    expect(keyRows().map(leafOf)).toContain(last);
    // The first round ends; the next round comes to the last leaf, which is on its way already.
    for (const id of ids.slice(0, MAX_EARLY_KEY_REQUESTS)) {
      await answerKey(id);
    }
    expect(keyRows().filter((row) => leafOf(row) === last)).toHaveLength(1);
    await answerKey(last);
    expect(await own).toEqual(keyOf(last));
    expect(keyRows()).toHaveLength(ids.length);
  });

  it('labels the early requests with the job of their prepareClaim, also when the wallet job changes meanwhile', async () => {
    const ids = leaves(MAX_EARLY_KEY_REQUESTS + 2);
    const { state, store, prepareClaim, leafKey, keyRows, leafOf, answerKey, answerClaim } = setup({ job: SEND });
    const claim = prepareClaim(claimOf(ids));
    await settle();
    expect(store.rows.map((row) => row.job)).toEqual(Array.from({ length: MAX_EARLY_KEY_REQUESTS + 1 }, () => SEND));
    await answerClaim();
    await claim;
    // Another job runs now: the rest of the claim's leaves are not asked for early, in neither job.
    state.job = { job: 'send', jobRef: 's2' };
    for (const id of ids.slice(0, MAX_EARLY_KEY_REQUESTS)) {
      await answerKey(id);
    }
    expect(keyRows()).toHaveLength(MAX_EARLY_KEY_REQUESTS);
    expect(keyRows().every((row) => row.job === SEND)).toBe(true);
    // A key call of the SDK keeps the job that runs when it is made, as before.
    const later = leafKey({ id: ids[MAX_EARLY_KEY_REQUESTS] });
    await settle();
    expect(keyRows().at(-1)?.job).toEqual({ job: 'send', jobRef: 's2' });
    expect(leafOf(keyRows().at(-1) as Row)).toBe(ids[MAX_EARLY_KEY_REQUESTS]);
    await answerKey(ids[MAX_EARLY_KEY_REQUESTS]);
    expect(await later).toEqual(keyOf(ids[MAX_EARLY_KEY_REQUESTS]));
  });

  it('takes the job when the prepareClaim is called, and starts nothing when another job runs by the time it is written', async () => {
    const { state, store, prepareClaim } = setup({
      job: SEND,
      contextOf: async () => {
        // The context is read while the job changes.
        state.job = CLAIM;
        return { purpose: 'claim', leaves: [] };
      },
    });
    void prepareClaim(claimOf(['a', 'b'])).catch(() => undefined);
    await settle();
    expect(store.rows.map((row) => [row.method, row.job])).toEqual([['prepareClaim', SEND]]);
  });

  describe('no early request when the proxy refuses the prepareClaim itself', () => {
    it('over the leaf cap', async () => {
      const { store, prepareClaim } = setup();
      await expect(prepareClaim(claimOf(leaves(MAX_SIGN_LEAVES + 1)))).rejects.toMatchObject({ code: 'leaf-limit' });
      expect(store.rows).toEqual([]);
    });

    it('without a sign context', async () => {
      const { store, prepareClaim } = setup({ contextOf: async () => undefined });
      await expect(prepareClaim(claimOf(['a']))).rejects.toMatchObject({ code: 'sign-context' });
      expect(store.rows).toEqual([]);
    });

    it('for a transfer whose claim answer was too large', async () => {
      const { store, prepareClaim, close } = setup();
      const first = prepareClaim(claimOf(['a'])).catch((error: unknown) => error);
      await settle();
      await close(store.rows[0], { refusal: ANSWER_TOO_LARGE_REFUSAL });
      expect(await first).toMatchObject({ code: ANSWER_TOO_LARGE_REFUSAL });
      const rows = store.rows.length;
      await expect(prepareClaim(claimOf(['b']))).rejects.toMatchObject({ code: ANSWER_TOO_LARGE_REFUSAL });
      expect(store.rows).toHaveLength(rows);
    });

    it('when the prepareClaim row could not be written', async () => {
      const { store, prepareClaim } = setup();
      store.failInsert = true;
      await expect(prepareClaim(claimOf(['a']))).rejects.toThrow('insert failed');
      store.failInsert = false;
      await settle();
      expect(store.rows).toEqual([]);
    });
  });

  it.each([
    ['in a job that claims nothing', { job: { job: 'receive', jobRef: 'r1' } as SignJob }, claimOf(['a'])],
    ['for leaves it cannot read', {}, { transferId: 't1', leaves: [{ id: 'a' }] }],
  ])('makes no early request %s', async (_label, options, request) => {
    const { store, prepareClaim, answerClaim } = setup(options);
    const claim = prepareClaim(request);
    await settle();
    expect(store.rows.map((row) => row.method)).toEqual(['prepareClaim']);
    await answerClaim();
    await claim;
  });
});
