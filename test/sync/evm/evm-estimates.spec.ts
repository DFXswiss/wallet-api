import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { ESTIMATE_AGAIN_MS, EvmEstimatesJob } from '../../../src/sync/evm/evm-estimates.job';
import { SyncMetrics } from '../../../src/sync/metrics';

// What the job makes of the answers of its store, in memory. The same against Postgres is in evm-payments.db-spec.ts.

const NATIVE = 'Base:ETH';
const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;
const payment = {
  id: '00000000-0000-4000-8000-000000000001',
  from: `0x${'a1'.repeat(20)}`,
  nonce: '1',
  kind: 'payment',
  action: 'transfer',
  params: { assetId: NATIVE, recipient: `0x${'b2'.repeat(20)}`, amount: '1000' },
  maxFee: '1000',
  priorityFee: '1',
  replacedCall: null as null,
  replacedResult: null as null,
  ageMs: 0,
};

describe('the estimates of the prepared payments', () => {
  it.each([
    ['stored', 1, []],
    // The funds are others by now: it is asked for again.
    ['changed', undefined, [ESTIMATE_AGAIN_MS]],
    // Nobody waits for it anymore: it counts as no estimate, and nobody asks again.
    ['ended', undefined, []],
  ] as const)(
    'counts one only when it was stored, and asks again only when it has to: %s',
    async (saved, count, again) => {
      const wakes: number[] = [];
      const metrics = new SyncMetrics();
      const saveEstimate = jest.fn(async (..._estimate: unknown[]) => saved);
      const job = new EvmEstimatesJob({
        network: EVM_NETWORKS.Base,
        chainId: EVM_NETWORKS.Base.chainId,
        store: {
          estimating: jest.fn(async () => [] as unknown[]).mockResolvedValueOnce([payment]),
          funds: async () => ({
            nativeAssetId: NATIVE,
            balances: new Map([[NATIVE, 10n ** 18n]]),
            unread: new Set<string>(),
            open: [] as never[],
            contracts: new Map([[NATIVE, null]]),
          }),
          saveEstimate,
        } as never,
        provider: { estimateGas: async () => ({ gas: 21_000n }), l1DataFee: async () => 0n } as never,
        isConfirmed: () => true,
        wake: { in: (ms) => void wakes.push(ms) },
        metrics,
        log,
        now: () => 0,
      });
      await job.run();
      await job.flights.landed();
      // The landing starts the job again, which goes by what it noted of the payment.
      expect(wakes.splice(0)).toEqual([0]);
      await job.run();
      expect(saveEstimate).toHaveBeenCalledTimes(1);
      expect(saveEstimate.mock.calls[0][2]).toMatchObject({ refusal: null });
      const labels = { network: 'Base', result: 'prepared' };
      expect(metrics.get('wallet_sync_evm_estimates_total', labels)).toBe(count);
      expect(wakes).toEqual(again);
    },
  );
});
