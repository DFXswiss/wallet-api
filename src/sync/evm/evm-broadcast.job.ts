import { evmAction } from '../../evm/actions';
import type { JobResult, SyncJob } from '../job-runner';
import type { EvmAccountStore } from './evm-account-store';
import { EvmPaymentDependencies, PAYMENT_NOTICE_MS } from './evm-estimates.job';
import type { EvmOutgoing, EvmSendOutcome } from './evm-payment-store';
import { EvmBlock, EvmBudgetUsedUp, EvmProviderUnavailable, EvmReceipt, hasTransfer } from './evm-provider';

/**
 * A notification starts the sending, each head and each read of an address the following, and a wake-up at its moment
 * everything that becomes due; the interval only covers what was lost of these.
 */
export const BROADCAST_INTERVAL_MS = 60_000;
/** The pause after the first attempt without an answer; it doubles per attempt up to `MAX_BACKOFF_MS`, as for Bitcoin. */
export const MIN_BACKOFF_MS = 5_000;
export const MAX_BACKOFF_MS = 5 * 60_000;
/** A sent payment that is in no block is looked for after this time, and sent again when no node knows it. */
export const LOOK_AGAIN_MS = 60_000;
/** A replaced payment is looked for this often for a day. */
export const REPLACED_LOOK_MS = 60 * 60_000;
/** Payments of one kind in a run. */
const BATCH = 20;

/**
 * Sends the signed payments of one network and follows them to their end (docs/evm-foundation.md, section 9,
 * "Broadcaster"). Nothing is declared as ended while its transaction can still be mined: only the refusal of the very
 * first attempt rejects, and every other end is decided at a block of confirmed depth.
 */
