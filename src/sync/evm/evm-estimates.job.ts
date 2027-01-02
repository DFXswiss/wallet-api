import type { EvmNetwork } from '../../evm/evm-networks';
import { EvmBalanceUnread, availableOf, estimatePayment } from '../../evm/evm-payment';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import type { EvmParents } from './evm-ancestry';
import { EvmEstimating, EvmPaymentSyncStore } from './evm-payment-store';
import { EvmProvider, EvmProviderUnavailable } from './evm-provider';
import type { EvmWake } from './evm-wake';

/** wallet-api tells of each payment; the interval only covers a notification that was lost. */
export const ESTIMATES_INTERVAL_MS = 15_000;
/** Payments estimated at the same time. */
const BATCH = 10;
/** The pause before an estimate the provider did not answer is asked for again, while somebody waits for it. */
export const ESTIMATE_AGAIN_MS = 1_000;
/** How long the notification of a payment can be on its way. */
export const PAYMENT_NOTICE_MS = 5_000;

export type EvmPaymentDependencies = {
  network: EvmNetwork;
  chainId: bigint;
  store: EvmPaymentSyncStore;
  /** Takes the share of the payments of the budget, the whole of it. */
  provider: EvmProvider;
  /** The same for every job of the network (`EvmParents`). */
  parents?: EvmParents;
  isConfirmed(): boolean;
  /** Runs the job once at a later moment. */
  wake: Pick<EvmWake, 'in'>;
  metrics: SyncMetrics;
  log: SyncLogger;
};

/**
 * Estimates the prepared payments of one network (docs/evm-foundation.md, section 9): the gas and the L1 data fee from
 * the provider, everything else from the database. A payment ends as `prepared`, or as `refused` with the reason.
 */
export class EvmEstimatesJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = ESTIMATES_INTERVAL_MS;
  /** Payments nobody told of can wait: before a start, after a lost connection, or after a failed attempt. */
  private expectsUntold = true;

  constructor(private readonly deps: EvmPaymentDependencies) {
    this.name = `evm.${deps.network.id}.estimates`;
  }

  /** The connection for the notifications opened: what came before it was told to nobody. */
  listening(): void {
    this.expectsUntold = true;
  }

  async run(): Promise<void> {
    const { network, store, isConfirmed, metrics, log, wake } = this.deps;
    if (!isConfirmed()) {
      // The confirmation of the chain starts it again.
      return;
    }
    const isToldOf = !this.expectsUntold;
    this.expectsUntold = false;
    const payments = await store.estimating(network.id, BATCH);
    if (isToldOf && payments.some(({ ageMs }) => ageMs > PAYMENT_NOTICE_MS)) {
      const help = 'Prepared payments the safety net found without their notification.';
      metrics.inc('wallet_sync_evm_prepare_event_gaps_total', help, { network: network.id });
      log.warn('evm prepare event gap', { network: network.id });
    }
    const done = await Promise.all(payments.map((payment) => this.estimate(payment)));
    const isUnanswered = done.includes(false);
    if (isUnanswered || payments.length === BATCH) {
      // What is left has waited by then, and was told of already.
      this.expectsUntold = true;
      wake.in(isUnanswered ? ESTIMATE_AGAIN_MS : 0);
    }
  }

  /** False when the provider did not answer, or the funds were not known or not the same anymore after its answer. */
  private async estimate(payment: EvmEstimating): Promise<boolean> {
    const { network, chainId, store, provider, metrics, log } = this.deps;
    const { from, nonce, kind, action, params, maxFee, priorityFee, replacedCall, replacedResult } = payment;
    const funds = await store.funds(network.id, from, nonce);
    const { nativeAssetId, contracts } = funds;
    try {
      const estimate = await estimatePayment(
        {
          network,
          chainId,
          from,
          nonce: BigInt(nonce),
          price: { maxFee: BigInt(maxFee), priorityFee: priorityFee === null ? null : BigInt(priorityFee) },
          kind,
          action,
          params,
          replaced:
            replacedCall === null
              ? null
              : { call: { ...replacedCall, value: BigInt(replacedCall.value) }, result: replacedResult },
        },
        {
          nativeAssetId,
          available: availableOf(funds),
          contractOf: (assetId) => {
            if (!contracts.has(assetId)) {
              throw new Error(`${network.id}: the registry has no asset of a prepared payment`);
            }
            return contracts.get(assetId);
          },
        },
        {
          gas: (call) => provider.estimateGas(call),
          l1DataFee: (bytes, gas) => provider.l1DataFee(bytes, gas),
        },
      );
      const saved = await store.saveEstimate(network.id, payment, estimate, funds);
      if (saved === 'stored') {
        metrics.inc('wallet_sync_evm_estimates_total', 'Estimated payments by result.', {
          network: network.id,
          result: estimate.refusal?.code ?? 'prepared',
        });
      }
      // One that ended meanwhile is not asked for again.
      return saved !== 'changed';
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable) && !(error instanceof EvmBalanceUnread)) {
        throw error;
      }
      log.warn('evm payment not estimated', { network: network.id, error });
      return false;
    }
  }
}
