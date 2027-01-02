import type { EvmSendStart } from '../../evm/evm-payment-states';
import type { JobResult, SyncJob } from '../job-runner';
import { EvmPaymentDependencies, PAYMENT_NOTICE_MS } from './evm-estimates.job';
import { EvmFlights } from './evm-flights';
import { EvmPaymentProof } from './evm-payment-proof';
import type { EvmOutgoing } from './evm-payment-store';
import { EvmBudgetUsedUp, EvmProvider, EvmProviderUnavailable } from './evm-provider';

/**
 * A notification starts the sending, and a wake-up at its moment every further attempt; the interval only covers what
 * was lost of these.
 */
export const BROADCAST_INTERVAL_MS = 60_000;
/** The pause after the first attempt without an answer; it doubles per attempt up to `MAX_BACKOFF_MS`, as for Bitcoin. */
export const MIN_BACKOFF_MS = 5_000;
export const MAX_BACKOFF_MS = 5 * 60_000;
/** A sent payment that is in no block is looked for after this time, and sent again when no node knows it. */
export const LOOK_AGAIN_MS = 60_000;
/** Payments that are on their way to a node at the same time. */
export const SENDS_AT_ONCE = 20;

/** What both jobs of the payments count and note. */
export function paymentReport({ network, metrics, log }: Pick<EvmPaymentDependencies, 'network' | 'metrics' | 'log'>) {
  return {
    count(result: string, count = 1): void {
      const help = 'What the jobs of the payments found out about signed payments.';
      metrics.inc('wallet_sync_evm_payments_total', help, { network: network.id, result }, count);
    },
    /** Neither the address nor the hash: both belong to a customer. */
    note(message: string, { id }: Pick<EvmOutgoing, 'id'>, fields: Record<string, unknown> = {}): void {
      log.warn(message, { network: network.id, payment: id, ...fields });
    },
    outgoing(status: 'queued' | 'broadcast', count: number): void {
      const help = 'Signed payments waiting for a node (queued) or for their confirmed block (broadcast).';
      metrics.set('wallet_sync_evm_outgoing', help, { network: network.id, status }, count);
    },
    budgetStop(): void {
      const help = 'Payments that were put off because the budget was used up.';
      metrics.inc('wallet_sync_evm_budget_stops_total', help, { network: network.id });
    },
  };
}

/**
 * Sends the signed payments of one network, the first time and again when they were lost (docs/evm-foundation.md,
 * section 9, "Broadcaster"). It follows none: what becomes of a payment is the work of `EvmFollowJob`, which never waits
 * for a send. Each payment is sent in a flight of its own (`EvmFlights`), so a node that does not answer one holds
 * neither the others nor what is queued after it. Only the definite refusal of the very first start rejects a payment.
 */
