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
import { ROLL_BACK_PAYMENTS } from './evm-payment-versions';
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
/** Parts of a roll-back of many payments one run takes back, so what is due already does not wait for the last one. */
const PARTS_AT_ONCE = 10;
/** The pause after a reorg took the head of a look: the next one goes by the head that is there then. */
const MOVED_MS = 250;

type Store = EvmPaymentDependencies['store'];

/** The chain counted the nonce of the payment as used when it was read last. */
const isNonceUsed = ({ addressNonce, nonce }: EvmOutgoing): boolean => Number(addressNonce) > Number(nonce);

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
  private first: EvmBlock | null = null;

  /** `onLost`: a payment has to be sent, again or because a reorg opened it. */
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
    this.first ??= head;
    await this.takeBack();
    const confirmed = this.confirmedHeight(head);
    if (await store.followBlocks(network.id, head, confirmed)) {
      // A reorg takes the head, and what is due is for the new chain. Its end starts this again, and so does the pause.
      wake.in(MOVED_MS);
      this.flights.rethrow();
      this.nonces.flights.rethrow();
      return;
    }
    await this.nonces.start(head);
    const { free } = this.flights;
    if (free > 0) {
      for (const payment of await store.takeDue(network.id, head, confirmed, MIN_BACKOFF_MS, free, this.flights.ids)) {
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

  /** Writes what a reorg took of the payments, also one from before a start; the accounts were told with its head. */
  private async takeBack(): Promise<void> {
    const { network, store, wake, onLost } = this.deps;
    let isMore = true;
    let count = 0;
    for (let part = 0; part < PARTS_AT_ONCE && isMore; part += 1) {
      const taken = await store.takeBack(network.id);
      count += taken;
      isMore = taken === ROLL_BACK_PAYMENTS;
    }
    if (count > 0) {
      // It can have opened a version that was never sent.
      onLost();
    }
    if (isMore) {
      wake.in(0);
    }
  }

  private confirmedHeight(head: EvmBlock): number {
    return head.height - this.deps.network.confirmations + 1;
  }

  private async follow(head: EvmBlock, payment: EvmOutgoing): Promise<void> {
    const store = this.storeOf(head, payment);
    try {
      await (payment.height === null ? this.look(store, head, payment) : this.confirm(store, head, payment));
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

  /**
   * The store of one look, the only one its branches get: each write that changes what became of the payment notes by
   * itself whether an event had brought the look or only the timer. No branch decides that, so none can leave it out.
   */
  private storeOf(top: EvmBlock, payment: EvmOutgoing): Store {
    const { store } = this.deps;
    const noted = async <T extends number | boolean>(write: Promise<T>, height: number | null): Promise<T> => {
      const changed = await write;
      if (Number(changed) > 0) {
        await this.noteGap(top, payment, height);
      }
      return changed;
    };
    const writes: Pick<Store, 'saveHeight' | 'end' | 'replace' | 'settle'> = {
      saveHeight: (network, head, version, transaction) =>
        noted(store.saveHeight(network, head, version, transaction), transaction.block.height),
      end: (network, head, version, status, transaction) =>
        noted(store.end(network, head, version, status, transaction), transaction.block.height),
      replace: (network, head, version, proof) =>
        noted(store.replace(network, head, version, proof), proof.block.height),
      settle: (network, version) => noted(store.settle(network, version), null),
    };
    return Object.assign(Object.create(store), writes);
  }

  /**
   * The safety net found what no event had told of: a gap of the event path. Told of is a payment that news made due,
   * and one the history names or whose nonce the chain counts as used, as long as its look does not find the block yet.
   * What was on the chain before this service saw its first head is no gap.
   */
  private async noteGap(head: EvmBlock, payment: EvmOutgoing, height: number | null): Promise<void> {
    const isTold = payment.isTold || payment.isNamed || isNonceUsed(payment);
    if (isTold || (height !== null && (await this.wasThere(head, height)))) {
      return;
    }
    const help = 'Payments whose block, end or replacement the safety net found without an event of it.';
    this.deps.metrics.inc('wallet_sync_evm_payment_event_gaps_total', help, { network: this.deps.network.id });
    this.report.note('evm payment event gap', payment);
  }

  /**
   * Whether the proven block of this height was on the chain when this service saw its first head: that head or one below
   * it, while that very head is still on the chain. The same height after a reorg is another block, which came later. When
   * nobody can say, it does not count as there, so nothing is hidden.
   */
  private async wasThere(head: EvmBlock, height: number): Promise<boolean> {
    if (height > this.first.height) {
      return false;
    }
    try {
      return await this.proof.holds(head, this.first);
    } catch (error) {
      if (!(error instanceof EvmProviderUnavailable)) {
        throw error;
      }
      return false;
    }
  }

  /** Decides the end of a payment whose block has the confirmed depth, by its receipt of now. */
  private async confirm(store: Store, head: EvmBlock, payment: EvmOutgoing): Promise<void> {
    const { network } = this.deps;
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
  private async look(store: Store, head: EvmBlock, looked: EvmOutgoing): Promise<void> {
    const { network, onLost } = this.deps;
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
      await this.saveMined(store, head, payment, mined);
      return;
    }
    const known = await this.proof.knownOf(payment);
    // In a block by the word of a node, or named by the history: soon again, and news of it are not answered yet.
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
        await this.saveMined(store, head, payment, { transaction });
        return;
      }
    }
    const isUsed = isNonceUsed(payment);
    if ((known === null || isUsed) && (await this.decideByNonce(store, head, payment))) {
      return;
    }
    const isLost = known === null && !isUsed && payment.status === 'broadcast';
    // Only the newest version is ever sent again; the last look before it goes out is that of the sender.
    if (isLost && (await store.nextStep(network.id, payment)) === 'send') {
      await store.sendAgain(payment);
      onLost();
    }
    await store.saveUnseen({ ...payment, isTold: payment.isTold && isSoon }, nextMs);
  }

  /**
   * Whether the nonce is used for good at the confirmed depth, and then by what: one of the versions gets its block, or
   * another transaction, which is proven, replaces them all, or the proof that the nonce passed without any of them.
   * Nothing else ends the payment: while neither is proven, this throws, and the payment is looked for again.
   */
  private async decideByNonce(store: Store, head: EvmBlock, payment: EvmOutgoing): Promise<boolean> {
    const { network } = this.deps;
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
        await this.saveMined(store, head, user.version, user);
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
        } else {
          await store.saveUnseen(payment, LOOK_AGAIN_MS);
        }
        return true;
      }
    }
  }

  private async saveMined(
    store: Store,
    head: EvmBlock,
    version: Parameters<Store['saveHeight']>[2],
    { transaction }: { transaction: Parameters<Store['saveHeight']>[3] },
  ): Promise<void> {
    const { network } = this.deps;
    const saved = await store.saveHeight(network.id, head, version, transaction);
    if (saved === false) {
      throw new EvmMoved(network.id);
    }
    if (saved > 0) {
      this.report.count('mined');
    }
  }
}
