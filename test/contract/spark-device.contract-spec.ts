import path from 'node:path';
import renewalFixture from '../sync/spark/fixtures/spark-renewal-vectors.json';
import liveFixture from '../sync/spark/fixtures/claim-leaves-live.json';
import { transferLeaves, grpcWebFrames } from '../../src/sync/spark/claim-leaves';
import {
  SignBridge,
  SignJob,
  SignRefusedError,
  SignRequestStore,
  proxySigners,
} from '../../src/sync/spark/sign-bridge';
import {
  SWAP_MAX_SATS,
  claimContext,
  leafContext,
  minimalSwapLeaves,
  rawTransaction,
  renewContext,
  swapRefusal,
} from '../../src/sync/spark/sign-context';
import { storedFromRaw, storedTx, requestLeaf } from '../sync/spark/sign-context.fixtures';

/**
 * The contract between the sync service and the device (Full-Stack test of the sign contexts, without a network): the
 * sign contexts this service builds are read and checked by the real device code of `@dfx.swiss/wallet` and
 * `@dfx.swiss/core`, built from the packages repository and named by `SPARK_DEVICE_PACKAGES` (the root of a checkout
 * with `packages/core/dist` and `packages/wallet/dist`; `npm run test:spark-contract`). For a send, a leaf swap, a
 * claim and a renewal:
 *
 * - honest: the context the proxy builds from the leaves as SDK 0.28.3 stores or receives them makes the device build
 *   exactly the hashes the SDK asks it to sign (the SDK's own vectors, or the transactions of a real claim), so the
 *   device signs;
 * - tampered: a context changed in one field, in one byte, or in its form makes the device refuse: it cannot read
 *   the context, or it builds hashes the SDK's FROST jobs do not match.
 *
 * The device code is the code of the device rule (the strict decoders, the builders and the sighash rule the
 * `SparkDeviceSession` calls), not a copy.
 */

const root = process.env.SPARK_DEVICE_PACKAGES;
if (!root) {
  throw new Error('SPARK_DEVICE_PACKAGES must name a built checkout of the packages repository');
}
/** Loads a file of the packages checkout through Jest, which transpiles it (jest.contract.config.js). */
const load = (file: string) => jest.requireActual(file);
/* The device packages, typed loosely: their types live in the other repository. */
type Fn = (...args: any[]) => any;
const core = load(path.join(root, 'packages/core/src/index.ts')) as Record<string, Fn>;
const device = load(path.join(root, 'packages/wallet/src/index.ts')) as Record<string, any>;

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');

/** The FROST jobs the SDK asks the device to sign: one per hash, for the leaf and its verifying key. */
const sdkJobs = (leafId: string, verifyingKey: string, sighashes: readonly string[], adaptor = false) =>
  sighashes.map((sighash) => ({
    derivation: { type: 'signingLeaf', leafId: { id: leafId } },
    sighash: [...bytes(sighash)],
    verifyingKey: [...bytes(verifyingKey)],
    ...(adaptor ? { adaptorPublicKey: [...bytes(`02${'11'.repeat(32)}`)] } : {}),
    adaptorV2: false,
  }));

/** Whether the device's sighash rule, given `expected`, signs `jobs` in one job: `signed` or `refused`. */
function decide(expected: () => unknown[], jobs: unknown[]): string {
  let built: unknown[];
  try {
    built = expected();
  } catch (error) {
    const { mismatch, code } = error as { mismatch?: string; code?: string };
    return `refused: ${mismatch ?? code ?? 'error'}`;
  }
  const rule = new device.SparkSighashRule();
  rule.expect('claim', null, built);
  return rule.allows('claim', null, jobs) ? 'signed' : 'refused: hash';
}

/** A copy of `context` with one leaf field changed. */
function withLeaf(context: unknown, change: Record<string, unknown>): unknown {
  const copy = JSON.parse(JSON.stringify(context)) as { leaves: Record<string, unknown>[] };
  copy.leaves[0] = { ...copy.leaves[0], ...change };
  return copy;
}

/** Hex with one byte changed at `offset` (counted in bytes). */
function flip(value: string, offset: number): string {
  const changed = Buffer.from(value, 'hex');
  changed[offset] ^= 0x01;
  return changed.toString('hex');
}

