import { SPARK_LIMITS } from '../../../src/spark/spark.service';
import { SPARK_ANSWER_TOO_LARGE_CODE } from '../../../src/spark/spark.store';
import {
  ANSWER_TOO_LARGE_REFUSAL,
  LEAF_LIMIT_REFUSAL,
  MAX_SIGN_LEAVES,
  NEVER_SIGNED_METHODS,
  SIGN_ANSWER_BYTES_PER_LEAF,
  SPARK_SIGNER_METHODS,
  SignBridge,
  SignJob,
  SignRefusal,
  SignRefusedError,
  SignRequestStore,
  SignTimeoutError,
  proxySigners,
  signLeafCount,
} from '../../../src/sync/spark/sign-bridge';
import { RecordingDb } from '../support/fakes';
import { operatorLoginChallenge } from '../support/login-challenge';

/**
 * The leaf cap of the proxy signer: a `prepareClaim` or `prepareTransfer` over more leaves than fit into an answer
 * wallet-api stores is refused before any sign request is written (docs/sync-service.md, Spark, "Leaf cap").
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;
const JOB: SignJob = { job: 'claim', jobRef: null };
const CAPPED = ['prepareClaim', 'prepareTransfer'] as const;

/** The answer to `prepareClaim` for a swap of 14 leaves, as measured: 74,664 bytes. */
const MEASURED = { leaves: 14, bytes: 74_664 };

const request = (count: number) => ({
  transferId: '01a26576-a3f9-7f03-8dc2-a1264c16aaad',
  leaves: Array.from({ length: count }, (_, index) => ({ id: `leaf-${index}` })),
  operatorRecipients: [],
  threshold: 2,
});

function setup() {
  const refusals: SignRefusal[] = [];
  const bridge = { call: jest.fn(async () => ({ operatorPackages: [] }) as unknown) };
  const signers = proxySigners(
    bridge as unknown as SignBridge,
    ACCOUNT,
    IDENTITY,
    () => JOB,
    (refusal) => refusals.push(refusal),
  );
  const call = (method: string, ...args: unknown[]) =>
    (signers.spark[method] as (...rest: unknown[]) => Promise<unknown>)(...args);
  const code = (promise: Promise<unknown>) =>
    promise.then(
      () => 'forwarded',
      (error: unknown) => (error instanceof SignRefusedError ? error.code : `threw ${String(error)}`),
    );
  return { bridge, call, code, refusals };
}

