import { evmAction } from '../../evm/actions';
import type { SyncJob } from '../job-runner';
import type { EvmAccountStore } from './evm-account-store';
import { LOOK_AGAIN_MS, MIN_BACKOFF_MS, paymentReport } from './evm-broadcast.job';
import type { EvmPaymentDependencies } from './evm-estimates.job';
import { EvmFlights } from './evm-flights';
import { EvmHops, EvmUnfinished } from './evm-hops';
import { EvmNonceReads } from './evm-nonce-reads';
import { EvmPaymentProof, EvmUndecided } from './evm-payment-proof';
import type { EvmOutgoing } from './evm-payment-store';
import {
  EvmBlock,
  EvmBudgetUsedUp,
  EvmProvider,
  EvmProviderUnavailable,
  EvmReceipt,
  hasTransfer,
} from './evm-provider';

/**
 * Each head, each read of an address and each send starts the following, and a wake-up at its moment everything that
 * becomes due; the interval only covers what was lost of these.
 */
export const FOLLOW_INTERVAL_MS = 60_000;
/** Payments that are looked for or decided at the same time. */
export const LOOKS_AT_ONCE = 50;
/** The pause after a reorg took the head of a look: the next one goes by the head that is there then. */
const MOVED_MS = 250;

/** A reorg took the head, or the block that was to be stored is not below it. */
class EvmMoved extends EvmProviderUnavailable {
  constructor(network: string) {
    super(`${network}: the chain moved while a payment was looked for`);
    this.name = 'EvmMoved';
  }
}

/**
 * A proof that is not finished goes on when the minute of its budget is over, and one nobody can give yet is tried again
 * then too; everything else a node did not answer is asked again soon.
 */
function pauseAfter(error: EvmProviderUnavailable): number {
  if (error instanceof EvmUndecided || error instanceof EvmUnfinished) {
    return LOOK_AGAIN_MS;
  }
  return error instanceof EvmMoved ? MOVED_MS : MIN_BACKOFF_MS;
}

/**
 * Follows the payments of one network to their end (docs/evm-foundation.md, section 9, "Follower"): their block, its
 * depth, their nonce, and with these what the customer is told. It sends nothing and never waits for a send: a payment no
 * node knows anymore is marked for `EvmBroadcastJob`. Each payment is followed in a flight of its own (`EvmFlights`), so
 * a slow answer about one holds no other.
 *
 * Nothing ends here without its proof (`EvmPaymentProof`): a used nonce, a missing receipt and a row of the history only
 * say where to look. Until it is proven what became of the nonce the payment stays live, followed and reserved,
 * however long that takes; each look for it goes on where the one before ended.
 */
