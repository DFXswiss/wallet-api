import { walletError } from '../common/wallet-error';
import { DUST_THRESHOLD } from './bitcoin-network';
import { P2WPKH_SCRIPT_LENGTH, estimateVsize } from './coin-selection';
import { feeForVsize, feeRateOf } from './fee-estimates';

/**
 * Cancelling an unconfirmed outgoing payment of the account (feature `bitcoinCancel`, README.md "Cancel a payment"):
 * a replacement (BIP 125, and full-RBF of Bitcoin Core 28 and later) that spends every input of the payment and pays
 * everything but the fee back to an own address of the wallet. Once it is in a block, the payment can never be.
 *
 * The rules of Bitcoin Core that a replacement must meet (doc/policy/mempool-replacements.md):
 * - its fee rate is higher than the fee rate of the payment it replaces;
 * - its absolute fee is at least the payment's fee (and the fees of every transaction it evicts with it);
 * - the extra fee pays for its own size at the incremental relay fee rate.
 * Bitcoin Core since 29.1 (the DFX node runs 31) relays at 0.1 sat/vB increments (`-incrementalrelayfee` of 100
 * sat/kvB), so {@link INCREMENTAL_RELAY_SAT_PER_VB} is 0.1: a payment at 0.1 sat/vB can be cancelled at 0.2 sat/vB.
 */

/** sat/vB the replacement adds per vbyte of its own size on top of the payment's fee: the incremental relay fee. */
export const INCREMENTAL_RELAY_SAT_PER_VB = 0.1;

/** The state of the newest cancelling replacement of a payment, as the account sees it. */
export type CancellationState = 'pending' | 'cancelled' | 'confirmedFirst' | 'failed';

/** The outbox status of a payment or of its replacement. */
export type CancelOutgoingStatus = 'queued' | 'broadcast' | 'rejected' | 'failed' | 'confirmed' | 'replaced';

/** The vsize of a serialized transaction: its weight (stripped size × 3 + full size) over 4, rounded up. */
export function vsizeOf(fullBytes: number, strippedBytes: number): number {
  return Math.ceil((strippedBytes * 3 + fullBytes) / 4);
}

/** What the fee of a replacement is computed from. */
export type ReplacementFeeInput = {
  /** Number of inputs of the payment, all P2WPKH; the replacement spends all of them. */
  inputCount: number;
  totalInput: number;
  /** The fee and the vsize of the signed payment that is replaced, or of the stuck replacement of it that is outbid. */
  originalFee: number;
  originalVsize: number;
  /** The current `fast` rate of the fee estimates, sat/vB. */
  marketRate: number;
};

export type ReplacementFee = {
  fee: number;
  /** Upper bound of the replacement's vsize (72-byte signatures). */
  vsize: number;
  /** sat/vB, fee over vsize rounded up to the next 0.1 ({@link feeRateOf}). */
  feeRate: number;
  /** What reaches the own address. */
  refund: number;
};

/**
 * The fee of a replacement with one P2WPKH output: the highest of the market rate for its size, the payment's fee
 * plus {@link INCREMENTAL_RELAY_SAT_PER_VB} for its size, and one sat above the payment's fee rate for its size. The
 * vsize is an upper bound, so the real fee rate is at least the one this fee pays for it. 422 `CancelNotAffordable`
 * when the refund would be below the dust limit of a P2WPKH output.
 */
export function replacementFee(input: ReplacementFeeInput): ReplacementFee {
  const vsize = estimateVsize(input.inputCount, [P2WPKH_SCRIPT_LENGTH]);
  const fee = Math.max(
    feeForVsize(vsize, input.marketRate),
    input.originalFee + feeForVsize(vsize, INCREMENTAL_RELAY_SAT_PER_VB),
    Math.floor((input.originalFee * vsize) / input.originalVsize) + 1,
  );
  const refund = input.totalInput - fee;
  if (refund < DUST_THRESHOLD.wpkh) {
    throw walletError(422, 'CancelNotAffordable');
  }
  return { fee, vsize, feeRate: feeRateOf(fee, vsize), refund };
}

