import {
  MAX_SIGN_LEAVES,
  NEVER_SIGNED_METHODS,
  SPARK_SIGNER_METHODS,
  SignBridge,
  SignContextSource,
  SignJob,
  SignRefusal,
  SignRefusedError,
  SignRequestStore,
  proxySigners,
} from '../../../src/sync/spark/sign-bridge';
import type { SignContext } from '../../../src/sync/spark/sign-context';
import { RecordingDb } from '../support/fakes';
import { operatorLoginChallenge } from '../support/login-challenge';
import { contextLeaf, requestLeaf } from './sign-context.fixtures';

/**
 * The sign context on a sign request (docs/spark-spike.md, 6.3): a `prepareTransfer` (a leaf swap) and a
 * `prepareClaim` travel with the data of the leaves they name, as `request.context` next to `request.args`, or they do
 * not travel at all.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;
const JOB: SignJob = { job: 'send', jobRef: 's1' };

const contextFor = (purpose: SignContext['purpose'], ids: readonly string[]): SignContext => ({
  purpose,
  leaves: ids.map((id) => contextLeaf(id, 500)),
});

function setup(source?: SignContextSource) {
  const refusals: SignRefusal[] = [];
  const bridge = { call: jest.fn(async () => ({ operatorPackages: [] }) as unknown) };
  const contextOf = jest.fn(source ?? (async (purpose, ids) => contextFor(purpose, ids)));
  const signers = proxySigners(
    bridge as unknown as SignBridge,
    ACCOUNT,
    IDENTITY,
    () => JOB,
    (refusal) => refusals.push(refusal),
    contextOf,
  );
  const call = (method: string, ...args: unknown[]) =>
    (signers.spark[method] as (...rest: unknown[]) => Promise<unknown>)(...args);
  return { bridge, call, contextOf, refusals };
}

const refusalOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'forwarded',
    (error: unknown) => (error instanceof SignRefusedError ? error.code : `threw ${String(error)}`),
  );

describe('the sign context of a sign request', () => {
  it('stores the context next to the arguments of the request, unchanged', async () => {
    const db = new RecordingDb((sql) =>
      sql.startsWith('INSERT') ? [{ id: 'r1' }] : [{ status: 'answered', answer: { ok: true }, refusal_code: null }],
    );
    const bridge = new SignBridge(new SignRequestStore(db), { signTimeoutMs: 1000, loginSignTimeoutMs: 1000 });
    const context = contextFor('swap', ['a', 'b']);
    await bridge.call(ACCOUNT, JOB, 'spark', 'prepareTransfer', [{ leaves: [] }], context);
    const request = JSON.parse(db.calls[0].params?.[5] as string) as Record<string, unknown>;
    expect(Object.keys(request)).toEqual(['args', 'context']);
    expect(request.context).toEqual(context);
    expect(request.args).toEqual([{ leaves: [] }]);
  });

  it('stores a request without a context as its arguments alone', async () => {
    const db = new RecordingDb((sql) =>
      sql.startsWith('INSERT') ? [{ id: 'r1' }] : [{ status: 'answered', answer: null, refusal_code: null }],
    );
    const bridge = new SignBridge(new SignRequestStore(db), { signTimeoutMs: 1000, loginSignTimeoutMs: 1000 });
    await bridge.call(ACCOUNT, JOB, 'spark', 'signFrost', [[]]);
    expect(JSON.parse(db.calls[0].params?.[5] as string)).toEqual({ args: [[]] });
  });

  it.each([
    ['prepareTransfer', 'swap'],
    ['prepareClaim', 'claim'],
  ] as const)('forwards %s with the context of exactly its leaves, for the purpose %s', async (method, purpose) => {
    const { bridge, call, contextOf, refusals } = setup();
    const request = { transferId: 't1', leaves: [requestLeaf('a'), requestLeaf('b')] };
    await call(method, request);
    expect(contextOf.mock.calls).toEqual([[purpose, ['a', 'b'], request]]);
    // A claim also names when its row is written, which starts the early key requests of its leaves
    // (sign-bridge-early-keys.spec.ts).
    expect(bridge.call.mock.calls).toEqual([
      [
        ACCOUNT,
        JOB,
        'spark',
        method,
        [request],
        contextFor(purpose, ['a', 'b']),
        ...(method === 'prepareClaim' ? [expect.any(Function)] : []),
      ],
    ]);
    expect(refusals).toEqual([]);
  });

  it.each(['prepareTransfer', 'prepareClaim'])(
    'writes no sign request for %s when there is no context to hand over, and reports the refusal',
    async (method) => {
      const { bridge, call, refusals } = setup(async () => undefined);
      const request = { transferId: 't1', leaves: [requestLeaf('a')] };
      expect(await refusalOf(call(method, request))).toBe('sign-context');
      expect(bridge.call).not.toHaveBeenCalled();
      expect(refusals).toEqual([{ method, code: 'sign-context' }]);
    },
  );

  it.each([
    ['prepareTransfer', { transferId: 't1', leaves: [{ nodeId: { id: 'a' } }] }],
    ['prepareClaim', { transferId: 't1', leaves: [{ id: 'a' }] }],
    ['prepareClaim', { transferId: 't1' }],
  ])('writes no sign request for %s whose leaves it cannot read, and asks for no context', async (method, request) => {
    const { bridge, call, contextOf, refusals } = setup();
    expect(await refusalOf(call(method, request))).toBe('sign-context');
    expect(contextOf).not.toHaveBeenCalled();
    expect(bridge.call).not.toHaveBeenCalled();
    expect(refusals).toEqual([{ method, code: 'sign-context' }]);
  });

  it('checks the leaf cap before it asks for a context', async () => {
    const { call, contextOf } = setup();
    const leaves = Array.from({ length: MAX_SIGN_LEAVES + 1 }, (_, index) => requestLeaf(`leaf-${index}`));
    expect(await refusalOf(call('prepareClaim', { transferId: 't1', leaves }))).toBe('leaf-limit');
    expect(contextOf).not.toHaveBeenCalled();
  });

  it('asks for a context for no other signer call, and forwards those without one', async () => {
    const { bridge, call, contextOf } = setup(async () => undefined);
    const others = SPARK_SIGNER_METHODS.filter(
      (name) => !['prepareTransfer', 'prepareClaim', 'signMessage'].includes(name) && !NEVER_SIGNED_METHODS.has(name),
    );
    for (const method of others) {
      const args =
        method === 'signAuthenticationChallenge'
          ? [operatorLoginChallenge(IDENTITY)]
          : [{ leaves: [requestLeaf('a')], id: 'leaf', userStatement: [1, 2, 3] }];
      expect([method, await refusalOf(call(method, ...args))]).toEqual([method, 'forwarded']);
    }
    expect(contextOf).not.toHaveBeenCalled();
    expect(bridge.call.mock.calls.every((entry) => (entry as unknown[]).length === 5)).toBe(true);
  });

  it('forwards the two calls as they are when the proxy has no source of contexts', async () => {
    const bridge = { call: jest.fn(async () => ({})) };
    const signers = proxySigners(bridge as unknown as SignBridge, ACCOUNT, IDENTITY, () => JOB);
    const request = { transferId: 't1', leaves: [requestLeaf('a')] };
    await (signers.spark.prepareTransfer as (value: unknown) => Promise<unknown>)(request);
    expect(bridge.call.mock.calls).toEqual([[ACCOUNT, JOB, 'spark', 'prepareTransfer', [request]]]);
  });
});