describe('the leaf cap of the proxy signer', () => {
  it('is what fits into half of the largest answer wallet-api stores, 48 leaves', () => {
    expect(SPARK_LIMITS.maxAnswerBytes).toBe(512 * 1024);
    expect(MAX_SIGN_LEAVES).toBe(48);
    expect(MAX_SIGN_LEAVES).toBe(Math.floor(SPARK_LIMITS.maxAnswerBytes / 2 / SIGN_ANSWER_BYTES_PER_LEAF));
    // The measured answer grows by no more than the size the cap counts per leaf.
    expect(MEASURED.bytes / MEASURED.leaves).toBeLessThanOrEqual(SIGN_ANSWER_BYTES_PER_LEAF);
    // At the cap an answer of the measured kind uses at most half of the limit; one that is twice as large still fits.
    expect(MAX_SIGN_LEAVES * SIGN_ANSWER_BYTES_PER_LEAF).toBeLessThanOrEqual(SPARK_LIMITS.maxAnswerBytes / 2);
    expect(2 * MAX_SIGN_LEAVES * SIGN_ANSWER_BYTES_PER_LEAF).toBeLessThanOrEqual(SPARK_LIMITS.maxAnswerBytes);
    expect((MAX_SIGN_LEAVES + 1) * SIGN_ANSWER_BYTES_PER_LEAF).toBeGreaterThan(SPARK_LIMITS.maxAnswerBytes / 2);
  });

  it.each(CAPPED)('forwards a %s over exactly as many leaves as the cap', async (method) => {
    const { bridge, call, code, refusals } = setup();
    expect(await code(call(method, request(MAX_SIGN_LEAVES)))).toBe('forwarded');
    expect(bridge.call).toHaveBeenCalledWith(ACCOUNT, JOB, 'spark', method, [request(MAX_SIGN_LEAVES)]);
    expect(refusals).toEqual([]);
  });

  it.each(CAPPED)(
    'refuses a %s over one leaf more, before the device is asked, and tells the wallet',
    async (method) => {
      const { bridge, call, code, refusals } = setup();
      expect(await code(call(method, request(MAX_SIGN_LEAVES + 1)))).toBe(LEAF_LIMIT_REFUSAL);
      expect(await code(call(method, request(10 * MAX_SIGN_LEAVES)))).toBe(LEAF_LIMIT_REFUSAL);
      expect(bridge.call).not.toHaveBeenCalled();
      expect(refusals).toEqual([
        { method, code: 'leaf-limit' },
        { method, code: 'leaf-limit' },
      ]);
    },
  );

  it.each(CAPPED)('writes no sign request for a %s over the cap, and one for a request within it', async (method) => {
    const db = new RecordingDb((sql) =>
      sql.startsWith('INSERT') ? [{ id: 'r1' }] : [{ status: 'answered', answer: { value: {} }, refusal_code: null }],
    );
    const bridge = new SignBridge(new SignRequestStore(db), { signTimeoutMs: 1000, loginSignTimeoutMs: 1000 });
    const signers = proxySigners(bridge, ACCOUNT, IDENTITY, () => JOB);
    const call = signers.spark[method] as (value: unknown) => Promise<unknown>;
    await expect(call(request(MAX_SIGN_LEAVES + 1))).rejects.toMatchObject({ code: 'leaf-limit' });
    expect(db.calls).toEqual([]);
    await call(request(MAX_SIGN_LEAVES));
    expect(db.calls.filter((entry) => entry.sql.startsWith('INSERT INTO "spark_sign_request"'))).toHaveLength(1);
  });

  it('caps no other signer call, whatever its request names', async () => {
    const others = SPARK_SIGNER_METHODS.filter(
      (name) =>
        !CAPPED.includes(name as (typeof CAPPED)[number]) && name !== 'signMessage' && !NEVER_SIGNED_METHODS.has(name),
    );
    const { bridge, call, code } = setup();
    for (const method of others) {
      const args =
        method === 'signAuthenticationChallenge'
          ? [operatorLoginChallenge(IDENTITY)]
          : [{ ...request(MAX_SIGN_LEAVES + 1), id: 'leaf', userStatement: [1, 2, 3] }];
      expect([method, await code(call(method, ...args))]).toEqual([method, 'forwarded']);
    }
    expect(bridge.call).toHaveBeenCalledTimes(others.length);
  });

  it.each([
    ['no request', undefined],
    ['a request without leaves', { transferId: 't' }],
    ['leaves that are no list', { leaves: { length: 1000 } }],
    ['leaves as a number', { leaves: 1000 }],
  ])('counts no leaves for %s and forwards it', async (_label, value) => {
    expect(signLeafCount(value)).toBe(0);
    const { call, code } = setup();
    expect(await code(call('prepareClaim', value))).toBe('forwarded');
  });

  it('counts the leaves of a request', () => {
    expect(signLeafCount(request(0))).toBe(0);
    expect(signLeafCount(request(3))).toBe(3);
  });

  it('shares the code of a refusal for size with the endpoints, which end a send closed with it the same way', () => {
    expect(ANSWER_TOO_LARGE_REFUSAL).toBe(SPARK_ANSWER_TOO_LARGE_CODE);
    expect(ANSWER_TOO_LARGE_REFUSAL).toBe('answer-too-large');
  });

  it('tells the wallet of a refusal of the device with its code, and still throws it', async () => {
    const { bridge, call, code, refusals } = setup();
    bridge.call.mockRejectedValueOnce(new SignRefusedError(ANSWER_TOO_LARGE_REFUSAL));
    expect(await code(call('prepareClaim', request(1)))).toBe('answer-too-large');
    bridge.call.mockRejectedValueOnce(new SignRefusedError('policy'));
    expect(await code(call('signFrost', {}))).toBe('policy');
    expect(refusals).toEqual([
      { method: 'prepareClaim', code: 'answer-too-large' },
      { method: 'signFrost', code: 'policy' },
    ]);
  });

  it('tells the wallet of nothing when the device does not answer', async () => {
    const { bridge, call, refusals } = setup();
    bridge.call.mockRejectedValueOnce(new SignTimeoutError());
    await expect(call('prepareClaim', request(1))).rejects.toBeInstanceOf(SignTimeoutError);
    expect(refusals).toEqual([]);
  });

  it('needs no listener for refusals', async () => {
    const bridge = { call: jest.fn(async () => ({})) };
    const signers = proxySigners(bridge as unknown as SignBridge, ACCOUNT, IDENTITY, () => JOB);
    const prepareClaim = signers.spark.prepareClaim as (value: unknown) => Promise<unknown>;
    await expect(prepareClaim(request(MAX_SIGN_LEAVES + 1))).rejects.toMatchObject({ code: 'leaf-limit' });
    bridge.call.mockRejectedValueOnce(new SignRefusedError('policy') as never);
    await expect(prepareClaim(request(1))).rejects.toMatchObject({ code: 'policy' });
  });
});
