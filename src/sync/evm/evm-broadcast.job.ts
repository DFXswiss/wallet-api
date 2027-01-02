import { keccak256 } from '../../ens/keccak';
import { evmAction } from '../../evm/actions';
import { bytesOf, hexOf } from '../../evm/evm-hex';
import type { EvmSendStart } from '../../evm/evm-payment-states';
import type { JobResult, SyncJob } from '../job-runner';
import type { EvmAccountStore } from './evm-account-store';
import { EvmAncestry, EvmProvenBlock } from './evm-ancestry';
import { EvmPaymentDependencies, PAYMENT_NOTICE_MS } from './evm-estimates.job';
import type { EvmOutgoing } from './evm-payment-store';
import {
  EvmBlock,
  EvmBudgetUsedUp,
  EvmProvider,
  EvmProviderUnavailable,
  EvmReceipt,
  EvmTransactionState,
  hasTransfer,
} from './evm-provider';

/**
 * A notification starts the sending, each head and each read of an address the following, and a wake-up at its moment
 * everything that becomes due; the interval only covers what was lost of these.
 */
export const BROADCAST_INTERVAL_MS = 60_000;
/** The pause after the first attempt without an answer; it doubles per attempt up to `MAX_BACKOFF_MS`, as for Bitcoin. */
export const MIN_BACKOFF_MS = 5_000;
export const MAX_BACKOFF_MS = 5 * 60_000;
/**
 * A sent payment that is in no block is looked for after this time, and sent again when no node knows it. Whether another
 * transaction replaced it does not wait for this: the head that gives its used nonce the confirmed depth starts that
 * check (`followBlocks`).
 */
export const LOOK_AGAIN_MS = 60_000;
/** A replaced payment is looked for this often for a day. */
export const REPLACED_LOOK_MS = 60 * 60_000;
/** Payments of one kind in a run. */
const BATCH = 20;

/** A receipt with its block, which is proven to be below the head it was asked for at. */
type EvmFoundReceipt = { receipt: EvmReceipt; block: EvmProvenBlock };

/**
 * Sends the signed payments of one network and follows them to their end (docs/evm-foundation.md, section 9,
 * "Broadcaster"). Nothing is declared as ended while its transaction can still be mined: only the refusal of the very
 * first start rejects, and every other end is decided at a block of confirmed depth. Which of these a version comes to,
 * and whether it may be sent at all, is decided in `src/evm/evm-payment-states.ts`.
 */