describe('the device packages under test', () => {
  it('are the device rule this service is built against', () => {
    for (const name of [
      'sparkExpectedSighashes',
      'sparkRenewalSighashes',
      'checkSparkSendValue',
      'checkSparkSwapValue',
      'sparkKeyScript',
      'sparkHtlcScript',
      'sparkClaimSequences',
      'buildSparkRefunds',
    ]) {
      expect([name, typeof device[name]]).toEqual([name, 'function']);
    }
    expect(typeof device.SparkSighashRule).toBe('function');
    expect(typeof core.decodeWalletSparkSignContext).toBe('function');
    expect(typeof core.decodeWalletSparkRenewContext).toBe('function');
    expect(Number(device.SPARK_SWAP_MAX_SATS)).toBe(SWAP_MAX_SATS);
  });
});

// --- Send and swap: the SDK's refund vectors --------------------------------------------------------------------------

const refundVectors = load(path.join(root, 'packages/wallet/src/__tests__/fixtures/spark-refund-vectors.json')) as {
  vectors: {
    name: string;
    value: number;
    oldSequence: number;
    verifyingKey: string;
    receiverKey: string;
    identityKey: string;
    paymentHash: string | null;
    nodeTx: string;
    directTx: string | null;
    refunds: Record<'cpfp' | 'direct' | 'directFromCpfp', { tx: string; sighash: string } | null>;
  }[];
};
type RefundVector = (typeof refundVectors.vectors)[number];

/** The stored `TreeNode` of a refund vector's leaf, as the SDK keeps it in its leaf store. */
const storedRefundLeaf = (vector: RefundVector, id: string) => ({
  id,
  tree_id: 'tree',
  value: vector.value,
  node_tx: storedFromRaw(vector.nodeTx),
  refund_tx: storedTx(vector.value, vector.oldSequence),
  direct_tx: vector.directTx === null ? null : storedFromRaw(vector.directTx),
  verifying_public_key: vector.verifyingKey,
  status: 'Available',
});

const sdkHashes = (vector: RefundVector) =>
  (['cpfp', 'direct', 'directFromCpfp'] as const).flatMap((variant) => vector.refunds[variant]?.sighash ?? []);

/** The script the refunds of `vector` pay: the HTLC of a Lightning send, or the key of the receiver. */
const scriptOf = (vector: RefundVector) =>
  vector.paymentHash === null
    ? device.sparkKeyScript(bytes(vector.receiverKey))
    : device.sparkHtlcScript(bytes(vector.paymentHash), bytes(vector.receiverKey), bytes(vector.identityKey));