export class EvmFollowJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = FOLLOW_INTERVAL_MS;
  readonly flights: EvmFlights;
  /** What the chain counts of each address a payment waits for, at every head. */
  readonly nonces: EvmNonceReads;
  private readonly proof: EvmPaymentProof;
  private readonly report: ReturnType<typeof paymentReport>;
  /** The first head this service followed the payments at. */
  private firstHeight = Infinity;

  /** `onLost`: a payment has to be sent again. */
  constructor(
    private readonly deps: EvmPaymentDependencies & {
      heads: Pick<EvmAccountStore, 'head'>;
      /** For what is far below the head (`EvmPaymentProof`); `provider` when absent. */
      proofProvider?: EvmProvider;
      /** The same for every job of the network that goes far below the head. */
      hops?: EvmHops;
      /** For the nonces of each head (`EvmNonceReads`), with a cap of its own; `provider` when absent. */
      nonceProvider?: EvmProvider;
      onLost(): void;
    },
  ) {
    this.name = `evm.${deps.network.id}.follow`;
    this.proof = new EvmPaymentProof(deps.network, deps.provider, deps.parents, deps.proofProvider, deps.hops);
    this.report = paymentReport(deps);
    this.flights = new EvmFlights(LOOKS_AT_ONCE, () => deps.wake.in(0));
    this.nonces = new EvmNonceReads({
      ...deps,
      provider: deps.nonceProvider ?? deps.provider,
      onBudgetStop: () => this.report.budgetStop(),
    });
  }

  /** Starts what is due and ends; a flight that lands starts it again. */
  async run(): Promise<void> {
    const { network, store, heads, isConfirmed, wake } = this.deps;
    if (!isConfirmed()) {
      // The confirmation of the chain starts it again.
      return;
    }
    const head = await heads.head(network.id);
    if (head === null) {
      // Nothing can be proven without one; the first head starts it again.
      return;
    }
    this.firstHeight = Math.min(this.firstHeight, head.height);
    const confirmed = this.confirmedHeight(head);
    await store.followBlocks(network.id, head, confirmed);
    await this.nonces.start(head);
    const { free } = this.flights;
    if (free > 0) {
      for (const payment of await store.takeDue(network.id, confirmed, MIN_BACKOFF_MS, free, this.flights.ids)) {
        this.flights.launch(payment.id, () => this.follow(head, payment));
      }
    }
    const { broadcast, nextMs } = await store.pendingLooks(network.id, confirmed, this.flights.ids);
    this.report.outgoing('broadcast', broadcast);
    if (nextMs !== null && this.flights.free > 0) {
      wake.in(Math.max(nextMs, 0));
    }
    this.flights.rethrow();
    this.nonces.flights.rethrow();
  }

  private confirmedHeight(head: EvmBlock): number {
    return head.height - this.deps.network.confirmations + 1;
  }

  private async follow(head: EvmBlock, payment: EvmOutgoing): Promise<void> {
    try {
      await (payment.height === null ? this.look(head, payment) : this.confirm(head, payment));
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable)) {
        throw error;
      }
      this.report.note('evm payment not looked for', payment, { error });
      if (error instanceof EvmBudgetUsedUp) {
        this.report.budgetStop();
      }
      await this.deps.store.saveUnseen(payment, pauseAfter(error));
    }
  }

  /** Decides the end of a payment whose block has the confirmed depth, by its receipt of now. */
  private async confirm(head: EvmBlock, payment: EvmOutgoing): Promise<void> {
    const { network, store } = this.deps;
    const mined = await this.proof.minedOf(head, payment);
    if (mined === null || 'ahead' in mined) {
      // A node that is behind, or ahead of the head; it is asked again. A reorg is found by the head job.
      this.report.note('evm receipt of a payment not read', payment);
      return;
    }
    const { transaction, receipt } = mined;
    if (receipt.height > this.confirmedHeight(head)) {
      await store.saveHeight(network.id, head, payment, transaction);
      return;
    }
    const status = this.hasDone(payment, receipt) ? 'confirmed' : 'reverted';
    if (await store.end(network.id, head, payment, status, transaction)) {
      this.report.count(status);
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
      this.report.note('evm token payment without its transfer', payment);
    }
    return isMoved;
  }

  /**
   * Looks for a payment that is in no block: mined, waiting, lost, or replaced by another one. Also for a queued one whose
   * attempt had no answer: when a node shows it, it is sent, and followed as that from here on; else its next attempt
   * alone sends it again, after the pause it has already.
   */
  private async look(head: EvmBlock, looked: EvmOutgoing): Promise<void> {
    const { network, store, onLost } = this.deps;
    let payment = looked;
    if ((await store.nextStep(network.id, payment)) === 'settle') {
      await store.settle(network.id, payment);
      return;
    }
    const mined = await this.proof.minedOf(head, payment);
    if (mined !== null) {
      if ('ahead' in mined) {
        await store.saveUnseen(payment, MIN_BACKOFF_MS, mined.ahead);
        return;
      }
      await this.saveMined(head, payment, mined);
      this.noteGap(payment, mined.receipt.height);
      return;
    }
    const known = await this.proof.knownOf(payment);
    // In a block by the word of a node, or named by the history: soon again.
    const isSoon = payment.isNamed || (known !== null && known.height !== null);
    const nextMs = isSoon ? MIN_BACKOFF_MS : LOOK_AGAIN_MS;
    if (known !== null && payment.status === 'queued') {
      // Its answer was lost, not the payment: without this it could be neither sped up nor cancelled while it waits.
      if (await store.saveSeen(network.id, payment)) {
        this.report.count('broadcast');
      }
      payment = { ...payment, status: 'broadcast' };
    }
    if (known !== null && known.height !== null) {
      if (known.height > head.height) {
        await store.saveUnseen(payment, nextMs, known.height);
        return;
      }
      // Its receipt is missing, as at a node that is behind. The block itself shows whether it holds the payment.
      const transaction = await this.proof.includedIn(head, known.height, payment);
      if (transaction !== null) {
        await this.saveMined(head, payment, { transaction });
        this.noteGap(payment, known.height);
        return;
      }
    }
    const isUsed = Number(payment.addressNonce) > Number(payment.nonce);
    if ((known === null || isUsed) && (await this.decideByNonce(head, payment))) {
      return;
    }
    const isLost = known === null && !isUsed && payment.status === 'broadcast';
    // Only the newest version is ever sent again; the last look before it goes out is that of the sender.
    if (isLost && (await store.nextStep(network.id, payment)) === 'send') {
      await store.sendAgain(payment);
      onLost();
    }
    await store.saveUnseen(payment, nextMs);
  }

  /**
   * Whether the nonce is used for good at the confirmed depth, and then by what: one of the versions gets its block, or
   * another transaction, which is proven, replaces them all, or the proof that the nonce passed without any of them.
   * Nothing else ends the payment: while neither is proven, this throws, and the payment is looked for again.
   */
  private async decideByNonce(head: EvmBlock, payment: EvmOutgoing): Promise<boolean> {
    const { network, store } = this.deps;
    const user = await this.proof.userOfNonce(head, this.confirmedHeight(head), payment, () =>
      store.versionsOf(network.id, payment),
    );
    switch (user.by) {
      case 'unused':
        return false;
      case 'ahead':
        await store.saveUnseen(payment, MIN_BACKOFF_MS, user.height);
        return true;
      case 'ours':
        await this.saveMined(head, user.version, user);
        this.noteNonceGap(payment, user.transaction.block.height);
        // The end of that version ends this one too.
        await store.saveUnseen(payment, LOOK_AGAIN_MS);
        return true;
      case 'other':
      case 'passed': {
        const proof = user.by === 'other' ? user.transaction : user.passed;
        const replaced = await store.replace(network.id, head, payment, proof);
        if (replaced === false) {
          throw new EvmMoved(network.id);
        }
        if (replaced > 0) {
          this.report.count('replaced');
          this.noteNonceGap(payment, proof.block.height);
        } else {
          await store.saveUnseen(payment, LOOK_AGAIN_MS);
        }
        return true;
      }
    }
  }

  private async saveMined(
    head: EvmBlock,
    version: Parameters<EvmPaymentDependencies['store']['saveHeight']>[2],
    { transaction }: { transaction: Parameters<EvmPaymentDependencies['store']['saveHeight']>[3] },
  ): Promise<void> {
    const { network, store } = this.deps;
    const saved = await store.saveHeight(network.id, head, version, transaction);
    if (saved === false) {
      throw new EvmMoved(network.id);
    }
    if (saved > 0) {
      this.report.count('mined');
    }
  }

  /** The address of the payment was read up to its block, and that did not tell of it. */
  private noteGap(payment: EvmOutgoing, height: number): void {
    if (!payment.isNamed && payment.syncedHeight !== null && Number(payment.syncedHeight) >= height) {
      this.countGap(payment);
    }
  }

  /**
   * The nonce was used in this block of the confirmed depth, and no read of it at the heads since then told of that. What
   * was there before this service saw its first head is no gap.
   */
  private noteNonceGap(payment: EvmOutgoing, height: number): void {
    if (Number(payment.addressNonce) <= Number(payment.nonce) && height > this.firstHeight) {
      this.countGap(payment);
    }
  }

  private countGap(payment: EvmOutgoing): void {
    const help = 'Payments the safety net found in a block, or with a used nonce, without the event of that.';
    this.deps.metrics.inc('wallet_sync_evm_payment_event_gaps_total', help, { network: this.deps.network.id });
    this.report.note('evm payment event gap', payment);
  }
}