export class EvmBroadcastJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = BROADCAST_INTERVAL_MS;
  /** Payments nobody told of can wait: before a start, after a lost connection, or after a run that left some. */
  private expectsUntold = true;

  private readonly ancestry: EvmAncestry;

  constructor(private readonly deps: EvmPaymentDependencies & { heads: Pick<EvmAccountStore, 'head'> }) {
    this.name = `evm.${deps.network.id}.broadcast`;
    this.ancestry = new EvmAncestry(deps.network, deps.provider, deps.parents);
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
      const mined = head === null ? 0 : await store.followBlocks(network.id, head, this.confirmedHeight(head));
      if (mined > 0) {
        this.count('mined', mined);
      }
      const unanswered = await this.sendQueued();
      if (head !== null) {
        await this.confirmAll(head);
        for (const payment of [...(await store.unseen(network.id, BATCH)), ...unanswered]) {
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
    // What a batch had to leave is due already, so the next run starts at once.
    const { queued, broadcast, oldestSeconds, nextMs } = await store.pending(
      network.id,
      head === null ? null : this.confirmedHeight(head),
    );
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

  /**
   * Answers the payments whose attempt had no answer. A node can have them, and the chain can decide them while none takes
   * them, so each is looked for like a sent one.
   */
  private async sendQueued(): Promise<EvmOutgoing[]> {
    const { network, store, metrics } = this.deps;
    const isToldOf = !this.expectsUntold;
    this.expectsUntold = false;
    const unanswered: EvmOutgoing[] = [];
    for (let sent = 0; sent < BATCH; sent += 1) {
      const payment = await store.takeQueued(network.id, MIN_BACKOFF_MS, MAX_BACKOFF_MS);
      if (payment === null) {
        return unanswered;
      }
      if (isToldOf && payment.attempts === 0 && payment.ageMs > PAYMENT_NOTICE_MS) {
        const help = 'Signed payments the safety net found without their notification.';
        metrics.inc('wallet_sync_evm_outgoing_event_gaps_total', help, { network: network.id });
        this.note('evm outgoing event gap', payment);
      }
      const step = await store.nextStep(network.id, payment);
      if (step === 'send') {
        if (!(await this.send(payment))) {
          unanswered.push(payment);
        }
      } else if (step === 'settle') {
        await store.settle(network.id, payment);
      } else {
        await store.wait(network.id, payment, LOOK_AGAIN_MS);
      }
    }
    // The next run goes on at once with the rest, which has waited by then.
    this.expectsUntold = true;
    return unanswered;
  }

  /** One attempt, which is noted already. False when it had no answer. */
  private async send(payment: EvmOutgoing): Promise<boolean> {
    const { network, store } = this.deps;
    const { start, answer } = await this.handOver(payment);
    if (answer instanceof EvmProviderUnavailable) {
      const isStopped = answer instanceof EvmBudgetUsedUp;
      const nextMs = isStopped ? MIN_BACKOFF_MS : Math.min(MIN_BACKOFF_MS * 2 ** payment.attempts, MAX_BACKOFF_MS);
      this.note('evm payment not sent', payment, { error: answer, attempts: payment.attempts });
      await store.saveUnsent(payment, start, { nextMs, error: answer.message });
      this.count('unanswered');
      if (isStopped) {
        throw answer;
      }
      return false;
    }
    if (answer === 'withheld') {
      // Another version came first while this one waited, or its start came too late: no attempt, and the next take sees
      // what is to be done.
      await store.saveUnsent(payment, null, { nextMs: 0, error: null });
      return true;
    }
    const error = typeof answer === 'string' ? null : answer.refused;
    if (error !== null) {
      this.note('evm payment refused', payment, { reason: error, attempts: payment.attempts + 1 });
    }
    // One that was refused and may be known to a node all the same is looked for at once.
    const nextMs = error === null ? LOOK_AGAIN_MS : 0;
    const meaning = await store.saveSent(network.id, payment, start, { answer, nextMs });
    this.count(meaning === 'refused' ? 'rejected' : 'broadcast');
    return true;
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
      return { start, answer };
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable)) {
        throw error;
      }
      return { start, answer: error };
    }
  }

  /**
   * Decides the payments whose block has the confirmed depth. Each attempt is noted before it is made, so those without
   * an answer go to the end of the queue and the others are never kept waiting by them.
   */
  private async confirmAll(head: EvmBlock): Promise<void> {
    const { network, store } = this.deps;
    for (let tried = 0; tried < BATCH; tried += 1) {
      const payment = await store.takeConfirmable(network.id, this.confirmedHeight(head), MIN_BACKOFF_MS);
      if (payment === null) {
        return;
      }
      await this.confirm(head, payment);
    }
  }

  /** Decides the end of a payment by its receipt of now. */
  private async confirm(head: EvmBlock, payment: EvmOutgoing): Promise<void> {
    const { network, store } = this.deps;
    let found: EvmFoundReceipt | 'ahead' | null;
    try {
      found = await this.receiptOf(head, payment);
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable) || error instanceof EvmBudgetUsedUp) {
        throw error;
      }
      this.note('evm receipt of a payment not read', payment, { error });
      return;
    }
    if (found === null || found === 'ahead') {
      // A node that is behind, or ahead of the head; it is asked again. A reorg is found by the head job.
      this.note('evm receipt of a payment not read', payment);
      return;
    }
    const { receipt, block } = found;
    if (receipt.height > this.confirmedHeight(head)) {
      await store.saveHeight(network.id, head, payment, block);
      return;
    }
    const status = this.hasDone(payment, receipt) ? 'confirmed' : 'reverted';
    if (await store.end(network.id, head, payment, status, block)) {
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

  /**
   * Looks for a payment that is in no block: mined, waiting, lost, or replaced by another one. Also for a queued one whose
   * attempt had no answer: when a node shows it, it is sent, and followed as that from here on; else it is sent again by
   * its next attempt alone, after the pause it has already.
   */
  private async look(head: EvmBlock, looked: EvmOutgoing): Promise<void> {
    const { network, store } = this.deps;
    let payment = looked;
    if ((await store.nextStep(network.id, payment)) === 'settle') {
      await store.settle(network.id, payment);
      return;
    }
    try {
      const height = await this.minedAt(head, payment);
      if (height === 'ahead') {
        await this.lookAgain(payment, MIN_BACKOFF_MS);
        return;
      }
      if (height !== null) {
        this.noteGap(payment, height);
        return;
      }
      if (payment.status === 'replaced') {
        await this.lookAgain(payment, REPLACED_LOOK_MS);
        return;
      }
      const known = await this.knownOf(payment);
      if (known !== null && payment.status === 'queued') {
        // Its answer was lost, not the payment: without this it could be neither sped up nor cancelled while it waits.
        if (await store.saveSeen(network.id, payment, LOOK_AGAIN_MS)) {
          this.count('broadcast');
        }
        payment = { ...payment, status: 'broadcast' };
      }
      if (known !== null && known.height !== null) {
        // In a block whose receipt the node does not answer yet.
        await this.lookAgain(payment, MIN_BACKOFF_MS);
        return;
      }
      const isUsed = Number(payment.addressNonce) > Number(payment.nonce);
      if ((known === null || isUsed) && (await this.isReplaced(head, payment))) {
        return;
      }
      // Asked first without waiting for the budget, and decided after it: once a speed-up or a cancellation is queued, the
      // version before is never sent again.
      const isLost = known === null && !isUsed && payment.status === 'broadcast';
      if (isLost && (await store.nextStep(network.id, payment)) === 'send') {
        // No node has it: the same bytes again.
        const { start, answer } = await this.handOver(payment);
        if (answer instanceof EvmProviderUnavailable) {
          throw answer;
        }
        if (answer !== 'withheld') {
          // Whatever the node says of it now: it was sent before, so this answer decides nothing. Its reason is kept.
          const refused = typeof answer === 'string' ? null : answer.refused;
          await store.endSend(network.id, payment, start, true, refused);
          this.note('evm payment sent again', payment, { answer: refused ?? answer });
          this.count('sentAgain');
        }
      }
      await this.lookAgain(payment, LOOK_AGAIN_MS);
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable) || error instanceof EvmBudgetUsedUp) {
        throw error;
      }
      this.note('evm payment not looked for', payment, { error });
      await this.lookAgain(payment, MIN_BACKOFF_MS);
    }
  }

  /** When a payment that was looked for is due again. A queued one keeps the pause of its attempts. */
  private async lookAgain(payment: EvmOutgoing, nextMs: number): Promise<void> {
    if (payment.status !== 'queued') {
      await this.deps.store.saveUnseen(payment, nextMs);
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

  /** Stores and answers the block its receipt names; null without one, `ahead` while the head has not reached it. */
  private async minedAt(
    head: EvmBlock,
    payment: Pick<EvmOutgoing, 'id' | 'hash' | 'from' | 'nonce' | 'callTo'>,
  ): Promise<number | 'ahead' | null> {
    const found = await this.receiptOf(head, payment);
    if (found === null) {
      return null;
    }
    if (found === 'ahead') {
      return 'ahead';
    }
    if (!(await this.deps.store.saveHeight(this.deps.network.id, head, payment, found.block))) {
      throw this.moved();
    }
    return found.block.height;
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
    const proven = await this.ancestry.prove(head, block);
    for (const version of await store.versionsOf(network.id, payment)) {
      const height = await this.minedAt(head, version);
      if (height !== null) {
        // Its end ends every version of the nonce.
        await this.lookAgain(payment, height === 'ahead' ? MIN_BACKOFF_MS : LOOK_AGAIN_MS);
        return true;
      }
    }
    const pauses = { nextMs: REPLACED_LOOK_MS, againMs: LOOK_AGAIN_MS };
    const replaced = await store.replace(network.id, head, payment, pauses, proven);
    if (replaced === false) {
      throw this.moved();
    }
    if (replaced > 0) {
      this.count('replaced');
    }
    return true;
  }

  /**
   * The receipt of exactly this transaction, in a block of the chain the head belongs to; null without one, `ahead` for
   * a block the head has not reached. An answer that names another transaction, another sender or another target than
   * the signed bytes, or a block that is not proven to be on that chain ({@link EvmAncestry}), is none: it throws
   * `EvmProviderUnavailable`, so nothing is decided by it, also not that there is no receipt. The provider does the same
   * for a status that is neither success nor failure.
   */
  private async receiptOf(
    head: EvmBlock,
    { hash, from, callTo }: Pick<EvmOutgoing, 'hash' | 'from' | 'callTo'>,
  ): Promise<EvmFoundReceipt | 'ahead' | null> {
    const { network, provider } = this.deps;
    const receipt = await provider.receipt(hash);
    if (receipt === null) {
      return null;
    }
    if (receipt.hash !== hash || receipt.from !== from || receipt.to !== callTo) {
      throw new EvmProviderUnavailable(`${network.id} receipt: the answer is that of another transaction`);
    }
    if (receipt.height > head.height) {
      return 'ahead';
    }
    const block = await this.ancestry.prove(head, { height: receipt.height, hash: receipt.blockHash });
    return { receipt, block };
  }

  /**
   * What a node says of the transaction of a payment; null when it does not know it. An answer that is not the very
   * transaction that was signed, by its hash, sender, nonce, target and value, is none, and neither is one for a stored
   * hash that is not that of the signed bytes: it throws, so nothing is decided by it.
   */
  private async knownOf(payment: EvmOutgoing): Promise<EvmTransactionState | null> {
    const { network, provider } = this.deps;
    const { hash, raw, from, nonce, callTo, callValue } = payment;
    const known = await provider.transaction(hash);
    if (known === null) {
      return null;
    }
    const isSame =
      known.hash === hash &&
      known.from === from &&
      known.nonce === Number(nonce) &&
      known.to === callTo &&
      known.value === BigInt(callValue);
    if (!isSame || hexOf(keccak256(bytesOf(raw))) !== hash) {
      throw new EvmProviderUnavailable(`${network.id} transaction: the answer is not the signed one`);
    }
    return known;
  }

  /** A reorg took the head, or the block that was to be stored is not below it. */
  private moved(): EvmProviderUnavailable {
    return new EvmProviderUnavailable(`${this.deps.network.id}: the chain moved while a payment was looked for`);
  }
}