describe('send: the context of a package', () => {
  it.each(refundVectors.vectors.map((vector) => [vector.name, vector] as const))(
    'honest (%s): the device signs exactly the refunds the SDK builds, for exactly the value',
    (_name, vector) => {
      const leaves = leafContext('send', ['leaf-1'], new Map([['leaf-1', storedRefundLeaf(vector, 'leaf-1')]]));
      const context = leaves?.context;
      expect(core.decodeWalletSparkSignContext(context)).toEqual(context);
      const build = (value: unknown) =>
        device.sparkExpectedSighashes({
          context: value,
          purpose: 'send',
          leafIds: ['leaf-1'],
          script: () => scriptOf(vector),
          htlc: vector.paymentHash !== null,
        });
      expect(decide(() => build(context).expected, sdkJobs('leaf-1', vector.verifyingKey, sdkHashes(vector)))).toBe(
        'signed',
      );
      // The value the proxy read is the value the device reads: the package value rule holds on both sides.
      expect(leaves?.values).toEqual([vector.value]);
      expect(() => device.checkSparkSendValue(build(context).values, vector.value)).not.toThrow();
    },
  );

  it.each(refundVectors.vectors.map((vector) => [vector.name, vector] as const))(
    'tampered (%s): the device signs none of the SDK hashes for a context changed anywhere',
    (_name, vector) => {
      const context = leafContext('send', ['leaf-1'], new Map([['leaf-1', storedRefundLeaf(vector, 'leaf-1')]]))
        ?.context as { leaves: { nodeTx: string }[] };
      const jobs = sdkJobs('leaf-1', vector.verifyingKey, sdkHashes(vector));
      const build = (value: unknown) => () =>
        device.sparkExpectedSighashes({
          context: value,
          purpose: 'send',
          leafIds: ['leaf-1'],
          script: () => scriptOf(vector),
          htlc: vector.paymentHash !== null,
        }).expected;
      const nodeTx = context.leaves[0].nodeTx;
      const tampered: [string, unknown][] = [
        ['the outpoint of the node transaction', withLeaf(context, { nodeTx: flip(nodeTx, 5) })],
        ['the value of the leaf', withLeaf(context, { nodeTx: flip(nodeTx, 4 + 1 + 36 + 1 + 4 + 1) })],
        ['the refund sequence', withLeaf(context, { refundSequence: vector.oldSequence + 100 })],
        ['the verifying key', withLeaf(context, { verifyingKey: `02${'aa'.repeat(32)}` })],
        ['an extra field', withLeaf(context, { value: vector.value })],
        ['upper-case hex', withLeaf(context, { nodeTx: nodeTx.toUpperCase() })],
        ['the sequence as text', withLeaf(context, { refundSequence: String(vector.oldSequence) })],
        ['another purpose', { ...context, purpose: 'claim' }],
        ['another leaf', withLeaf(context, { leafId: 'leaf-2' })],
        ['no context', undefined],
      ];
      for (const [label, value] of tampered) {
        expect([label, decide(build(value), jobs)]).not.toEqual([label, 'signed']);
      }
    },
  );
});

