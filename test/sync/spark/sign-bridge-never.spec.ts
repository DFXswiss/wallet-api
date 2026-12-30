import { SESSION_JOB, SignBridge, SignJob, SignRefusedError, proxySigners } from '../../../src/sync/spark/sign-bridge';

/**
 * The calls the device never signs (`NEVER` of the sign policy of `@dfx.swiss/wallet`): the device refuses each of them
 * in every job, so a sign request for one of them only costs the device a round trip. The proxy writes none.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;

/** Exactly the methods of the device's list, spelled out here so that a change of either list shows. */
const NEVER = [
  'getStaticDepositPublicKey',
  'prepareStaticDeposit',
  'prepareStaticDepositClaim',
  'startStaticDepositRefund',
  'signStaticDepositRefund',
  'startWatchtowerExitRecovery',
  'signWatchtowerExitRecovery',
  'prepareTokenTransaction',
  'signSparkInvoice',
  'signLeafRefundSpend',
];

const JOBS: SignJob[] = [
  { job: 'receive', jobRef: 'r1' },
  { job: 'send', jobRef: 's1' },
  { job: 'claim', jobRef: null },
  SESSION_JOB,
];

function setup() {
  const bridge = { call: jest.fn(async () => ({ bytes: [9] })) };
  const current = { job: JOBS[0] };
  const refusals: unknown[] = [];
  const signers = proxySigners(
    bridge as unknown as SignBridge,
    ACCOUNT,
    IDENTITY,
    () => current.job,
    (refusal) => refusals.push(refusal),
  );
  return { bridge, signers, current, refusals };
}

const outcomeOf = (call: Promise<unknown>) =>
  call.then(
    () => 'forwarded',
    (error: unknown) => (error instanceof SignRefusedError ? error.code : `threw ${String(error)}`),
  );

describe('the calls the device never signs', () => {
  it('writes no sign request for any of them, in any job, with any arguments', async () => {
    const { bridge, signers, current } = setup();
    const outcomes: string[] = [];
    const argsOf = [
      [{ index: 0, userStatement: [1, 2], invoiceHash: [3] }],
      [{ leafId: { id: 'leaf-1' }, message: [1, 2, 3] }],
      [],
      ['a', 1],
    ];
    for (const job of JOBS) {
      current.job = job;
      for (const method of NEVER) {
        for (const args of argsOf) {
          const outcome = await outcomeOf((signers.spark[method] as (...rest: unknown[]) => Promise<unknown>)(...args));
          outcomes.push(`${job.job} ${method}: ${outcome}`);
        }
      }
    }
    // The three methods that sign a user statement need bytes there first (`not-bytes`); everything else is refused
    // as never signed.
    const statements = ['prepareStaticDepositClaim', 'startStaticDepositRefund', 'startWatchtowerExitRecovery'];
    expect(outcomes).toEqual(
      JOBS.flatMap((job) =>
        NEVER.flatMap((method) =>
          argsOf.map(
            (_, index) =>
              `${job.job} ${method}: ${statements.includes(method) && index > 0 ? 'not-bytes' : 'never-signed'}`,
          ),
        ),
      ),
    );
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('refuses signSparkInvoice and signLeafRefundSpend without a sign request, with the code of the refusal', async () => {
    const { bridge, signers, current } = setup();
    current.job = { job: 'send', jobRef: 's1' };
    const invoice = signers.spark.signSparkInvoice as (request: unknown) => Promise<unknown>;
    const spend = signers.spark.signLeafRefundSpend as (...args: unknown[]) => Promise<unknown>;
    expect(await outcomeOf(invoice({ invoiceHash: Array.from({ length: 32 }, () => 7) }))).toBe('never-signed');
    expect(
      await outcomeOf(
        spend(
          { id: 'leaf-1' },
          Array.from({ length: 32 }, () => 7),
        ),
      ),
    ).toBe('never-signed');
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('still forwards the calls the device does sign', async () => {
    const { bridge, signers } = setup();
    await (signers.spark.signFrost as (jobs: unknown) => Promise<unknown>)([]);
    await (signers.spark.prepareLightningReceive as (request: unknown) => Promise<unknown>)({ amount: 1 });
    expect(bridge.call.mock.calls.map((call) => (call as unknown[])[3])).toEqual([
      'signFrost',
      'prepareLightningReceive',
    ]);
  });
});
