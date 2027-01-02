import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { EvmFollowedVersion, nextStep } from '../../../src/evm/evm-payment-states';
import { AlchemyProvider } from '../../../src/sync/evm/alchemy-provider';
import type { ComputeBudget } from '../../../src/sync/evm/compute-budget';
import { EvmBroadcastJob } from '../../../src/sync/evm/evm-broadcast.job';
import { EvmRpcClient } from '../../../src/sync/evm/evm-rpc-client';
import { SyncMetrics } from '../../../src/sync/metrics';

// The last decision before a payment is sent, which has to come after the wait for the budget. The same against Postgres
// and the simulator is in evm-payments.db-spec.ts.

const HEAD = { height: 100, hash: `0x${'aa'.repeat(32)}`, time: new Date(0) };
const original: EvmFollowedVersion = {
  id: '1',
  version: 0,
  status: 'broadcast',
  sent: true,
  height: null,
  endedHeight: null,
};
const cancellation: EvmFollowedVersion = { ...original, id: '2', version: 1, status: 'queued', sent: false };

/**
 * The job with one payment in memory and the deployed client of the provider, which knows no transaction. `inWait` is
 * what happens while the request that sends waits for the budget.
 */
function broadcaster(versions: EvmFollowedVersion[], inWait: () => void) {
  const sent: string[] = [];
  const outcomes: unknown[] = [];
  const payment = { id: '1', hash: '0x01', raw: '0x02', from: '0xa1', nonce: '1', attempts: 0, ageMs: 0 };
  const isQueued = versions[0].status === 'queued';
  const taken = [{ ...payment, status: versions[0].status }];
  const store = {
    followBlocks: async () => 0,
    takeQueued: async () => (isQueued ? (taken.shift() ?? null) : null),
    takeConfirmable: async () => null as null,
    unseen: async () => (isQueued ? [] : taken),
    nextStep: async () => nextStep(versions, '1'),
    maySend: async () => nextStep(versions, '1') === 'send',
    saveUnsent: async (_id: string, outcome: object) => void outcomes.push(outcome),
    saveUnseen: async (_id: string, nextMs: number) => void outcomes.push({ nextMs }),
    saveSent: async (_network: string, _payment: object, outcome: object) => void outcomes.push(outcome),
    versionsOf: async () => [] as unknown[],
    pending: async () => ({ queued: 0, broadcast: 0, oldestSeconds: 0, nextMs: null as null }),
  };
  let next = '';
  const budget = {
    take: async () => {
      if (next === 'eth_sendRawTransaction') {
        inWait();
      }
    },
  } as unknown as ComputeBudget;
  const rpc = new EvmRpcClient({
    network: 'Base',
    url: 'https://provider.example',
    use: 'payment',
    budget,
    fetchImpl: async (_url, init) => {
      const { id, method, params } = JSON.parse(String(init.body));
      if (method === 'eth_sendRawTransaction') {
        sent.push(params[0]);
      }
      const result = method === 'eth_sendRawTransaction' ? `0x${'01'.repeat(32)}` : null;
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }));
    },
  });
  const requestIf = rpc.requestIf.bind(rpc);
  jest.spyOn(rpc, 'requestIf').mockImplementation((method, params, isWanted) => {
    next = method;
    return requestIf(method, params, isWanted);
  });
  const job = new EvmBroadcastJob({
    network: EVM_NETWORKS.Base,
    chainId: EVM_NETWORKS.Base.chainId,
    store: store as never,
    provider: new AlchemyProvider(EVM_NETWORKS.Base, rpc),
    isConfirmed: () => true,
    wake: { in: () => undefined },
    metrics: new SyncMetrics(),
    log: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
    heads: { head: async () => HEAD as never },
  });
  return { job, sent, outcomes };
}

describe('the last decision before a payment is sent', () => {
  it.each([
    ['one no node knows anymore', original],
    ['one that was never sent', { ...original, status: 'queued' as const, sent: false }],
  ])('withholds %s once its cancellation is queued while it waits for the budget', async (_name, first) => {
    const versions = [first];
    const { job, sent, outcomes } = broadcaster(versions, () => versions.push(cancellation));
    await job.run();
    expect(versions).toHaveLength(2);
    expect(sent).toEqual([]);
    // Nothing was tried: what was queued is taken again at once and follows the other one from then on.
    expect(outcomes).toEqual([
      first.status === 'queued' ? { nextMs: 0, error: null, isAttempt: false } : { nextMs: 60_000 },
    ]);
  });

  it.each([
    ['one no node knows anymore', original],
    ['one that was never sent', { ...original, status: 'queued' as const, sent: false }],
  ])('sends %s when nothing came in between', async (_name, first) => {
    const { job, sent } = broadcaster([first], () => undefined);
    await job.run();
    expect(sent).toEqual(['0x02']);
  });
});
