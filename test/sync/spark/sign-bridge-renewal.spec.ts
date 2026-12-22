import { claimSigningPayload } from '../../../src/sync/spark/claim-payload';
import {
  SESSION_JOB,
  SignBridge,
  SignContextSource,
  SignJob,
  SignRefusal,
  SignRefusedError,
  proxySigners,
} from '../../../src/sync/spark/sign-bridge';
import { requestLeaf } from './sign-context.fixtures';

/**
 * The renewal of a leaf (docs/spark-spike.md, 6.6): SDK 0.28.3 renews a leaf with one `signFrost` call and no
 * `prepareTransfer` or `prepareClaim`. The device signs a `signFrost` that carries a context only as a renewal it
 * built itself, and one without a context only as the refunds of a call of its job. So the proxy hands the renewal
 * context with exactly the `signFrost` calls of a renewal: those whose leaves no `prepareTransfer` or `prepareClaim`
 * of the job named (a claim's leaves until its `signMessage`).
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;
const CLAIM: SignJob = { job: 'claim', jobRef: null };
const SEND: SignJob = { job: 'send', jobRef: 's1' };
const TRANSFER = '01a26576-a3f9-7f03-8dc2-a1264c16aaad';

const frostJob = (id: string, sighash = 1) => ({
  derivation: { type: 'signingLeaf', leafId: { id } },
  sighash: [sighash],
  verifyingKey: [2],
  operatorCommitments: [],
  adaptorV2: false,
});

/** A renewal context as a source answers it: one entry per leaf, marked with the leaf id. */
const renewalOf = (ids: readonly string[]) => ({ purpose: 'renew', leaves: ids.map((leafId) => ({ leafId })) });

const PREPARED = {
  operatorPackages: [1, 2, 3].map((last) => ({
    operatorIdentifier: { bytes: [...new Array<number>(31).fill(0), last] },
    encryptedPackage: [last, last],
  })),
};

function setup(source?: SignContextSource | null) {
  const current = { job: CLAIM };
  const refusals: SignRefusal[] = [];
  const bridge = {
    call: jest.fn(async (...args: unknown[]) => (args[3] === 'prepareClaim' ? PREPARED : { shares: [] })),
  };
  const contextOf = jest.fn(
    source ??
      (async (purpose: string, ids: readonly string[]) =>
        (purpose === 'renew' ? renewalOf(ids) : { purpose, leaves: ids.map((leafId) => ({ leafId })) }) as never),
  );
  const signers =
    source === null
      ? proxySigners(
          bridge as unknown as SignBridge,
          ACCOUNT,
          IDENTITY,
          () => current.job,
          (r) => refusals.push(r),
        )
      : proxySigners(
          bridge as unknown as SignBridge,
          ACCOUNT,
          IDENTITY,
          () => current.job,
          (refusal) => refusals.push(refusal),
          contextOf,
        );
  const call = (method: string, ...args: unknown[]) =>
    (signers.spark[method] as (...rest: unknown[]) => Promise<unknown>)(...args).then(
      () => 'forwarded',
      (error: unknown) => (error instanceof SignRefusedError ? error.code : `threw ${String(error)}`),
    );
  /** The context each `signFrost` sign request carried, or `none`. */
  const frostContexts = () =>
    bridge.call.mock.calls
      .filter((entry) => entry[3] === 'signFrost')
      .map((entry) => ((entry as unknown[]).length > 5 ? (entry as unknown[])[5] : 'none'));
  return { bridge, call, contextOf, current, frostContexts, refusals };
}

const claimRequest = (ids: string[]) => ({
  transferId: TRANSFER,
  leaves: ids.map(requestLeaf),
  operatorRecipients: [],
  threshold: 2,
});