describe('swap: the context of a leaf swap and its value', () => {
  const plain = refundVectors.vectors.filter((vector) => vector.paymentHash === null);

  it.each(plain.map((vector) => [vector.name, vector] as const))(
    'honest (%s): the device signs the refunds to the service provider, the cpfp one with an adaptor',
    (_name, vector) => {
      const context = leafContext(
        'swap',
        ['leaf-1'],
        new Map([['leaf-1', storedRefundLeaf(vector, 'leaf-1')]]),
      )?.context;
      const built = () =>
        device.sparkExpectedSighashes({
          context,
          purpose: 'swap',
          leafIds: ['leaf-1'],
          script: () => device.sparkKeyScript(bytes(vector.receiverKey)),
        }).expected;
      const cpfp = vector.refunds.cpfp?.sighash as string;
      const others = sdkHashes(vector).filter((hash) => hash !== cpfp);
      const jobs = [
        ...sdkJobs('leaf-1', vector.verifyingKey, [cpfp], true),
        ...sdkJobs('leaf-1', vector.verifyingKey, others),
      ];
      expect(decide(built, jobs)).toBe('signed');
      // An adaptor on any other refund is refused.
      expect(decide(built, sdkJobs('leaf-1', vector.verifyingKey, others, true))).toBe('refused: hash');
      // A swap context is no package context.
      const asSend = () =>
        device.sparkExpectedSighashes({
          context,
          purpose: 'send',
          leafIds: ['leaf-1'],
          script: () => device.sparkKeyScript(bytes(vector.receiverKey)),
        }).expected;
      expect(decide(asSend, jobs)).toBe('refused: purpose');
    },
  );

  it('asks the device for a swap only where the device takes it: the cap and the minimal set agree', () => {
    const totals = [1, 600, 1003, 999_999, 1_000_000, 1_000_001];
    const sets = [
      [1_000_000],
      [1_000_001],
      [2, 600, 500],
      [600, 500],
      [500_000, 500_000],
      [500_000, 500_001],
      [1, 1, 1],
      [999_999, 2],
      [4, 8, 16, 32, 64, 128, 256, 512, 1024],
    ];
    let compared = 0;
    for (const set of sets) {
      for (const total of totals) {
        if (set.reduce((sum, value) => sum + value, 0) < total) {
          continue;
        }
        // The proxy trims the swap first, then asks only when it would not refuse it itself.
        const kept = minimalSwapLeaves(set, total).map((index) => set[index]);
        const sum = kept.reduce((all, value) => all + value, 0);
        const proxy = swapRefusal(kept, total) ?? 'asks';
        let deviceAnswer = 'signs';
        try {
          device.checkSparkSwapValue(kept.map(BigInt), total, sum);
        } catch (error) {
          deviceAnswer = (error as { mismatch: string }).mismatch;
        }
        expect([set, total, proxy]).toEqual([set, total, deviceAnswer === 'signs' ? 'asks' : deviceAnswer]);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(30);
  });
});

// --- Claim: the leaves of a real transfer -----------------------------------------------------------------------------

describe('claim: the context of a pending transfer, from the coordinator', () => {
  type Stored = { id: string; node_tx: unknown; refund_tx: Record<string, unknown> } & Record<string, unknown>;

  it.each(liveFixture.queries.map((query) => [query.what, query] as const))(
    'honest (%s): the device builds the refunds the SDK signed for the claim',
    (_what, query) => {
      const frames = grpcWebFrames(Buffer.from(query.responseBody, 'hex'));
      const entries = transferLeaves(frames?.messages[0] as Buffer, query.transferId);
      const stored = query.storedLeaves as unknown as Stored[];
      const ids = stored.map((leaf) => leaf.id);
      const context = claimContext(ids, entries);
      expect(core.decodeWalletSparkSignContext(context)).toEqual(context);
      for (const leaf of stored) {
        // The claimed leaf's refunds pay the wallet's own key of the leaf, which the device asks its own signer for;
        // here it is read from the refund the SDK stored after the claim.
        const refund = leaf.refund_tx as { input: Record<string, unknown>[]; output: { script_pubkey: string }[] };
        const script = bytes(refund.output[0].script_pubkey);
        const built = device.sparkExpectedSighashes({
          context: { purpose: 'claim', leaves: context?.leaves.filter((entry) => entry.leafId === leaf.id) },
          purpose: 'claim',
          leafIds: [leaf.id],
          script: () => script,
        });
        const unsigned = { ...refund, input: refund.input.map((input) => ({ ...input, witness: [] })) };
        const sequences = device.sparkClaimSequences(
          (context?.leaves.find((entry) => entry.leafId === leaf.id) as { refundSequence: number }).refundSequence,
        );
        const refunds = device.buildSparkRefunds({
          nodeTx: bytes(rawTransaction(leaf.node_tx)?.toString('hex') as string),
          sequences,
          script,
        }) as { variant: string; tx: Uint8Array; sighash: Uint8Array }[];
        const cpfp = refunds.find((item) => item.variant === 'cpfp') as { tx: Uint8Array; sighash: Uint8Array };
        // The device's cpfp refund is, byte for byte, the refund the SDK and the operators completed in the claim.
        expect(hex(cpfp.tx)).toBe(rawTransaction(unsigned)?.toString('hex'));
        expect(built.expected.map((entry: { sighash: string }) => entry.sighash)).toContain(hex(cpfp.sighash));
      }
    },
  );

  it('tampered: a claim context of another refund sequence or another node transaction gives other hashes', () => {
    const query = liveFixture.queries[0];
    const frames = grpcWebFrames(Buffer.from(query.responseBody, 'hex'));
    const entries = transferLeaves(frames?.messages[0] as Buffer, query.transferId);
    const leaf = (query.storedLeaves as unknown as Stored[])[0];
    const context = claimContext([leaf.id], entries) as { leaves: { nodeTx: string; refundSequence: number }[] };
    const script = bytes((leaf.refund_tx as { output: { script_pubkey: string }[] }).output[0].script_pubkey);
    // The hashes the device builds, or none when it cannot read or build the context (it then refuses the request).
    const hashes = (value: unknown): string[] => {
      try {
        return device
          .sparkExpectedSighashes({ context: value, purpose: 'claim', leafIds: [leaf.id], script: () => script })
          .expected.map((entry: { sighash: string }) => entry.sighash);
      } catch {
        return [];
      }
    };
    const honest = hashes(context);
    expect(honest).toHaveLength(2);
    const nodeTx = context.leaves[0].nodeTx;
    const changed = [
      withLeaf(context, { refundSequence: context.leaves[0].refundSequence + 100 }),
      // The outpoint the node transaction spends (after version, the witness marker and the input count).
      withLeaf(context, { nodeTx: flip(nodeTx, 4 + 2 + 1 + 3) }),
      withLeaf(context, { nodeTx: flip(nodeTx, 6) }),
      withLeaf(context, { extra: 1 }),
      withLeaf(context, { verifyingKey: `03${'cd'.repeat(32)}` }),
    ];
    for (const value of changed) {
      expect(hashes(value).filter((hash: string) => honest.includes(hash))).toEqual([]);
    }
  });
});

// --- Renewal: the SDK's renewal vectors -------------------------------------------------------------------------------

describe('renewal: the renewal context of a leaf', () => {
  type Vector = (typeof renewalFixture.vectors)[number];
  const stored = (vector: Vector) => ({
    id: 'leaf-r',
    tree_id: 'tree',
    value: vector.value,
    parent_node_id: 'parent-1',
    node_tx: storedFromRaw(vector.nodeTx),
    refund_tx: storedTx(vector.value, vector.refundSequence),
    direct_tx: vector.directTx === null ? null : storedFromRaw(vector.directTx),
    verifying_public_key: vector.verifyingKey,
    status: vector.returned ? 'Returned' : 'Available',
  });
  const parent = (vector: Vector) => ({ id: 'parent-1', node_tx: storedFromRaw(vector.parentNodeTx) });
  const contextOf = (vector: Vector) =>
    renewContext(['leaf-r'], new Map([['leaf-r', stored(vector)]]), new Map([['leaf-r', parent(vector)]]));
  const build =
    (vector: Vector, value: unknown, ownKey = vector.ownKey) =>
    () =>
      device.sparkRenewalSighashes({ context: value, ownKey: () => bytes(ownKey) });
  const jobsOf = (vector: Vector) =>
    sdkJobs(
      'leaf-r',
      vector.verifyingKey,
      vector.jobs.map((job) => job.sighash),
    );

  it.each(renewalFixture.vectors.map((vector) => [vector.name, vector] as const))(
    'honest (%s): the device builds exactly the renewal the SDK signs, and signs it',
    (_name, vector) => {
      const context = contextOf(vector);
      expect(core.decodeWalletSparkRenewContext(context)).toEqual(context);
      expect(decide(build(vector, context), jobsOf(vector))).toBe('signed');
    },
  );

  it.each(renewalFixture.vectors.map((vector) => [vector.name, vector] as const))(
    'tampered (%s): the device signs no renewal of a context changed anywhere, or to another key',
    (_name, vector) => {
      const context = contextOf(vector) as { leaves: Record<string, unknown>[] };
      const leaf = context.leaves[0] as { nodeTx: string; kind: string; parentNodeTx?: string };
      const otherKind = vector.kind === 'refund' ? 'node' : 'refund';
      const tampered: [string, unknown, string?][] = [
        ['another kind', withLeaf(context, { kind: otherKind, parentNodeTx: vector.parentNodeTx })],
        ['the node transaction', withLeaf(context, { nodeTx: flip(leaf.nodeTx, 5) })],
        ['the verifying key', withLeaf(context, { verifyingKey: `02${'aa'.repeat(32)}` })],
        ['an extra field', withLeaf(context, { value: 1 })],
        ['the purpose of a claim', { ...context, purpose: 'claim' }],
        ['the refunds to another key', context, `02${'99'.repeat(32)}`],
      ];
      // Only the decrement builds on the refund the leaf has; the other kinds start their refunds anew at the initial
      // timelock, so the refund sequence decides nothing of what they sign.
      if (vector.kind === 'decrement') {
        tampered.push(['the refund sequence', withLeaf(context, { refundSequence: vector.refundSequence + 100 })]);
      }
      if (leaf.parentNodeTx) {
        tampered.push(['the parent', withLeaf(context, { parentNodeTx: flip(leaf.parentNodeTx, 5) })]);
        const withoutParent = { ...context.leaves[0] };
        delete withoutParent.parentNodeTx;
        tampered.push(['no parent', { purpose: 'renew', leaves: [withoutParent] }]);
      } else {
        tampered.push(['a parent it does not build on', withLeaf(context, { parentNodeTx: vector.parentNodeTx })]);
      }
      for (const [label, value, key] of tampered) {
        expect([label, decide(build(vector, value, key ?? vector.ownKey), jobsOf(vector))]).not.toEqual([
          label,
          'signed',
        ]);
      }
    },
  );
});

// --- The proxy signer: the bytes on their way -------------------------------------------------------------------------

describe('the sign request the proxy writes', () => {
  const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
  const IDENTITY = `02${'ab'.repeat(32)}`;

  /** Proxy signers on the real bridge whose store keeps each sign request as the endpoint hands it to the device. */
  function written(source: Parameters<typeof proxySigners>[5], job: SignJob) {
    const requests: unknown[] = [];
    const store = {
      insert: jest.fn(async (...args: unknown[]) => {
        requests.push(JSON.parse(JSON.stringify(args[4])));
        return `r${requests.length}`;
      }),
      read: jest.fn(async () => ({ status: 'answered', answer: { shares: [] }, refusal_code: null })),
    };
    const bridge = new SignBridge(store as unknown as SignRequestStore, {
      signTimeoutMs: 1000,
      loginSignTimeoutMs: 1000,
    });
    const signers = proxySigners(
      bridge,
      ACCOUNT,
      IDENTITY,
      () => job,
      () => undefined,
      source,
    );
    return { signers, requests };
  }

  it('carries a swap context and a renewal context through the bridge so that the device reads them unchanged', async () => {
    const vector = refundVectors.vectors[0];
    const renewal = renewalFixture.vectors[0];
    const swapLeaf = storedRefundLeaf(vector, 'leaf-s');
    const source = async (purpose: string, ids: readonly string[]) =>
      purpose === 'renew'
        ? renewContext(
            ids,
            new Map([
              [
                'leaf-r',
                {
                  id: 'leaf-r',
                  parent_node_id: 'p',
                  node_tx: storedFromRaw(renewal.nodeTx),
                  refund_tx: storedTx(renewal.value, renewal.refundSequence),
                  direct_tx: renewal.directTx === null ? null : storedFromRaw(renewal.directTx),
                  verifying_public_key: renewal.verifyingKey,
                  status: 'Available',
                },
              ],
            ]),
            new Map([['leaf-r', { id: 'p', node_tx: storedFromRaw(renewal.parentNodeTx) }]]),
          )
        : leafContext('swap', ids, new Map([['leaf-s', swapLeaf]]))?.context;
    const { signers, requests } = written(source as never, { job: 'send', jobRef: 's1' });
    await (signers.spark.prepareTransfer as (request: unknown) => Promise<unknown>)({
      transferId: 'swap',
      leaves: [requestLeaf('leaf-s')],
    });
    await (signers.spark.signFrost as (jobs: unknown) => Promise<unknown>)(
      sdkJobs(
        'leaf-r',
        renewal.verifyingKey,
        renewal.jobs.map((job) => job.sighash),
      ),
    );
    const [swap, renew] = requests as { context: unknown }[];
    expect(core.decodeWalletSparkSignContext(swap.context)).toEqual(swap.context);
    expect(core.decodeWalletSparkRenewContext(renew.context)).toEqual(renew.context);
    // And the renewal the device builds from the request as written is the one the SDK signs.
    const rule = new device.SparkSighashRule();
    rule.expect(
      'send',
      's1',
      device.sparkRenewalSighashes({ context: renew.context, ownKey: () => bytes(renewal.ownKey) }),
    );
    expect(
      rule.allows(
        'send',
        's1',
        sdkJobs(
          'leaf-r',
          renewal.verifyingKey,
          renewal.jobs.map((job) => job.sighash),
        ),
      ),
    ).toBe(true);
  });

  it('writes no sign request the device would refuse for a missing context', async () => {
    const { signers, requests } = written(async () => undefined, { job: 'claim', jobRef: null });
    const refused = await (signers.spark.signFrost as (jobs: unknown) => Promise<unknown>)(
      sdkJobs('leaf-r', `02${'cd'.repeat(32)}`, ['00'.repeat(32)]),
    ).catch((error: unknown) => (error as SignRefusedError).code);
    expect(refused).toBe('renew-context');
    expect(requests).toEqual([]);
  });
});
