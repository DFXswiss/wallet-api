import {
  BREEZ_SIGNER_METHODS,
  SPARK_SIGNER_METHODS,
  SignBridge,
  SignRefusedError,
  SignRequestStore,
  SignTimeoutError,
  currentJob,
  proxySigners,
  runInJob,
} from '../../../src/sync/spark/sign-bridge';
import { RecordingDb } from '../support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;
const NOW = 1_800_000_000_000;

describe('sign job context', () => {
  it('is the session job outside a job and the given job inside', async () => {
    expect(currentJob()).toEqual({ job: 'session', jobRef: null });
    await runInJob({ job: 'send', jobRef: 'r1' }, async () => {
      await Promise.resolve();
      expect(currentJob()).toEqual({ job: 'send', jobRef: 'r1' });
    });
  });
});

describe('SignRequestStore', () => {
  it('inserts, reads, expires and purges sign requests', async () => {
    const db = new RecordingDb((sql) =>
      sql.startsWith('INSERT') ? [{ id: 'id-1' }] : sql.includes('RETURNING') ? [{}, {}] : [],
    );
    const store = new SignRequestStore(db);
    const expires = new Date(NOW);
    expect(
      await store.insert(ACCOUNT, { job: 'claim', jobRef: null }, 'spark', 'prepareClaim', { args: [] }, expires),
    ).toBe('id-1');
    expect(db.calls[0].params).toEqual([ACCOUNT, 'claim', null, 'spark', 'prepareClaim', '{"args":[]}', expires]);
    expect(await store.read('id-1')).toBeUndefined();
    expect(db.calls[1].params).toEqual(['id-1']);
    expect(await store.expireOverdue()).toBe(2);
    await store.purge();
    expect(db.calls[3].sql).toContain('DELETE FROM "spark_sign_request"');
  });
});

type Row = { status: string; answer?: unknown; refusal_code?: string | null } | undefined;

function bridgeWith(rows: Row[], options = { signTimeoutMs: 1000, loginSignTimeoutMs: 300, pollMs: 100 }) {
  const clock = { now: NOW };
  const sleeps: number[] = [];
  const store = {
    insert: jest.fn(async () => 'id-1'),
    read: jest.fn(async () => (rows.length > 1 ? rows.shift() : rows[0])),
  };
  const bridge = new SignBridge(
    store as unknown as SignRequestStore,
    options,
    () => clock.now,
    async (ms) => {
      sleeps.push(ms);
      clock.now += ms;
    },
  );
  return { bridge, store, sleeps };
}

describe('SignBridge', () => {
  it('puts the call into the database with its job and returns the decoded answer', async () => {
    const { bridge, store, sleeps } = bridgeWith([
      { status: 'pending' },
      { status: 'answered', answer: { bytes: [1], challenge: { $bytes: 'ff' } } },
    ]);
    const answer = await runInJob({ job: 'receive', jobRef: 'r1' }, () =>
      bridge.call(ACCOUNT, 'spark', 'prepareLightningReceive', [new Uint8Array([7]), 3n]),
    );
    expect(answer).toEqual({ bytes: [1], challenge: new Uint8Array([255]) });
    expect(store.insert).toHaveBeenCalledWith(
      ACCOUNT,
      { job: 'receive', jobRef: 'r1' },
      'spark',
      'prepareLightningReceive',
      { args: [{ $bytes: '07' }, { $bigint: '3' }] },
      new Date(NOW + 1000),
    );
    expect(sleeps).toEqual([100]);
  });

  it('gives the operator login the shorter time', async () => {
    const { bridge, store } = bridgeWith([{ status: 'answered', answer: null }]);
    await bridge.call(ACCOUNT, 'spark', 'signAuthenticationChallenge', []);
    expect((store.insert.mock.calls[0] as unknown[])[5]).toEqual(new Date(NOW + 300));
  });

  it('throws the refusal code of the device, or a generic one', async () => {
    await expect(
      bridgeWith([{ status: 'refused', refusal_code: 'policy' }]).bridge.call(ACCOUNT, 'spark', 'x', []),
    ).rejects.toEqual(new SignRefusedError('policy'));
    const error = (await bridgeWith([{ status: 'refused', refusal_code: null }])
      .bridge.call(ACCOUNT, 'breez', 'x', [])
      .catch((caught: unknown) => caught)) as SignRefusedError;
    expect(error).toBeInstanceOf(SignRefusedError);
    expect(error.code).toBe('refused');
  });

  it.each([
    ['the request expired', [{ status: 'expired' }]],
    ['the request is gone', [undefined]],
    ['the device does not answer in time', [{ status: 'pending' }]],
  ])('times out when %s', async (_label, rows) => {
    const { bridge, sleeps } = bridgeWith(rows as Row[]);
    await expect(bridge.call(ACCOUNT, 'spark', 'signFrost', [])).rejects.toBeInstanceOf(SignTimeoutError);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(1000);
  });

  it('uses the real clock, pause and poll interval when none is given', async () => {
    const store = { insert: jest.fn(async () => 'id-1'), read: jest.fn() };
    store.read.mockResolvedValueOnce({ status: 'pending' }).mockResolvedValue({ status: 'answered', answer: 1 });
    const bridge = new SignBridge(store as unknown as SignRequestStore, {
      signTimeoutMs: 5000,
      loginSignTimeoutMs: 1000,
    });
    await expect(bridge.call(ACCOUNT, 'spark', 'signFrost', [])).resolves.toBe(1);
  });
});

describe('proxy signers', () => {
  function setup() {
    const bridge = { call: jest.fn(async (..._args: unknown[]) => ({ bytes: [9] })) };
    const signers = proxySigners(bridge as unknown as SignBridge, ACCOUNT, IDENTITY);
    return { bridge, signers };
  }

  it('answers the identity from the session without asking the device, and says it is remote', async () => {
    const { bridge, signers } = setup();
    expect((signers.spark.isRemote as () => boolean)()).toBe(true);
    await expect((signers.spark.getIdentityPublicKey as () => Promise<unknown>)()).resolves.toEqual({
      bytes: [...Buffer.from(IDENTITY, 'hex')],
    });
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('forwards every other Spark and Breez method to the device', async () => {
    const { bridge, signers } = setup();
    for (const method of SPARK_SIGNER_METHODS.filter((name) => name !== 'getPublicKeyForLeaf')) {
      await (signers.spark[method] as (...args: unknown[]) => Promise<unknown>)('a', 1);
      expect(bridge.call).toHaveBeenLastCalledWith(ACCOUNT, 'spark', method, ['a', 1]);
    }
    for (const method of BREEZ_SIGNER_METHODS) {
      await (signers.breez[method] as (...args: unknown[]) => Promise<unknown>)('m');
      expect(bridge.call).toHaveBeenLastCalledWith(ACCOUNT, 'breez', method, ['m']);
    }
  });

  it('asks the device for a leaf key once and keeps it', async () => {
    const { bridge, signers } = setup();
    const leafKey = signers.spark.getPublicKeyForLeaf as (leaf: { id: string }) => Promise<unknown>;
    await expect(leafKey({ id: 'leaf-1' })).resolves.toEqual({ bytes: [9] });
    await expect(leafKey({ id: 'leaf-1' })).resolves.toEqual({ bytes: [9] });
    await leafKey({ id: 'leaf-2' });
    expect(bridge.call.mock.calls.filter((call) => call[2] === 'getPublicKeyForLeaf')).toHaveLength(2);
  });
});