export class EvmBroadcastJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = BROADCAST_INTERVAL_MS;
  readonly flights: EvmFlights;
  /** Payments nobody told of can wait: before a start, after a lost connection, or after a run that left some. */
  private expectsUntold = true;
  /** Payments that were taken and put back without an attempt: they were told of, however long they wait. */
  private readonly putBack = new Set<string>();
  private readonly proof: EvmPaymentProof;
  private readonly report: ReturnType<typeof paymentReport>;

  /** `onSent`: there is something to look for, because a node took a payment or can have one it did not answer. */
  constructor(private readonly deps: EvmPaymentDependencies & { onSent(): void }) {
    this.name = `evm.${deps.network.id}.broadcast`;
    this.proof = new EvmPaymentProof(deps.network, deps.provider, deps.parents);
    this.report = paymentReport(deps);
    this.flights = new EvmFlights(SENDS_AT_ONCE, () => deps.wake.in(0));
  }

  /** The connection for the notifications opened: what came before it was told to nobody. */
  listening(): void {
    this.expectsUntold = true;
  }

  /** Starts what is due and ends; a flight that lands starts it again. */
  async run(): Promise<JobResult | void> {
    const { network, store, isConfirmed, wake } = this.deps;
    // Whatever the chain says: what its provider never got before the quote ran out reserves nothing anymore.
    const expired = await store.expireHandovers(network.id);
    if (expired > 0) {
      this.report.count('handoverExpired', expired);
    }
    const canSend = isConfirmed();
    if (canSend) {
      await this.launchDue();
    }
    const { queued, oldestSeconds, nextMs, expiryMs } = await store.pendingSends(network.id, this.flights.ids);
    // The end of a quote is an event too: a wake-up at its moment, which ends the payment above and hands nothing to a
    // node. It needs no free flight and no confirmed chain, as the expiry needs neither.
    const sendMs = canSend && this.flights.free > 0 ? nextMs : null;
    const dueMs = [sendMs, expiryMs].filter((ms): ms is number => typeof ms === 'number');
    if (dueMs.length > 0) {
      wake.in(Math.max(Math.min(...dueMs), 0));
    }
    if (!canSend) {
      // The confirmation of the chain starts the sending again.
      return;
    }
    this.report.outgoing('queued', queued);
    this.flights.rethrow();
    return { lagSeconds: oldestSeconds };
  }

  private async launchDue(): Promise<void> {
    const { network, store, metrics } = this.deps;
    const isToldOf = !this.expectsUntold;
    this.expectsUntold = false;
    while (this.flights.free > 0) {
      const payment = await store.takeQueued(network.id, MIN_BACKOFF_MS, MAX_BACKOFF_MS, this.flights.ids);
      if (payment === null) {
        return;
      }
      const isNew = !this.putBack.delete(payment.id) && payment.status === 'queued' && payment.attempts === 0;
      if (isToldOf && isNew && payment.ageMs > PAYMENT_NOTICE_MS) {
        const help = 'Signed payments the safety net found without their notification.';
        metrics.inc('wallet_sync_evm_outgoing_event_gaps_total', help, { network: network.id });
        this.report.note('evm outgoing event gap', payment);
      }
      this.flights.launch(payment.id, () => this.attempt(payment));
    }
    // The next run goes on with the rest, which has waited by then.
    this.expectsUntold = true;
  }

  private async attempt(payment: EvmOutgoing): Promise<void> {
    const { network, store } = this.deps;
    const step = await store.nextStep(network.id, payment);
    if (step === 'send') {
      await this.send(payment);
    } else if (step === 'settle') {
      await store.settle(network.id, payment);
    } else {
      this.putBack.add(payment.id);
      await store.wait(network.id, payment, LOOK_AGAIN_MS);
    }
  }

  /** One attempt, which is noted already. */
  private async send(payment: EvmOutgoing): Promise<void> {
    const { network, store, onSent } = this.deps;
    const { start, answer } = await this.handOver(payment);
    const isQueued = payment.status === 'queued';
    if (start === null) {
      this.putBack.add(payment.id);
    }
    if (answer instanceof EvmProviderUnavailable) {
      const isStopped = answer instanceof EvmBudgetUsedUp;
      const nextMs = isStopped ? MIN_BACKOFF_MS : Math.min(MIN_BACKOFF_MS * 2 ** payment.attempts, MAX_BACKOFF_MS);
      this.report.note('evm payment not sent', payment, { error: answer, attempts: payment.attempts });
      // A node can have what it did not answer, and the chain can decide it while none takes it.
      const look = start === null ? {} : { lookMs: isQueued ? 0 : MIN_BACKOFF_MS };
      await store.saveUnsent(payment, start, { nextMs, error: answer.message, ...look });
      this.report.count('unanswered');
      if (isStopped) {
        this.report.budgetStop();
      }
      onSent();
      return;
    }
    if (answer === 'withheld') {
      // Another version came first while this one waited, or its start came too late: no attempt, and the next take sees
      // what is to be done.
      await store.saveUnsent(payment, null, { nextMs: 0, error: null });
      return;
    }
    const error = typeof answer === 'string' ? null : answer.refused;
    if (!isQueued) {
      // Whatever the node says of it now: it was sent before, so this answer decides nothing. Its reason is kept.
      await store.endSend(network.id, payment, start, true, error);
      this.report.note('evm payment sent again', payment, { answer: error ?? answer });
      this.report.count('sentAgain');
      return;
    }
    if (error !== null) {
      this.report.note('evm payment refused', payment, { reason: error, attempts: payment.attempts + 1 });
    }
    // One that was refused and may be known to a node all the same is looked for at once.
    const nextMs = error === null ? LOOK_AGAIN_MS : 0;
    const meaning = await store.saveSent(network.id, payment, start, { answer, nextMs });
    this.report.count(meaning === 'refused' ? 'rejected' : 'broadcast');
    onSent();
  }

  /**
   * Hands the bytes of a payment to a node, the one way for the first time and every further one: the start is noted
   * right before they go out, and is over when nothing went out. Without an answer it is not: the note stays until its
   * time has passed. The start is null when the payment was not allowed to go out, or nothing came so far.
   */
  private async handOver(payment: EvmOutgoing): Promise<{
    start: EvmSendStart | null;
    answer: Awaited<ReturnType<EvmProvider['broadcast']>> | EvmProviderUnavailable;
  }> {
    const { network, store, provider } = this.deps;
    let start: EvmSendStart | null = null;
    try {
      const answer = await provider.broadcast(payment.raw, async () => {
        start = await store.startSend(network.id, payment);
        return start !== null;
      });
      if (answer === 'withheld' && start !== null) {
        await store.endSend(network.id, payment, start, false);
      }
      const isFirst = payment.status === 'queued' && start?.number === 1;
      return { start, answer: isFirst ? await this.uncontradicted(payment, answer) : answer };
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable)) {
        throw error;
      }
      return { start, answer: error };
    }
  }

  /**
   * A refusal that would end a payment holds only while nothing says otherwise: a node that shows the transaction has it,
   * and without an answer to that question there is no answer to the start either.
   */
  private async uncontradicted(
    payment: EvmOutgoing,
    answer: Awaited<ReturnType<EvmProvider['broadcast']>>,
  ): Promise<typeof answer> {
    const isEnd = typeof answer !== 'string' && answer.refused !== 'nonceTooLow';
    return isEnd && (await this.proof.knownOf(payment)) !== null ? 'known' : answer;
  }
}