/** What the outbox knows about a payment and its newest cancelling replacement. */
export type CancelFacts = {
  status: CancelOutgoingStatus;
  replacesTxid: string | null;
  cancelStatus: CancelOutgoingStatus | null;
  /** Another queued or broadcast payment spends an output of this one. */
  hasDescendant: boolean;
  /**
   * A live prepared replacement of it that is not submitted yet (only read where a replacement is prepared or queued,
   * not in the account view).
   */
  cancelPrepared?: boolean;
  /**
   * The status of its live version (feature `bitcoinSpeedUp`): its speed-up in a block, else, while no version is in a
   * block, its newest speed-up that is queued or broadcast. Absent, or `status`, for a payment without one.
   */
  currentStatus?: CancelOutgoingStatus;
  /**
   * The provider of an OpenCryptoPay payment broadcasts it (feature `openCryptoPay`): the merchant counts on it, and only
   * the routes of that payment take it back.
   */
  handover?: boolean;
} & CancelStandsFacts;

/**
 * Why a cancellation that is `broadcast` may not stand in the way of a further version of the payment (a cancellation or
 * a speed-up), which spends the same coins, so that at most one of them is ever in a block.
 */
export type CancelStandsFacts = {
  /**
   * The node refuses it only for its fee and the chain sync has it in neither the mempool nor a block, as for a payment
   * whose coins are free (docs/payment-lifecycle.md, "A broadcast payment below the node's lowest fee"), and no queued or
   * broadcast payment spends its output. It can only be outbid.
   */
  cancelStuck?: boolean;
  /** A newer speed-up of the payment is live, which was let past it because it was stuck. */
  cancelOutdated?: boolean;
};

/** Whether the cancellation is on its way, so that no other version of the payment is prepared or queued beside it. */
export function cancelStands(
  facts: CancelStandsFacts & { cancelStatus: CancelOutgoingStatus | null | undefined },
): boolean {
  return (
    facts.cancelStatus === 'queued' ||
    (facts.cancelStatus === 'broadcast' && facts.cancelStuck !== true && facts.cancelOutdated !== true)
  );
}

/** The state of the newest replacement of a payment, or null when it has none. */
export function cancellationState(facts: CancelFacts): CancellationState | null {
  if (facts.cancelStatus === null) {
    return null;
  }
  if (facts.cancelStatus === 'confirmed') {
    return 'cancelled';
  }
  // The payment, or a speed-up of it (feature `bitcoinSpeedUp`), reached a block before the cancellation.
  if (facts.status === 'confirmed' || facts.currentStatus === 'confirmed') {
    return 'confirmedFirst';
  }
  if (facts.status === 'replaced') {
    return 'cancelled';
  }
  // A stuck one is still out and may be in a block; one a newer speed-up outbid is no longer what the payment waits for.
  if (facts.cancelStatus === 'queued' || (facts.cancelStatus === 'broadcast' && facts.cancelOutdated !== true)) {
    return 'pending';
  }
  return 'failed';
}

/**
 * Why the payment cannot be cancelled now, as the error the route answers, or null when it can: only a payment the
 * node accepted and no block holds (`broadcast`), that cancels nothing itself, whose outputs no other payment spends,
 * and without a replacement that is prepared, pending, or in a block. A failed replacement may be tried again, and so may
 * a stuck one, at a fee that outbids it ({@link CancelStandsFacts}). `submit` checks the same again for a replacement
 * under the spend lock, so a replacement is never queued for a payment that confirmed, was replaced, or got a
 * descendant meanwhile.
 */
export function cancelRefusal(facts: CancelFacts) {
  if (facts.replacesTxid !== null || facts.handover === true) {
    return walletError(409, 'PaymentNotCancellable');
  }
  // A speed-up of the payment in a block confirmed the payment; one that is queued is not out yet.
  if (facts.status === 'confirmed' || facts.currentStatus === 'confirmed') {
    return walletError(409, 'PaymentConfirmed');
  }
  if (facts.status === 'queued' || facts.currentStatus === 'queued') {
    return walletError(409, 'PaymentNotBroadcast');
  }
  if (facts.status !== 'broadcast') {
    return walletError(409, 'PaymentNotCancellable');
  }
  // One at a time, also while the first one is only prepared. A stuck one is the exception: the next one is priced
  // against it.
  if (cancelStands(facts) || facts.cancelStatus === 'confirmed' || facts.cancelPrepared === true) {
    return walletError(409, 'CancelPending');
  }
  if (facts.hasDescendant) {
    return walletError(409, 'PaymentHasDescendants');
  }
  return null;
}