export class EvmBroadcastJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = BROADCAST_INTERVAL_MS;
  /** Payments nobody told of can wait: before a start, after a lost connection, or after a run that left some. */
  private expectsUntold = true;

  constructor(private readonly deps: EvmPaymentDependencies & { heads: Pick<EvmAccountStore, 'head'> }) {
    this.name = `evm.${deps.network.id}.broadcast`;
  }

  /** The connection for the notifications opened: what came before it was told to nobody. */
  listening(): void {
    this.expectsUntold = true;
  }

  async run(): Promise<JobResult | void> {
    const { network, store, heads, isConfirmed, wake, metrics } = this.deps;
    if (!isConfirmed()) {
      // The confirmation of the chain starts it again.
      return;
    }
    const head = await heads.head(network.id);
    let isStopped = false;
    try {
      const mined = head === null ? 0 : await store.followBlocks(network.id, head);
      if (mined > 0) {
        this.count('mined', mined);
      }
      await this.sendQueued();
      if (head !== null) {
        for (const payment of await store.confirmable(network.id, this.confirmedHeight(head), BATCH)) {
          await this.confirm(head, payment);
        }
        for (const payment of await store.unseen(network.id, BATCH)) {
          await this.look(head, payment);
        }
      }
    } catch (error) {
      if (!(error instanceof EvmBudgetUsedUp)) {
        throw error;
      }
      isStopped = true;
      this.expectsUntold = true;
      const help = 'Runs that ended early because the budget was used up.';
      metrics.inc('wallet_sync_evm_budget_stops_total', help, { network: network.id });
    }
    const { queued, broadcast, oldestSeconds, nextMs } = await store.pending(network.id);
    for (const [status, count] of Object.entries({ queued, broadcast })) {
      const help = 'Signed payments waiting for a node (queued) or for their confirmed block (broadcast).';
      metrics.set('wallet_sync_evm_outgoing', help, { network: network.id, status }, count);
    }
    if (nextMs !== null) {
      // Without budget or without a head, what is due now would be due again at once.
      wake.in(Math.max(nextMs, isStopped || head === null ? MIN_BACKOFF_MS : 0));
    }
    return { lagSeconds: oldestSeconds };
  }

  private confirmedHeight(head: EvmBlock): number {
    return head.height - this.deps.network.confirmations + 1;
  }

  private count(result: string, count = 1): void {
    const help = 'What the broadcaster found out about signed payments.';
    this.deps.metrics.inc('wallet_sync_evm_payments_total', help, { network: this.deps.network.id, result }, count);
  }

  private note(message: string, { id }: Pick<EvmOutgoing, 'id'>, fields: Record<string, unknown> = {}): void {
    // Neither the address nor the hash: both belong to a customer.
    this.deps.log.warn(message, { network: this.deps.network.id, payment: id, ...fields });
  }

  private async sendQueued(): Promise<void> {
    const { network, store, metrics } = this.deps;
    const isToldOf = !this.expectsUntold;
    this.expectsUntold = false;
    for (let sent = 0; sent < BATCH; sent += 1) {
      const payment = await store.takeQueued(network.id, MIN_BACKOFF_MS, MAX_BACKOFF_MS);
      if (payment === null) {
        return;
      }
      if (isToldOf && payment.attempts === 0 && payment.ageMs > PAYMENT_NOTICE_MS) {
        const help = 'Signed payments the safety net found without their notification.';
        metrics.inc('wallet_sync_evm_outgoing_event_gaps_total', help, { network: network.id });
        this.note('evm outgoing event gap', payment);
      }
      const { outcome, stop } = await this.send(payment);
      await store.saveSent(payment.id, outcome);
      this.count(outcome.status === 'queued' ? 'unanswered' : outcome.status);
      if (stop) {
        throw stop;
      }
    }
    // The next run goes on at once with the rest, which has waited by then.
    this.expectsUntold = true;
  }

  /** One attempt, which is noted already. */
  private async send(payment: EvmOutgoing): Promise<{ outcome: EvmSendOutcome; stop?: EvmBudgetUsedUp }> {
    try {
      const answer = await this.deps.provider.broadcast(payment.raw);
      if (answer === 'accepted' || answer === 'known') {
        return { outcome: { status: 'broadcast', nextMs: LOOK_AGAIN_MS, error: null } };
      }
      const error = answer.refused;
      this.note('evm payment refused', payment, { reason: error, attempts: payment.attempts + 1 });
      // A used nonce can be our own payment in a block; and after an attempt without an answer a node may have it.
      return payment.attempts === 0 && error !== 'nonceTooLow'
        ? { outcome: { status: 'rejected', error } }
        : { outcome: { status: 'broadcast', nextMs: 0, error } };
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable)) {
        throw error;
      }
      const isStopped = error instanceof EvmBudgetUsedUp;
      const nextMs = isStopped ? MIN_BACKOFF_MS : Math.min(MIN_BACKOFF_MS * 2 ** payment.attempts, MAX_BACKOFF_MS);
      this.note('evm payment not sent', payment, { error, attempts: payment.attempts });
      // Without budget nothing was sent, so it was no attempt.
      const outcome: EvmSendOutcome = { status: 'queued', nextMs, error: error.message, isAttempt: !isStopped };
      return isStopped ? { outcome, stop: error } : { outcome };
    }
  }

  /** Decides the end of a payment whose block has the confirmed depth, by its receipt of now. */
  private async confirm(head: EvmBlock, payment: EvmOutgoing): Promise<void> {
    const { network, store } = this.deps;
    const receipt = await this.receiptOf(payment);
    if (receipt === null) {
      // A node that is behind; the next head asks again. A reorg is found by the head job.
      this.note('evm receipt of a payment not read', payment);
      return;
    }
    if (receipt.height > this.confirmedHeight(head)) {
      await store.saveHeight(network.id, head, payment.id, receipt.height);
      return;
    }
    const status = this.hasDone(payment, receipt) ? 'confirmed' : 'reverted';
    if (await store.end(network.id, head, payment, status)) {
      this.count(status);
    }
  }

  /** Whether the mined transaction did what the customer confirmed: its success, and the transfer of a token. */
  private hasDone(payment: EvmOutgoing, receipt: EvmReceipt): boolean {
    const { kind, action, result, callTo, callValue, callData, from } = payment;
    const call = { to: callTo, value: BigInt(callValue), data: callData };
    const proof = kind === 'cancel' ? null : evmAction(action).proof(result, call, from);
    if (proof === null || !receipt.success) {
      return receipt.success;
    }
    const isMoved = hasTransfer(receipt, proof);
    if (!isMoved) {
      this.note('evm token payment without its transfer', payment);
    }
    return isMoved;
  }

  /** Looks for a payment that is in no block: mined, waiting, lost, or replaced by another one. */
  private async look(head: EvmBlock, payment: EvmOutgoing): Promise<void> {
    const { store, provider } = this.deps;
    try {
      const height = await this.minedAt(head, payment);
      if (height !== null) {
        this.noteGap(payment, height);
        return;
      }
      if (payment.status === 'replaced') {
        await store.saveUnseen(payment.id, REPLACED_LOOK_MS);
        return;
      }
      const known = await provider.transaction(payment.hash);
      if (known !== null && known.height !== null) {
        // In a block whose receipt the node does not answer yet, or that the head has not reached.
        await store.saveUnseen(payment.id, MIN_BACKOFF_MS);
        return;
      }
      const isUsed = Number(payment.addressNonce) > Number(payment.nonce);
      if ((known === null || isUsed) && (await this.isReplaced(head, payment))) {
        return;
      }
      if (known === null && !isUsed) {
        // No node has it: the same bytes again.
        const answer = await provider.broadcast(payment.raw);
        this.note('evm payment sent again', payment, { answer: typeof answer === 'string' ? answer : answer.refused });
        this.count('sentAgain');
      }
      await store.saveUnseen(payment.id, LOOK_AGAIN_MS);
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable) || error instanceof EvmBudgetUsedUp) {
        throw error;
      }
      this.note('evm payment not looked for', payment, { error });
      await store.saveUnseen(payment.id, MIN_BACKOFF_MS);
    }
  }

  /** The address of the payment was read up to its block, and that did not tell of it. */
  private noteGap(payment: EvmOutgoing, height: number): void {
    if (payment.syncedHeight !== null && Number(payment.syncedHeight) >= height) {
      const help = 'Mined payments the safety net found without the event of their block.';
      this.deps.metrics.inc('wallet_sync_evm_payment_event_gaps_total', help, { network: this.deps.network.id });
      this.note('evm payment event gap', payment);
    }
  }

  /** Stores and answers the block its receipt names; null without one, and while the head has not reached it. */
  private async minedAt(head: EvmBlock, payment: Pick<EvmOutgoing, 'id' | 'hash'>): Promise<number | null> {
    const receipt = await this.deps.provider.receipt(payment.hash);
    if (receipt === null || receipt.height > head.height) {
      return null;
    }
    await this.deps.store.saveHeight(this.deps.network.id, head, payment.id, receipt.height);
    return receipt.height;
  }

  /**
   * Whether its nonce is used for good at a block of confirmed depth; then a receipt of one of the versions decides, and
   * without one the payment is replaced. Asked in this order, so a receipt that lags behind the nonce is not missed.
   */
  private async isReplaced(head: EvmBlock, payment: EvmOutgoing): Promise<boolean> {
    const { network, store, provider } = this.deps;
    const block = await provider.block(Math.max(0, this.confirmedHeight(head)));
    if (block === null || (await provider.nonce(payment.from, block.hash)) <= Number(payment.nonce)) {
      return false;
    }
    for (const version of await store.versionsOf(network.id, payment)) {
      if ((await this.minedAt(head, version)) !== null) {
        // Its end ends every version of the nonce.
        await store.saveUnseen(payment.id, LOOK_AGAIN_MS);
        return true;
      }
    }
    await store.replace(network.id, head, payment, REPLACED_LOOK_MS);
    this.count('replaced');
    return true;
  }

  private async receiptOf(payment: EvmOutgoing): Promise<EvmReceipt | null> {
    try {
      return await this.deps.provider.receipt(payment.hash);
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable) || error instanceof EvmBudgetUsedUp) {
        throw error;
      }
      return null;
    }
  }
}