describe('the renewal context of a signFrost', () => {
  it('hands the renewal context of exactly its leaves, in the order of the jobs, with a renewal in a sync', async () => {
    const { bridge, call, contextOf, frostContexts, refusals } = setup();
    const jobs = [frostJob('b'), frostJob('a'), frostJob('b', 2)];
    expect(await call('signFrost', jobs)).toBe('forwarded');
    expect(contextOf.mock.calls).toEqual([['renew', ['b', 'a'], jobs]]);
    expect(bridge.call.mock.calls).toEqual([[ACCOUNT, CLAIM, 'spark', 'signFrost', [jobs], renewalOf(['b', 'a'])]]);
    expect(frostContexts()).toEqual([renewalOf(['b', 'a'])]);
    expect(refusals).toEqual([]);
  });

  it('hands one with a renewal in a send', async () => {
    const { call, current, frostContexts } = setup();
    current.job = SEND;
    expect(await call('signFrost', [frostJob('a')])).toBe('forwarded');
    expect(frostContexts()).toEqual([renewalOf(['a'])]);
  });

  it('hands none with the refunds of a claim, and one with the renewal of its leaves after its message', async () => {
    const { call, frostContexts, contextOf } = setup();
    expect(await call('prepareClaim', claimRequest(['a', 'b']))).toBe('forwarded');
    // The refunds of the claim: its leaves, whole or in part, carry no context.
    expect(await call('signFrost', [frostJob('a'), frostJob('b')])).toBe('forwarded');
    expect(await call('signFrost', [frostJob('b')])).toBe('forwarded');
    // A leaf of the claim among others: the device decides; nothing is handed over.
    expect(await call('signFrost', [frostJob('a'), frostJob('z')])).toBe('forwarded');
    expect(frostContexts()).toEqual(['none', 'none', 'none']);
    // The claim ends with its message; the SDK then renews the leaves it claimed.
    const message = claimSigningPayload(claimRequest(['a', 'b']), PREPARED) as Buffer;
    expect(await call('signMessage', message)).toBe('forwarded');
    expect(await call('signFrost', [frostJob('a'), frostJob('b')])).toBe('forwarded');
    expect(frostContexts()).toEqual(['none', 'none', 'none', renewalOf(['a', 'b'])]);
    expect(contextOf.mock.calls.map(([purpose]) => purpose)).toEqual(['claim', 'renew']);
  });

  it('hands none with the refunds of a leaf swap in its send, and one with a renewal of other leaves', async () => {
    const { call, current, frostContexts } = setup();
    current.job = SEND;
    expect(await call('prepareTransfer', { transferId: 'swap', leaves: [requestLeaf('a'), requestLeaf('b')] })).toBe(
      'forwarded',
    );
    expect(await call('signFrost', [frostJob('a'), frostJob('b')])).toBe('forwarded');
    expect(await call('signFrost', [frostJob('c')])).toBe('forwarded');
    expect(frostContexts()).toEqual(['none', renewalOf(['c'])]);
  });

  it('names the leaves of a call before the device is asked, also when it refuses the call', async () => {
    const { bridge, call, frostContexts } = setup();
    bridge.call.mockImplementationOnce(async () => {
      throw new SignRefusedError('policy');
    });
    expect(await call('prepareClaim', claimRequest(['a']))).toBe('policy');
    expect(await call('signFrost', [frostJob('a')])).toBe('forwarded');
    expect(frostContexts()).toEqual(['none']);
  });

  it('starts every send with no leaves named, also after another send', async () => {
    const { call, current, frostContexts } = setup();
    current.job = SEND;
    expect(await call('prepareTransfer', { transferId: 'swap', leaves: [requestLeaf('a')] })).toBe('forwarded');
    current.job = { job: 'send', jobRef: 's2' };
    expect(await call('signFrost', [frostJob('a')])).toBe('forwarded');
    expect(frostContexts()).toEqual([renewalOf(['a'])]);
  });

  it('hands none with the refunds of a package the device signed, named before its publish, and one with others', async () => {
    const bridge = { call: jest.fn(async () => ({ shares: [] })) };
    const current = { job: SEND };
    const contextOf = jest.fn(async (_purpose: string, ids: readonly string[]) => renewalOf(ids) as never);
    const signers = proxySigners(
      bridge as unknown as SignBridge,
      ACCOUNT,
      IDENTITY,
      () => current.job,
      () => undefined,
      contextOf,
    );
    const frost = signers.spark.signFrost as (...rest: unknown[]) => Promise<unknown>;
    // The publish of a signed package: no `prepareTransfer` of this job, the device signed that request as the package.
    signers.namePackage(['a', 'b']);
    await frost([frostJob('a'), frostJob('b')]);
    // A leaf no call and no package of the job named is renewed as before.
    await frost([frostJob('c')]);
    // Another job starts with no leaves named: the names of a package hold only in the job that publishes it.
    current.job = { job: 'send', jobRef: 's2' };
    await frost([frostJob('a')]);
    const contexts = bridge.call.mock.calls.map((entry) =>
      (entry as unknown[]).length > 5 ? (entry as unknown[])[5] : 'none',
    );
    expect(contexts).toEqual(['none', renewalOf(['c']), renewalOf(['a'])]);
    expect(contextOf.mock.calls.map(([purpose, ids]) => [purpose, ids])).toEqual([
      ['renew', ['c']],
      ['renew', ['a']],
    ]);
  });

  it('starts every job with no leaves named', async () => {
    const { call, current, frostContexts } = setup();
    expect(await call('prepareClaim', claimRequest(['a']))).toBe('forwarded');
    current.job = SEND;
    expect(await call('signFrost', [frostJob('a')])).toBe('forwarded');
    current.job = CLAIM;
    expect(await call('signFrost', [frostJob('a')])).toBe('forwarded');
    expect(frostContexts()).toEqual([renewalOf(['a']), renewalOf(['a'])]);
  });

  it.each([
    ['a receive', { job: 'receive', jobRef: 'r1' }],
    ['the session', SESSION_JOB],
  ] as const)('writes no sign request for a renewal in %s, where the device signs none', async (_label, job) => {
    const { bridge, call, contextOf, current, refusals } = setup();
    current.job = job as SignJob;
    expect(await call('signFrost', [frostJob('a')])).toBe('renew-job');
    expect(bridge.call).not.toHaveBeenCalled();
    expect(contextOf).not.toHaveBeenCalled();
    expect(refusals).toEqual([{ method: 'signFrost', code: 'renew-job' }]);
  });

  it('writes no sign request for a renewal without a context, and reports the refusal', async () => {
    const { bridge, call, refusals } = setup(async () => undefined);
    expect(await call('signFrost', [frostJob('a')])).toBe('renew-context');
    expect(bridge.call).not.toHaveBeenCalled();
    expect(refusals).toEqual([{ method: 'signFrost', code: 'renew-context' }]);
  });

  it.each<[string, unknown]>([
    ['no list of jobs', 'x'],
    ['no jobs', []],
    ['a job that names no leaf', [frostJob('a'), { sighash: [1] }]],
  ])('forwards a signFrost with %s as it comes, without a context', async (_label, jobs) => {
    const { call, contextOf, frostContexts } = setup();
    expect(await call('signFrost', jobs)).toBe('forwarded');
    expect(frostContexts()).toEqual(['none']);
    expect(contextOf).not.toHaveBeenCalled();
  });

  it('forwards every signFrost as it comes when the proxy has no source of contexts', async () => {
    const { call, frostContexts } = setup(null);
    expect(await call('signFrost', [frostJob('a')])).toBe('forwarded');
    expect(frostContexts()).toEqual(['none']);
  });
});
