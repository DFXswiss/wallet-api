import type { EvmNetwork } from '../../evm/evm-networks';
import { EvmBalanceUnread, availableOf, estimatePayment } from '../../evm/evm-payment';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import type { EvmParents } from './evm-ancestry';
import { EvmFlights } from './evm-flights';
import { EvmEstimating, EvmPaymentSyncStore } from './evm-payment-store';
import { EvmProvider, EvmProviderUnavailable } from './evm-provider';
import type { EvmWake } from './evm-wake';

/** wallet-api tells of each payment; the interval only covers a notification that was lost. */
export const ESTIMATES_INTERVAL_MS = 15_000;
/** Payments that are estimated at the same time. */
export const ESTIMATES_AT_ONCE = 10;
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
 *
 * Each payment is estimated in a flight of its own (`EvmFlights`), and one that got no estimate waits alone for its next
 * attempt: whoever was never asked about comes first, then the one whose last attempt is the longest ago. So payments the
 * provider does not answer never use up the time of one it would answer.
 */
export class EvmEstimatesJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = ESTIMATES_INTERVAL_MS;
  readonly flights: EvmFlights;
  /** Payments nobody told of can wait: before a start, after a lost connection, or after a run without a free place. */
  private expectsUntold = true;
  /**
   * When each payment that was tried and has no estimate may be tried again, the last attempt of it at the end; never
   * while it is in a flight.
   */
  private readonly tried = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly deps: EvmPaymentDependencies & { now?: () => number }) {
    this.name = `evm.${deps.network.id}.estimates`;
    this.now = deps.now ?? Date.now;
    this.flights = new EvmFlights(ESTIMATES_AT_ONCE, () => deps.wake.in(0));
  }

  /** The connection for the notifications opened: what came before it was told to nobody. */
  listening(): void {
    this.expectsUntold = true;
  }

  /** Starts what waits and ends; a flight that lands starts it again, and so does the moment of a further attempt. */
  async run(): Promise<void> {
    const { isConfirmed, wake } = this.deps;
    if (!isConfirmed()) {
      // The confirmation of the chain starts it again.
      return;
    }
    await this.launchWaiting();
    if (this.flights.free > 0 && this.tried.size > 0) {
      const next = Math.min(...this.tried.values());
      if (next < Infinity) {
        wake.in(Math.max(0, next - this.now()));
      }
    }
    this.flights.rethrow();
  }

  private async launchWaiting(): Promise<void> {
    const { network, store, metrics, log } = this.deps;
    const { free } = this.flights;
    if (free > 0) {
      const now = this.now();
      const isToldOf = !this.expectsUntold;
      this.expectsUntold = false;
      const tried = [...this.tried.keys()];
      const isHeld = (id: string) => this.tried.get(id) > now;
      const held = tried.filter(isHeld);
      const payments = await store.estimating(network.id, free, held, tried);
      if (isToldOf && payments.some(({ id, ageMs }) => ageMs > PAYMENT_NOTICE_MS && !this.tried.has(id))) {
        const help = 'Prepared payments the safety net found without their notification.';
        metrics.inc('wallet_sync_evm_prepare_event_gaps_total', help, { network: network.id });
        log.warn('evm prepare event gap', { network: network.id });
      }
      if (payments.length < free) {
        // These were all. What was tried and is not among them has ended, or nobody waits for it anymore.
        const waiting = new Set([...held, ...payments.map(({ id }) => id)]);
        tried.filter((id) => !waiting.has(id)).forEach((id) => this.tried.delete(id));
      }
      for (const payment of payments) {
        this.note(payment.id, Infinity);
        this.flights.launch(payment.id, () => this.attempt(payment));
      }
    }
    if (this.flights.free === 0) {
      // What found no place has waited by the time there is one, and was told of already.
      this.expectsUntold = true;
    }
  }

  private note(id: string, againAt: number): void {
    // Anew, so it comes behind those that were tried before it.
    this.tried.delete(id);
    this.tried.set(id, againAt);
  }

  private async attempt(payment: EvmEstimating): Promise<void> {
    let isOver = false;
    try {
      isOver = await this.estimate(payment);
    } finally {
      if (isOver) {
        this.tried.delete(payment.id);
      } else {
        this.note(payment.id, this.now() + ESTIMATE_AGAIN_MS);
      }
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
