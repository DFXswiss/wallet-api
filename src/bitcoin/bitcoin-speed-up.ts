import { HttpException } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import type { HistoryView, UtxoView } from './account-view';
import { CancelOutgoingStatus, INCREMENTAL_RELAY_SAT_PER_VB } from './bitcoin-cancel';
import { MAX_PAYMENT_VERSIONS } from './bitcoin-limits';
import { DUST_THRESHOLD } from './bitcoin-network';
import type { ParentTransaction } from './bitcoin-send.store';
import { MAX_INPUTS, P2WPKH_INPUT_VBYTES, P2WPKH_SCRIPT_LENGTH, estimateVsize } from './coin-selection';
import { feeForVsize, feeRateOf, feeRateSteps, rateOfSteps, reachedFeeRateOf } from './fee-estimates';
import { MAX_ANCESTOR_COUNT, MAX_ANCESTOR_VSIZE, MempoolAncestor, PackageFee } from './package-fee';
import { txidFromSerialization } from './psbt-builder';
import { MAX_PREVIOUS_TRANSACTION_BYTES, ParsedTransaction, parseRawTransaction } from './raw-transaction';

/**
 * Speeding up an unconfirmed transaction (feature `bitcoinSpeedUp`, README.md "Speed up a transaction"):
 *
 * - outgoing, replace-by-fee (BIP 125): a payment of the account is replaced by the same payment (same destination,
 *   same amount) with a higher fee, paid from its change first and then from further confirmed coins of the wallet;
 * - incoming, child pays for parent: the wallet spends its outputs of an unconfirmed incoming transaction to itself
 *   with a fee that lets child, parent and the parent's unconfirmed ancestors together pay the chosen rate.
 *
 * The rules of Bitcoin Core that a replacement must meet (doc/policy/mempool-replacements.md): it pays at least the
 * absolute fee of what it replaces (rule 3), the extra fee pays for its own size at the incremental relay fee (rule 4),
 * and it adds no unconfirmed input that the replaced transaction did not have (rule 2). On top of these, its fee rate
 * is above the rate of the replaced version by at least the incremental relay fee, {@link INCREMENTAL_RELAY_SAT_PER_VB}:
 * 0.1 sat/vB, the default of Bitcoin Core since 29.1 (v29.0's default is 1 sat/vB, src/policy/policy.h line 42).
 */

/** The answer of `speedUp` on an outgoing or history row of `POST account`. */
export type SpeedUpView = { possible: boolean; reason?: string };

/** The kind of a prepared speed-up in the answer of its route. */
export type SpeedUpKind = 'speedUp' | 'childPaysForParent';

/**
 * Whether a transaction signals replaceability (BIP 125): an input with a sequence below `0xfffffffe`. The payments of
 * this service do unless they were prepared with `rbf: false`.
 */
export function signalsReplaceability(tx: ParsedTransaction): boolean {
  return tx.inputs.some((input) => input.sequence < 0xfffffffe);
}

/** What the outbox knows about a payment for its speed-up. */
export type SpeedUpFacts = {
  status: CancelOutgoingStatus;
  /** Set when the row is a replacement itself (a cancellation or a speed-up); its payment is sped up instead. */
  replacesTxid: string | null;
  /** The status of its newest cancellation, or null. */
  cancelStatus: CancelOutgoingStatus | null;
  /**
   * The status of its live version: its speed-up in a block (`confirmed`, also while a newer speed-up is still out),
   * else, while no version is in a block, its newest speed-up that is queued or broadcast, else its own.
   */
  currentStatus: CancelOutgoingStatus;
  /**
   * Another queued or broadcast payment spends an output of the payment or of its live version, or a live prepared
   * payment of the account, not submitted yet, spends an output of a version of it.
   */
  hasDescendant: boolean;
  /** The signed payment signals BIP 125 ({@link signalsReplaceability}). */
  signals: boolean;
};

/**
 * Why the payment cannot be sped up now, as the error the route answers, or null when it can: only a payment (not a
 * replacement) the node accepted, no version of which is in a block or queued, without a cancellation that is pending
 * or in a block, whose outputs no other payment spends, and that signals BIP 125. `submit` checks the same again under
 * the locks. A speed-up that the node refused leaves the payment as it was: it may be sped up again.
 */
export function speedUpRefusal(facts: SpeedUpFacts): HttpException | null {
  if (facts.replacesTxid !== null) {
    return walletError(409, 'SpeedUpNotPossible');
  }
  if (facts.status === 'confirmed' || facts.currentStatus === 'confirmed') {
    return walletError(409, 'PaymentAlreadyConfirmed');
  }
  if (facts.status === 'replaced' || facts.cancelStatus === 'confirmed') {
    // A speed-up of the payment in a block is its live version whatever newer speed-up is still out (the store reads a
    // confirmed speed-up first), so it is answered above; what replaced it here is its cancellation.
    return walletError(409, 'PaymentCancelled');
  }
  if (facts.status === 'queued' || facts.currentStatus === 'queued') {
    return walletError(409, 'PaymentNotBroadcast');
  }
  if (facts.status !== 'broadcast') {
    return walletError(409, 'SpeedUpNotPossible');
  }
  if (facts.cancelStatus === 'queued' || facts.cancelStatus === 'broadcast') {
    return walletError(409, 'CancelPending');
  }
  if (facts.hasDescendant) {
    return walletError(409, 'PaymentSpentOnward');
  }
  if (!facts.signals) {
    return walletError(409, 'PaymentNotReplaceable');
  }
  return null;
}

/**
 * Why a child cannot pay for the stored transaction `parent` (as `parentTransaction` reads it), or null while it waits
 * in the mempool: 404 `ParentNotFound` when it is not stored (the route passes undefined as well for a stored
 * transaction that pays none of the caller's addresses), 409 `ParentConfirmed` once a block holds it, 409
 * `ParentReplaced` once it left the mempool (replaced or evicted).
 */
export function parentStateRefusal(parent: ParentTransaction | undefined): HttpException | null {
  if (!parent) {
    return walletError(404, 'ParentNotFound');
  }
  if (parent.status === 'confirmed' || parent.blockHeight !== null) {
    return walletError(409, 'ParentConfirmed');
  }
  if (parent.status === 'dropped') {
    return walletError(409, 'ParentReplaced');
  }
  return null;
}

/** A version of a payment: its txid and signed transaction (hex) as the outbox stores them. */
export type PaymentVersion = { txid: string; rawHex: string };

/**
 * `versionTransactionsHex` of an outgoing speed-up: the signed transactions of the payment and of its `speedUps` (the
 * versions the store reads, oldest first), in that order, ending with the live version `currentTxid`. Null, so the
 * route answers 409 `SpeedUpNotPossible` instead of a gap, when they are no such chain: more than
 * {@link MAX_PAYMENT_VERSIONS} versions, a signed transaction that cannot be read or whose txid is not the stored one,
 * or a last version that is not `currentTxid`. A txid stored twice (the same transaction queued again) is one version.
 */
export function versionChain(
  payment: PaymentVersion,
  speedUps: readonly PaymentVersion[],
  currentTxid: string,
): string[] | null {
  const versions: PaymentVersion[] = [];
  for (const version of [payment, ...speedUps]) {
    // Stored twice: one version, at its first place, with the newest row's transaction (the one the outbox follows).
    const index = versions.findIndex((known) => known.txid === version.txid);
    if (index < 0) {
      versions.push(version);
    } else {
      versions[index] = version;
    }
  }
  if (versions.length > MAX_PAYMENT_VERSIONS || versions[versions.length - 1].txid !== currentTxid) {
    return null;
  }
  for (const version of versions) {
    let txid: string;
    try {
      txid = txidFromSerialization(parseRawTransaction(Buffer.from(version.rawHex, 'hex')).withoutWitness);
    } catch {
      return null;
    }
    if (txid !== version.txid) {
      return null;
    }
  }
  return versions.map((version) => version.rawHex);
}

/**
 * Whether the stored transaction `rawHex` (without witness, as `parentTransaction` reads it) has an output to one of
 * the output scripts `scripts`; false when it cannot be read. The incoming route answers the state of a stored
 * transaction only to an account it pays, so any other account learns nothing of what the service stores.
 */
export function paysOneOf(rawHex: string, scripts: readonly Uint8Array[]): boolean {
  let outputs: ParsedTransaction['outputs'];
  try {
    outputs = parseRawTransaction(Buffer.from(rawHex, 'hex'), MAX_PREVIOUS_TRANSACTION_BYTES).outputs;
  } catch {
    return false;
  }
  return outputs.some((output) => scripts.some((script) => output.script.equals(Buffer.from(script))));
}

/** The code of a wallet error. */
export function errorCode(error: HttpException): string {
  return (error.getResponse() as { code: string }).code;
}

/** `speedUp` of a row: possible, or the code of the refusal. */
export function speedUpView(refusal: HttpException | null): SpeedUpView {
  return refusal === null ? { possible: true } : { possible: false, reason: errorCode(refusal) };
}

/**
 * Whether an unconfirmed ancestor of a speed-up is not fully known: its fee is not stored (`fee` null), or its own
 * unconfirmed parents may go beyond what is stored (`unknownParents`). A speed-up then cannot price the package, so both
 * routes refuse it with 422 `AncestryUnknown` (retryable: the sync service stores the fee or the chain later).
 */
export function ancestryUnknown(ancestors: ReadonlyMap<string, MempoolAncestor>): boolean {
  return [...ancestors.values()].some((ancestor) => ancestor.fee === null || ancestor.unknownParents === true);
}

/** 422 `AncestryUnknown` while {@link ancestryUnknown}. */
export function assertAncestryKnown(ancestors: ReadonlyMap<string, MempoolAncestor>): void {
  if (ancestryUnknown(ancestors)) {
    throw walletError(422, 'AncestryUnknown');
  }
}

/**
 * Whether a transaction of `vsize` vB that spends from these unconfirmed ancestors would have more than
 * {@link MAX_ANCESTOR_COUNT} transactions in its ancestor set or more than {@link MAX_ANCESTOR_VSIZE} vB with them. It
 * reads only the count and the sizes, never a fee. The stored walk (`mempoolAncestors`) stops once it has found more
 * than {@link MAX_ANCESTOR_COUNT}, so a walk it cut off always exceeds the limits here: no rate is computed from it.
 */
export function exceedsAncestorLimits(ancestors: ReadonlyMap<string, MempoolAncestor>, vsize: number): boolean {
  const total = [...ancestors.values()].reduce((sum, ancestor) => sum + ancestor.vsize, 0);
  return ancestors.size + 1 > MAX_ANCESTOR_COUNT || total + vsize > MAX_ANCESTOR_VSIZE;
}

/**
 * 422 `TooManyUnconfirmedAncestors` while {@link exceedsAncestorLimits} for a transaction of `vsize` vB. Both routes
 * check it first, with the smallest transaction they may plan, before `AncestryUnknown` and before any rate is computed
 * from the ancestors: what exceeds the limits then is refused at every rate (every plan is at least that large) and
 * whatever else is unknown (an unknown chain only adds ancestors).
 */
export function assertAncestorLimits(ancestors: ReadonlyMap<string, MempoolAncestor>, vsize: number): void {
  if (exceedsAncestorLimits(ancestors, vsize)) {
    throw walletError(422, 'TooManyUnconfirmedAncestors');
  }
}

/** The vsize of the smallest child the incoming route plans: one P2WPKH input, one P2WPKH output (110 vB). */
export const SMALLEST_CHILD_VSIZE = estimateVsize(1, [P2WPKH_SCRIPT_LENGTH]);

/**
 * Whether the history row of an unconfirmed incoming transaction answers `TooManyUnconfirmedAncestors` for its stored
 * walk (it and its unconfirmed ancestors): when even the smallest child ({@link SMALLEST_CHILD_VSIZE}) would exceed the
 * ancestor limits, so the incoming route answers that at every rate, whatever is unknown. A child of more inputs is
 * larger; the route checks its own size.
 */
export function historyTooManyAncestors(walk: ReadonlyMap<string, MempoolAncestor>): boolean {
  return exceedsAncestorLimits(walk, SMALLEST_CHILD_VSIZE);
}

/**
 * Whether the history row of an unconfirmed incoming transaction answers `AncestryUnknown` for its stored walk: an
 * ancestor is not fully known ({@link ancestryUnknown}) and the walk is within the ancestor limits for the smallest
 * child ({@link historyTooManyAncestors}), which the route checks first.
 */
export function historyAncestryUnknown(walk: ReadonlyMap<string, MempoolAncestor>): boolean {
  return !historyTooManyAncestors(walk) && ancestryUnknown(walk);
}

/** A fee over a vsize, compared without the rounding of a division. */
export type Rate = { fee: number; vsize: number };

/** `a` pays a higher rate than `b`. */
const above = (a: Rate, b: Rate): boolean => a.fee * b.vsize > b.fee * a.vsize;

/**
 * The least whole fee for `vsize` vB above the rate `score`: `fee × score.vsize > score.fee × vsize`. Exact while the
 * quotient is below 2^36 sat (about 687 BTC): `score.vsize` is at most 101,000 vB (the ancestor limits are checked
 * first), so the product `score.fee × vsize` is then an integer below 2^53, and the rounded quotient lies within 2^-18
 * of the true one, nearer than the next integer is to a quotient that is not one (at least 1 / 101,000 away); cut off,
 * it is the exact floor.
 */
const feeAbove = (score: Rate, vsize: number): number => Math.floor((score.fee * vsize) / score.vsize) + 1;

/** The lower of the two rates (Bitcoin Core's ancestor score; `own` on a tie). */
const lowerOf = (own: Rate, withAncestors: Rate): Rate => (above(own, withAncestors) ? withAncestors : own);

/**
 * Whether Bitcoin Core (v29.0) sorts the transaction `a` before `b` when their scores tie, both txids in the hex they
 * are shown and stored in. `CompareTxMemPoolEntryByAncestorFee` then answers `a.GetTx().GetHash() < b.GetTx().GetHash()`
 * (src/txmempool.h lines 178-180): `Txid::operator<` is `uint256::Compare` (src/util/transaction_identifier.h lines
 * 20-21, 37), a `memcmp` of the 32 bytes in their internal order (src/uint256.h lines 64, 68), and the shown hex is
 * those bytes reversed (`base_blob::GetHex`, src/uint256.cpp lines 11-18). So the bytes of the hex are compared from the
 * last one to the first.
 */
export const txidBefore = (a: string, b: string): boolean =>
  Buffer.compare(Buffer.from(a, 'hex').reverse(), Buffer.from(b, 'hex').reverse()) < 0;

/**
 * The unconfirmed ancestors of a speed-up as a miner takes them, read once per prepare: the price of a replacement at any
 * rate ({@link deficit}) and the package rate of a version ({@link rateOf}) come from the same order, so they agree.
 *
 * Bitcoin Core (v29.0) assembles a block by ancestor score (`BlockAssembler::addPackageTxs`, src/node/miner.cpp
 * lines 299-438): of the transactions not taken yet it takes the one that sorts first (lines 346-366) together with its
 * ancestors not taken yet, then subtracts what it took from the ancestor totals of their descendants
 * (`UpdatePackagesForAdded`, lines 251-276; src/node/miner.h lines 132-137). The order is
 * `CompareTxMemPoolEntryByAncestorFee` (src/txmempool.h lines 163-201): the LOWER of a transaction's own rate and its
 * rate with those ancestors (lines 186-200), the higher first. So a transaction is never taken at more than its own rate,
 * and ancestors that score higher than the version are taken first (with their own ancestors); an ancestor that pays
 * more than the version but scores lower with its own ancestors is taken with the version.
 *
 * Over the ancestors alone that order does not depend on the version (it is their descendant): {@link taken} is it,
 * each step with the set taken and its score. Two ancestors whose scores tie are ordered by txid as Core orders them
 * ({@link txidBefore}; the keys of the map are the txids), so the order, and every answer of this class, does not
 * depend on the order of the map (the order the walk found the ancestors in). Core takes the next entry from two
 * indexes, the entries none of whose ancestors are taken yet (`mapTx` by `ancestor_score`) and those with ancestors
 * taken (`mapModifiedTx`), each sorted by that comparison, and takes the modified one only when it sorts first
 * (src/node/miner.cpp lines 346-366): of all entries not taken yet, the first by score and then by txid, as here.
 * Every ancestor's fee must be known ({@link assertAncestryKnown}). Only the version's own txid is not known before it
 * is signed: its ties are counted as each method says.
 */
export class AncestorPackage {
  /** The sets in the order a miner takes them without the version, each with its score. */
  private readonly taken: Array<{ set: Rate; score: Rate }> = [];
  private readonly total: Rate;

  constructor(private readonly ancestors: ReadonlyMap<string, MempoolAncestor>) {
    const left = new Set(ancestors.keys());
    const of = (txids: Iterable<string>): Rate =>
      [...txids].reduce(
        (sum, txid) => {
          const ancestor = ancestors.get(txid) as MempoolAncestor;
          return { fee: sum.fee + (ancestor.fee as number), vsize: sum.vsize + ancestor.vsize };
        },
        { fee: 0, vsize: 0 },
      );
    this.total = of(left);
    while (left.size > 0) {
      let best: { txid: string; txids: Set<string>; set: Rate; score: Rate } | undefined;
      for (const txid of left) {
        // The transaction with its ancestors not taken yet.
        const txids = new Set<string>();
        const queue = [txid];
        while (queue.length > 0) {
          const next = queue.pop() as string;
          if (left.has(next) && !txids.has(next)) {
            txids.add(next);
            queue.push(...(ancestors.get(next) as MempoolAncestor).parents);
          }
        }
        const set = of(txids);
        const score = lowerOf(of([txid]), set);
        // The higher score first; of two that tie, the txid Core sorts first.
        if (!best || above(score, best.score) || (!above(best.score, score) && txidBefore(txid, best.txid))) {
          best = { txid, txids, set, score };
        }
      }
      const chosen = best as { txid: string; txids: Set<string>; set: Rate; score: Rate };
      chosen.txids.forEach((txid) => left.delete(txid));
      this.taken.push({ set: chosen.set, score: chosen.score });
    }
  }

  /**
   * 422 `TooManyUnconfirmedAncestors` when a transaction of `vsize` vB would have more than {@link MAX_ANCESTOR_COUNT}
   * transactions in its ancestor set or more than {@link MAX_ANCESTOR_VSIZE} vB with them, as `packageFeeDeficit`
   * refuses a payment ({@link assertAncestorLimits} with the transaction's own size).
   */
  assertLimits(vsize: number): void {
    assertAncestorLimits(this.ancestors, vsize);
  }

  /**
   * What a transaction of `vsize` vB must pay on top of `ceil(rate × vsize)` so that a miner takes it at `feeRate` or
   * more, exactly: {@link leastFee} less `ceil(rate × vsize)`, never below 0. `ancestorVsize` is the vsize of the
   * ancestors taken together with it at the take-point of that least fee while the fee is above 0, and 0 when the fee
   * is 0 (the rate for its own size already makes a miner take it), also where a miner takes ancestors with it then;
   * the fee is at most `ceil(rate × ancestorVsize)`. `ancestorCount` is the number of all its unconfirmed ancestors.
   * Its shape is that of `packageFeeDeficit`.
   */
  deficit(vsize: number, feeRate: number): PackageFee {
    this.assertLimits(vsize);
    const least = this.leastFee(vsize, feeRate);
    const fee = least.fee - feeForVsize(vsize, feeRate);
    return { fee, ancestorCount: this.ancestors.size, ancestorVsize: fee > 0 ? least.ancestorVsize : 0 };
  }

  /**
   * The least fee at which Bitcoin Core's block assembly with `feeRate` as its minimum takes a transaction of `vsize` vB
   * with these ancestors at a score of `feeRate` or more (`BlockAssembler::addPackageTxs`, src/node/miner.cpp: the best
   * package by ancestor score next). Core itself stops at the first package whose fee with its ancestors left is below
   * the minimum for their size (lines 372-384), not at a score below it: "a score of `feeRate` or more" is the model's
   * criterion, stricter than Core's stop, so a transaction priced here is taken by Core at the rate.
   *
   * The ancestors are taken in the order of {@link taken} whatever the transaction pays (it is their descendant and
   * changes none of their scores). So the transaction is taken at the rate exactly when, for some take-point j, the first
   * j sets all score at least the rate ({@link takenAlone}), and its score after them, the lower of its own rate and its
   * rate with the ancestors left, `K_j(fee)`, is at least the rate and beats the next set (a tie counts against it:
   * Core breaks it by the transaction's own txid, which is not known before signing; then the next set, which scores at
   * least the rate, is taken first and take-point j + 1 applies). Ties among the ancestors are no such case: their txids
   * are known and order {@link taken} as Core orders them. Each `K_j` only rises with the fee, so "taken at the rate" is monotone in
   * the fee, and the least fee is the least, over the take-points, of the least integer fee meeting take-point j's
   * bounds: at most 25 take-points, no search. It never falls as the rate rises (a fee taken at a rate is taken at every
   * lower one: more sets qualify, every bound is lower).
   */
  leastFee(vsize: number, feeRate: number): { fee: number; ancestorVsize: number } {
    const prefix = this.takenAlone(feeRate);
    let left = this.total;
    let best = { fee: Number.POSITIVE_INFINITY, ancestorVsize: 0 };
    for (let j = 0; j <= prefix; j++) {
      // At least the rate: its own rate, and its rate with the ancestors left.
      let fee = Math.max(feeForVsize(vsize, feeRate), feeForVsize(vsize + left.vsize, feeRate) - left.fee);
      const next = this.taken[j];
      if (j < prefix) {
        // Above the next set's score, which is at least the rate: else that set is taken first.
        fee = Math.max(fee, feeAbove(next.score, vsize), feeAbove(next.score, vsize + left.vsize) - left.fee);
      }
      if (fee < best.fee) {
        best = { fee, ancestorVsize: left.vsize };
      }
      if (j < prefix) {
        left = { fee: left.fee - next.set.fee, vsize: left.vsize - next.set.vsize };
      }
    }
    return best;
  }

  /**
   * How many sets of {@link taken} a miner takes before a transaction at `feeRate`: the steps from the first on, as long
   * as each scores at least the rate. It only falls as the rate rises.
   */
  takenAlone(feeRate: number): number {
    const index = this.taken.findIndex((step) => step.score.fee < feeForVsize(step.score.vsize, feeRate));
    return index < 0 ? this.taken.length : index;
  }

  /**
   * The rate at which a miner takes a live version that paid `fee` for `vsize` with these ancestors, rounded up to the
   * next 0.1 sat/vB ({@link feeRateOf}): its score ({@link scoreOf}) with a tie of it and a set of ancestors counted FOR
   * it, the higher of the two scores it may get (Core breaks that tie by txid; ties among the ancestors are ordered by
   * txid as Core orders them, {@link txidBefore}). This is `currentFeeRate`, a floor: a replacement or a child
   * above it outscores the live version whichever way its own tie is broken, and a rate up to it is refused
   * (`FeeRateTooLow`, `ParentFeeSufficient`) even where the other order would leave the version a little lower. Never
   * above its own rate; without ancestors, and with ancestors that pay at least its own rate, its own rate.
   */
  rateOf(fee: number, vsize: number): number {
    const score = this.scoreOf(fee, vsize, 'for');
    return feeRateOf(score.fee, score.vsize);
  }

  /**
   * The rate a new transaction that pays `fee` for `vsize` reaches, rounded DOWN to 0.1 sat/vB: its score
   * ({@link scoreOf}) with a tie of it and a set of ancestors counted AGAINST it, the lower of the two scores it may get,
   * so a miner takes it at this rate or more whichever way that tie is broken (its txid is not known before signing). Used for the new rate the answer shows (`packageFeeRate`, the
   * `feeRate` of a child). It is at least the requested rate (a multiple of 0.1): the planned fee is at least the least
   * fee at which a miner takes the transaction at that rate with a tie counted against it ({@link leastFee}), and the
   * score only rises with the fee. So it is also above `currentFeeRate`, which every requested rate is above.
   */
  reachedRateOf(fee: number, vsize: number): number {
    const score = this.scoreOf(fee, vsize, 'against');
    return reachedFeeRateOf(score.fee, score.vsize);
  }

  /**
   * The score at which a miner takes a transaction that paid `fee` for `vsize` with these ancestors, exact (fee and
   * vsize): the lower of its own rate and its rate with the ancestors not taken yet, at the step a miner takes it. It is
   * taken before the next set of {@link taken} when it scores above that set, and on a tie of the two scores when `tie`
   * is `for` (with `against` that set is taken first). Taking the other set first can only lower its score (what is left
   * of its set loses a set that pays at least as much), so `against` gives the lower score and `for` the higher.
   */
  private scoreOf(fee: number, vsize: number, tie: 'for' | 'against'): Rate {
    let left = this.total;
    for (const step of this.taken) {
      const score = lowerOf({ fee, vsize }, { fee: fee + left.fee, vsize: vsize + left.vsize });
      if (tie === 'for' ? !above(step.score, score) : above(score, step.score)) {
        return score;
      }
      left = { fee: left.fee - step.set.fee, vsize: left.vsize - step.set.vsize };
    }
    return { fee, vsize };
  }
}

/** The package rate of a version that paid `fee` for `vsize` with its unconfirmed `ancestors` ({@link AncestorPackage.rateOf}). */
export function packageRate(fee: number, vsize: number, ancestors: ReadonlyMap<string, MempoolAncestor>): number {
  return new AncestorPackage(ancestors).rateOf(fee, vsize);
}

/**
 * The rate a new version that paid `fee` for `vsize` reaches with its unconfirmed `ancestors`, rounded down to 0.1
 * sat/vB, a tie counted against it ({@link AncestorPackage.reachedRateOf}).
 */
export function reachedPackageRate(
  fee: number,
  vsize: number,
  ancestors: ReadonlyMap<string, MempoolAncestor>,
): number {
  return new AncestorPackage(ancestors).reachedRateOf(fee, vsize);
}

/**
 * The lowest fee rate a replacement of a version that paid `fee` for `vsize` may choose: the rate of that version's
 * package ({@link packageRate}; its own rate without unconfirmed ancestors), plus {@link INCREMENTAL_RELAY_SAT_PER_VB}.
 */
export function minimumSpeedUpRate(
  fee: number,
  vsize: number,
  ancestors: ReadonlyMap<string, MempoolAncestor> = new Map(),
): number {
  return rateOfSteps(
    (feeRateSteps(packageRate(fee, vsize, ancestors)) as number) +
      (feeRateSteps(INCREMENTAL_RELAY_SAT_PER_VB) as number),
  );
}

/**
 * Whether a replacement of `vsize` vB that pays `fee` pays a higher rate of its own than the version it replaces
 * (`currentFee` over `currentVsize`): a node refuses a replacement whose own rate is not above it. Compared in whole
 * sat/kvB, each rate cut off, as Bitcoin Core v29.0 compares them (`PaysMoreThanConflicts`, src/policy/rbf.cpp lines
 * 149-150; `CFeeRate`, src/policy/feerate.h lines 64-69); a higher rate cut off is also a higher exact rate. This
 * comparison is v29.0's; what other versions of Bitcoin Core accept is not claimed. `vsize` is an upper bound of the signed
 * replacement's size, so the signed one pays at least this rate.
 */
export function ownRateAbove(fee: number, vsize: number, currentFee: number, currentVsize: number): boolean {
  return Math.floor((fee * 1000) / vsize) > Math.floor((currentFee * 1000) / currentVsize);
}

/** A further coin a speed-up may add: its value and the bytes of its previous transaction the PSBT carries. */
export type SpeedUpCandidate = { value: number; previousBytes: number };

/** What a replace-by-fee speed-up is computed from. */
export type SpeedUpPlanInput<T extends SpeedUpCandidate> = {
  /** The values of the live version's inputs, all P2WPKH; the replacement spends all of them. */
  inputValues: readonly number[];
  /** Sats to the destination; never changed. */
  amount: number;
  destinationScriptLength: number;
  /** The fee and the vsize of the signed live version. */
  currentFee: number;
  currentVsize: number;
  /** The chosen rate, sat/vB. */
  feeRate: number;
  /** Whether the live version has a change output. */
  hasChange: boolean;
  /** Further confirmed coins of the wallet that may be added, in the order to add them (largest first). */
  candidates: readonly T[];
  /**
   * Bytes of previous transactions the added coins may still put into the PSBT (`nonWitnessUtxo`, one copy per input):
   * `MAX_PREVIOUS_TRANSACTIONS_BYTES` less what the live version's inputs carry, as `POST prepare` bounds a payment.
   */
  previousBytesBudget: number;
  /** The unconfirmed ancestors of the inputs (every input's unconfirmed ancestry); empty when all are confirmed. */
  ancestors: ReadonlyMap<string, MempoolAncestor>;
  /**
   * The highest rate a prepare accepts, `max` of `feeRateLimits` (sat/vB): the search for the `min` of `FeeRateTooLow`
   * plans no rate above it.
   */
  maxFeeRate: number;
  /** Counts the steps the search for `min` plans, when given (a test pins the cost). */
  plannedSteps?: { count: number };
};

export type SpeedUpPlan<T> = {
  /** The coins added to the live version's inputs. */
  added: T[];
  /** Upper bound of the replacement's vsize (with a change output and 72-byte signatures). */
  vsize: number;
  fee: number;
  /** The new change; 0 when the remainder is below 294 sat and goes to the fee. */
  change: number;
  changeAddedToFee: number;
  totalInput: number;
  packageFee: PackageFee | null;
};

/**
 * The replacement of a payment's live version: the same amount to the same destination, a change output, and the fee
 * `max(ceil(rate × vsize) + packageFee, currentFee + ceil(0.1 × vsize))`, where `packageFee` is what unconfirmed
 * ancestors of the inputs lack for the rate ({@link AncestorPackage.deficit}): the replacement has the same ancestors as the
 * live version, whose fee already paid for them. The fee comes from the change first; when it does not cover it, the
 * next candidate coin is added (only confirmed coins: rule 2), as long as a coin is worth more than the cost of spending
 * it. A coin whose previous transaction does not fit the rest of `previousBytesBudget` is skipped, so the signed PSBT
 * stays within the `psbt` limit of submit as a prepared payment does. The amount is never reduced.
 *
 * Throws, in this order, 422 `TooManyUnconfirmedAncestors` when the ancestors exceed the limits with the smallest
 * replacement, the live version's inputs with a destination and a change output, the size of every plan without added
 * coins ({@link assertAncestorLimits}; so at every rate); 422 `AncestryUnknown` while an ancestor is not fully known
 * ({@link assertAncestryKnown}); 422 `FeeRateTooLow`
 * when the rate is below {@link minimumSpeedUpRate} of the live version's package, or when the replacement's own rate
 * would not be above the live version's own rate in whole sat/kvB (a larger replacement at a low package rate), always
 * with `min`, the lowest rate from the requested one (and from the package minimum) up to `maxFeeRate` that these guards
 * do not refuse ({@link lowestAcceptedRate}): at `min` this function plans or refuses for another reason below; 409
 * `SpeedUpNotPossible` instead when the guards refuse every rate up to `maxFeeRate` (no rate within the bounds of a
 * custom fee rate speeds the payment up); 422 `SpeedUpSendsEverything` when the live version has no change and there is
 * no candidate coin, 422 `InsufficientFunds` when change and candidates do not cover the fee (or more than
 * {@link MAX_INPUTS} inputs would be needed), 422 `PsbtTooLarge` instead when a coin was skipped for the budget, and 422
 * `TooManyUnconfirmedAncestors` for the size of the plan ({@link AncestorPackage.assertLimits}). The accepted rates need not be one range: a lower
 * rate that needs fewer coins (or gives a remainder below the dust limit to the fee) may be accepted where a higher one
 * is refused.
 */
export function planSpeedUp<T extends SpeedUpCandidate>(input: SpeedUpPlanInput<T>): SpeedUpPlan<T> {
  // The limits first, with the smallest replacement (every plan is at least as large; each checks its own size), before
  // the floor is computed from the ancestors.
  assertAncestorLimits(
    input.ancestors,
    estimateVsize(input.inputValues.length, [input.destinationScriptLength, P2WPKH_SCRIPT_LENGTH]),
  );
  assertAncestryKnown(input.ancestors);
  const ancestors = new AncestorPackage(input.ancestors);
  const floor = rateOfSteps(
    (feeRateSteps(ancestors.rateOf(input.currentFee, input.currentVsize)) as number) +
      (feeRateSteps(INCREMENTAL_RELAY_SAT_PER_VB) as number),
  );
  if (input.feeRate >= floor) {
    const plan = acceptedPlan(input, ancestors, input.feeRate);
    if (plan) {
      return plan;
    }
  }
  const min = lowestAcceptedRate(input, ancestors, Math.max(floor, input.feeRate));
  if (min === null) {
    throw walletError(409, 'SpeedUpNotPossible');
  }
  throw walletError(422, 'FeeRateTooLow', { min });
}

/** The plan at `rate`, or null when its own rate is not above the live version's; throws what {@link planCoins} throws. */
function acceptedPlan<T extends SpeedUpCandidate>(
  input: SpeedUpPlanInput<T>,
  ancestors: AncestorPackage,
  rate: number,
): SpeedUpPlan<T> | null {
  const plan = planCoins({ ...input, feeRate: rate }, ancestors);
  return ownRateAbove(plan.fee, plan.vsize, input.currentFee, input.currentVsize) ? plan : null;
}

/**
 * The rate `FeeRateTooLow` names (`min`): the lowest multiple of 0.1 sat/vB from `from` up to `maxFeeRate` that the rate
 * guards do not refuse: the first step whose plan ({@link planCoins}, with a remainder below the dust limit in its fee)
 * pays a higher own rate than the live version, or whose plan is refused for another reason (the funds, the bound of
 * the PSBT, the ancestor limits). A prepare at `min` answers that plan or that refusal, at that rate. Null when the
 * own-rate rule refuses every step up to `maxFeeRate`.
 *
 * Exactly the first such step, without planning every step: after a refused plan the search goes on at the next step
 * where its outcome may change ({@link nextChange}); every step before it is refused the same way. A plan is made only
 * at such steps: each one changes the usable coins (at most once per coin over all rates), or the number of coins or
 * whether the plan keeps change within those (at most twice per number of coins), so at most
 * `3 × (coins + 1) × (coins + 1)` plans, and never more than one per step up to `maxFeeRate`.
 */
function lowestAcceptedRate<T extends SpeedUpCandidate>(
  input: SpeedUpPlanInput<T>,
  ancestors: AncestorPackage,
  from: number,
): number | null {
  const last = feeRateSteps(input.maxFeeRate) as number;
  // The coin values, ascending: the usable coins at a rate are those above a value, counted by halving.
  const values = input.candidates.map((coin) => coin.value).sort((a, b) => a - b);
  let steps = feeRateSteps(from) as number;
  while (steps <= last) {
    if (input.plannedSteps) {
      input.plannedSteps.count++;
    }
    let plan: SpeedUpPlan<T>;
    try {
      plan = planCoins({ ...input, feeRate: rateOfSteps(steps) }, ancestors);
    } catch {
      // Refused for another reason than the rate: a prepare at this step answers that refusal.
      return rateOfSteps(steps);
    }
    if (ownRateAbove(plan.fee, plan.vsize, input.currentFee, input.currentVsize)) {
      return rateOfSteps(steps);
    }
    steps = nextChange(input, ancestors, values, plan, steps, last + 1);
  }
  return null;
}

/**
 * The first step after `steps` (at most `end`) at which the plan of a step may differ from `plan`, the plan at `steps`
 * that the own-rate rule refused. Up to the next change of the usable coins (those worth more than their own fee; they
 * only shrink as the rate rises), every plan spends the same coins in the same order, and its fee before the coins,
 * `max(least fee at the rate, currentFee + ceil(0.1 × vsize))` for a given vsize, only grows with the rate (the least
 * fee never falls as the rate rises, {@link AncestorPackage.leastFee}). So the
 * plan keeps the number of coins of `plan` until that fee no longer fits them, keeps its change until the remainder
 * falls below the dust limit, and, with change, is refused by the own-rate rule until that fee pays a higher own rate;
 * without change its fee, the whole remainder, does not move. The first of these steps is found by halving, each
 * condition turning once.
 */
function nextChange<T extends SpeedUpCandidate>(
  input: SpeedUpPlanInput<T>,
  ancestors: AncestorPackage,
  values: readonly number[],
  plan: SpeedUpPlan<T>,
  steps: number,
  end: number,
): number {
  /** The first index in [low, high) where `turns` holds, `turns` false then true; `high` when none. */
  const firstIndex = (turns: (at: number) => boolean, low: number, high: number): number => {
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (turns(middle)) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    return high;
  };
  // The usable coins: the values above their own fee at the rate (the coins of `values` from the first such one on).
  const usable = (at: number) => {
    const cost = feeForVsize(P2WPKH_INPUT_VBYTES, rateOfSteps(at));
    return values.length - firstIndex((index) => values[index] > cost, 0, values.length);
  };
  const coins = usable(steps);
  /** The first step in (steps, before) where `turns` holds, `turns` false then true; `before` when none. */
  const first = (turns: (at: number) => boolean, before: number): number => firstIndex(turns, steps + 1, before);
  const regimeEnd = first((at) => usable(at) !== coins, end);
  const feeAt = (at: number) => {
    const rate = rateOfSteps(at);
    // 0 without ancestors; `plan.vsize` is within the ancestor limits (planCoins checked it).
    return Math.max(
      feeForVsize(plan.vsize, rate) + ancestors.deficit(plan.vsize, rate).fee,
      input.currentFee + feeForVsize(plan.vsize, INCREMENTAL_RELAY_SAT_PER_VB),
    );
  };
  const remainder = (at: number) => plan.totalInput - input.amount - feeAt(at);
  let next = first((at) => remainder(at) < 0, regimeEnd);
  if (plan.change > 0) {
    next = first((at) => remainder(at) < DUST_THRESHOLD.wpkh, next);
    next = first((at) => ownRateAbove(feeAt(at), plan.vsize, input.currentFee, input.currentVsize), next);
  }
  return next;
}

/**
 * The coins and fee of {@link planSpeedUp} at the chosen rate: the fee of a replacement of `vsize` vB is the higher of
 * the package fee at the rate (`ceil(rate × vsize)` plus what the ancestors lack for it, {@link AncestorPackage.deficit})
 * and the live fee plus the incremental relay fee for the new size (BIP 125 rules 3 and 4).
 */
function planCoins<T extends SpeedUpCandidate>(input: SpeedUpPlanInput<T>, ancestors: AncestorPackage): SpeedUpPlan<T> {
  const cost = feeForVsize(P2WPKH_INPUT_VBYTES, input.feeRate);
  const candidates = input.candidates.filter((coin) => coin.value > cost);
  const added: T[] = [];
  let next = 0;
  let budget = input.previousBytesBudget;
  let skipped = false;
  let totalInput = input.inputValues.reduce((sum, value) => sum + value, 0);
  for (;;) {
    const inputCount = input.inputValues.length + added.length;
    const vsize = estimateVsize(inputCount, [input.destinationScriptLength, P2WPKH_SCRIPT_LENGTH]);
    // The least package fee depends on the replacement's size (its score with the ancestors left does). `deficit` checks
    // the ancestor limits for this size; without ancestors they cannot be exceeded (MAX_INPUTS inputs stay far below
    // MAX_ANCESTOR_VSIZE).
    const packageFee = input.ancestors.size > 0 ? ancestors.deficit(vsize, input.feeRate) : null;
    const fee = Math.max(
      feeForVsize(vsize, input.feeRate) + (packageFee?.fee ?? 0),
      input.currentFee + feeForVsize(vsize, INCREMENTAL_RELAY_SAT_PER_VB),
    );
    const rest = totalInput - input.amount - fee;
    if (rest >= DUST_THRESHOLD.wpkh) {
      return { added, vsize, fee, change: rest, changeAddedToFee: 0, totalInput, packageFee };
    }
    if (rest >= 0) {
      return { added, vsize, fee: fee + rest, change: 0, changeAddedToFee: rest, totalInput, packageFee };
    }
    // The next coin whose previous transaction fits the rest of the budget.
    while (next < candidates.length && candidates[next].previousBytes > budget) {
      next++;
      skipped = true;
    }
    if (next === candidates.length || inputCount === MAX_INPUTS) {
      if (!input.hasChange && candidates.length === 0) {
        // Only a smaller amount could pay the higher fee, which a speed-up never does.
        throw walletError(422, 'SpeedUpSendsEverything');
      }
      // As `POST prepare`: a selection that fails after a coin was left out for the budget answers `PsbtTooLarge`.
      throw walletError(422, skipped ? 'PsbtTooLarge' : 'InsufficientFunds');
    }
    budget -= candidates[next].previousBytes;
    totalInput += candidates[next].value;
    added.push(candidates[next]);
    next++;
  }
}

/**
 * The free outputs of a parent its child spends: the PSBT carries the parent (`parentBytes`, without witness) once per
 * input (`nonWitnessUtxo`), so at most as many as copies of it fit `budget` (`MAX_PREVIOUS_TRANSACTIONS_BYTES`, the
 * bound of `POST prepare`) and at most {@link MAX_INPUTS}; the largest first when not all fit, answered in output order.
 * 422 `PsbtTooLarge` when not even one copy fits. A standard transaction has at most 100,000 bytes without witness,
 * so a child of one spends at least six of its outputs.
 */
export function childInputs<T extends { vout: number; value: number }>(
  free: readonly T[],
  parentBytes: number,
  budget: number,
): T[] {
  const fitting = Math.min(MAX_INPUTS, Math.floor(budget / parentBytes));
  if (fitting === 0) {
    throw walletError(422, 'PsbtTooLarge');
  }
  // Array sort is stable: of equal values the earlier output stays first.
  return [...free]
    .sort((a, b) => b.value - a.value)
    .slice(0, fitting)
    .sort((a, b) => a.vout - b.vout);
}

/** What a child that pays for its parent is computed from. */
export type ChildPlanInput = {
  /** The values of the parent's outputs the child spends, all P2WPKH. */
  inputValues: readonly number[];
  feeRate: number;
  /** The txid of the parent, a key of `ancestors`. */
  parentTxid: string;
  /** The parent and its unconfirmed ancestors ({@link MempoolAncestor}), the parent included. */
  ancestors: ReadonlyMap<string, MempoolAncestor>;
};

export type ChildPlan = {
  /** Upper bound of the child's vsize (one P2WPKH output). */
  vsize: number;
  fee: number;
  /** What the child pays back to the wallet. */
  value: number;
  totalInput: number;
  packageFee: PackageFee;
  /** Fee and vsize of the parent with its unconfirmed ancestors. */
  currentFee: number;
  currentVsize: number;
  /**
   * The package rate of the parent now: the score at which a miner takes it with its ancestors, rounded UP to 0.1
   * ({@link packageRate}), so it may be up to 0.1 above what the parent pays.
   */
  currentFeeRate: number;
  /**
   * The package rate of the child, with the parent and its ancestors, rounded DOWN to 0.1
   * ({@link AncestorPackage.reachedRateOf}): a rate the child reaches, at least the requested rate, above
   * `currentFeeRate`.
   */
  feeRate: number;
};

/**
 * The child that spends the parent's outputs to the wallet: its fee is exactly the least fee at which a miner takes
 * it with the parent and its unconfirmed ancestors at the rate or more ({@link AncestorPackage.leastFee}; `packageFee`
 * is what that adds to `ceil(rate × vsize)`), with the one exception below. Throws, in this order, 409
 * `ParentConfirmed` when `ancestors` lacks the parent (the walk reads only transactions without a block, so the chain
 * sync stored the parent's block after its state was read), 422 `TooManyUnconfirmedAncestors` beyond the ancestor limits ({@link assertAncestorLimits}, before anything is computed
 * from the ancestors), 422 `AncestryUnknown` while the fee of the parent or of an ancestor is not stored, or an
 * ancestor's chain may go beyond what is stored ({@link assertAncestryKnown}: the child cannot know what it pays for),
 * 422 `ParentFeeSufficient` when the rate is not above the
 * parent's current fee rate as answered (`currentFeeRate`, its package rate rounded UP to 0.1; the parent itself may
 * pay up to 0.1 less, so the refusal says the rate is not above that figure, not that the parent pays it), so the lowest
 * rate a child is planned for is `currentFeeRate + 0.1` as for a replacement and the answer never shows a new rate equal
 * to the current one, and 422 `OutputBelowCost` when less than the dust limit of a P2WPKH output would remain.
 *
 * The exception: rarely the child alone at `ceil(rate × vsize)` is already taken at the rate (the ancestors taken with
 * it pay more than the rate together although the parent's own package rate is below it: an ancestor that pays much is
 * taken only with one that pays little), so the ancestors lack nothing. It still carries 1 sat for them, the least
 * whole fee, because a child that pays nothing for its parent is refused by the device (`@dfx.swiss/wallet`,
 * `verifyBitcoinChildPaysForParentPrepare`).
 */
export function planChildPaysForParent(input: ChildPlanInput): ChildPlan {
  // The walk holds every stored transaction without a block it reaches, the parent first (`mempoolAncestors`, also a
  // dropped one): without the parent, the chain sync stored the parent's block after the route read its state.
  const parent = input.ancestors.get(input.parentTxid);
  if (parent === undefined) {
    throw walletError(409, 'ParentConfirmed');
  }
  const vsize = estimateVsize(input.inputValues.length, [P2WPKH_SCRIPT_LENGTH]);
  // The limits first, with the child's size, before the parent's rate is computed from the ancestors.
  assertAncestorLimits(input.ancestors, vsize);
  assertAncestryKnown(input.ancestors);
  const ofParent = new Map([...input.ancestors].filter(([txid]) => txid !== input.parentTxid));
  const currentFeeRate = packageRate(parent.fee as number, parent.vsize, ofParent);
  if ((feeRateSteps(input.feeRate) as number) <= (feeRateSteps(currentFeeRate) as number)) {
    throw walletError(422, 'ParentFeeSufficient');
  }
  const ancestors = new AncestorPackage(input.ancestors);
  const deficit = ancestors.deficit(vsize, input.feeRate);
  const packageFee =
    deficit.fee > 0
      ? deficit
      : // The ancestors taken with the child at its least fee: never none here, as the parent would then be taken alone
        // at the rate, which ParentFeeSufficient refused above.
        { ...deficit, fee: 1, ancestorVsize: ancestors.leastFee(vsize, input.feeRate).ancestorVsize };
  const fee = feeForVsize(vsize, input.feeRate) + packageFee.fee;
  const totalInput = input.inputValues.reduce((sum, value) => sum + value, 0);
  const value = totalInput - fee;
  if (value < DUST_THRESHOLD.wpkh) {
    throw walletError(422, 'OutputBelowCost');
  }
  const all = [...input.ancestors.values()];
  return {
    vsize,
    fee,
    value,
    totalInput,
    packageFee,
    // Every fee is known here (assertAncestryKnown above).
    currentFee: all.reduce((sum, ancestor) => sum + (ancestor.fee as number), 0),
    currentVsize: all.reduce((sum, ancestor) => sum + ancestor.vsize, 0),
    currentFeeRate,
    feeRate: ancestors.reachedRateOf(fee, vsize),
  };
}

/** An outgoing row as `speedUpOfHistory` reads it. */
export type SpeedUpOutgoing = { txid: string; speedUp?: SpeedUpView; replacementKind?: 'cancel' | 'speedUp' | null };

/** A history row with the fields of the feature. */
export type HistorySpeedUpView = HistoryView & { speedUp: SpeedUpView; replacementKind: 'cancel' | 'speedUp' | null };

/**
 * What the incoming route reads of the unconfirmed parents of the history: the txids that are out-of-date versions of a
 * payment (`stale`: 409 `ParentReplaced`), those whose walk exceeds the ancestor limits even for the smallest child
 * (`tooManyAncestors`: 422 `TooManyUnconfirmedAncestors`, {@link historyTooManyAncestors}), and those with an
 * unconfirmed ancestor, themselves included, whose fee or chain is not stored (`ancestryUnknown`: 422
 * `AncestryUnknown`, {@link historyAncestryUnknown}).
 */
export type SpeedUpParents = {
  stale: ReadonlySet<string>;
  tooManyAncestors: ReadonlySet<string>;
  ancestryUnknown: ReadonlySet<string>;
};

/**
 * `speedUp` and `replacementKind` of the history rows of `POST account` (feature `bitcoinSpeedUp`), from what the
 * account answer holds: a transaction the account sent (an outgoing row), confirmed or not, answers what its outgoing
 * row answers; a confirmed incoming or `self` one without such a row answers `ParentConfirmed`, as the incoming route;
 * a confirmed outgoing one without such a row answers `PaymentAlreadyConfirmed` (the one exception to the route, which
 * answers 404 `PaymentNotFound`: the answer cannot tell an outgoing row older than the recent ones from a payment not
 * sent through this service); another unconfirmed outgoing one was not sent through this service (404
 * `PaymentNotFound` on the route); an incoming one (or a transfer between own addresses not sent through this service) can be sped up by its
 * child while the wallet has an unspent output of it that no payment spends or reserves: `utxos` leave out what a
 * mempool transaction or a queued or broadcast payment spends, `reserved` names the outputs (`txid:vout`) live prepared
 * payments reserve, which the route counts as taken as well (`parentOutputs`). In the order of the route, such a row
 * answers `ParentReplaced` when it is an out-of-date version of a payment (`parents.stale`), then `OutputAlreadySpent`,
 * then `TooManyUnconfirmedAncestors` when the stored walk exceeds the ancestor limits even for the smallest child
 * (`parents.tooManyAncestors`, {@link historyTooManyAncestors}; the route answers that at every rate), then
 * `AncestryUnknown` while the fee or chain of it or of an unconfirmed ancestor is not stored
 * (`parents.ancestryUnknown`, {@link historyAncestryUnknown}). What needs the fee rate, and the limits for a child of
 * more than one input, are decided by the route.
 */
export function historyWithSpeedUp(
  history: readonly HistoryView[],
  outgoing: readonly SpeedUpOutgoing[],
  utxos: readonly UtxoView[],
  reserved: ReadonlySet<string> = new Set(),
  parents: SpeedUpParents = { stale: new Set(), tooManyAncestors: new Set(), ancestryUnknown: new Set() },
): HistorySpeedUpView[] {
  const byTxid = new Map(outgoing.map((row) => [row.txid, row]));
  const unspent = new Set(
    utxos.filter((utxo) => !utxo.confirmed && !reserved.has(`${utxo.txid}:${utxo.vout}`)).map((utxo) => utxo.txid),
  );
  return history.map((entry) => {
    const row = byTxid.get(entry.txid);
    const replacementKind = row?.replacementKind ?? null;
    if (row) {
      return { ...entry, speedUp: row.speedUp ?? { possible: false, reason: 'SpeedUpNotPossible' }, replacementKind };
    }
    if (entry.confirmed) {
      // Without an outgoing row, a confirmed outgoing transaction keeps `PaymentAlreadyConfirmed` although the route
      // answers 404 `PaymentNotFound`: the answer cannot tell a payment older than its recent outgoing rows from one
      // not sent through this service. Another one is a parent the incoming route refuses as `ParentConfirmed`.
      const reason = entry.direction === 'outgoing' ? 'PaymentAlreadyConfirmed' : 'ParentConfirmed';
      return { ...entry, speedUp: { possible: false, reason }, replacementKind };
    }
    if (entry.direction === 'outgoing') {
      return { ...entry, speedUp: { possible: false, reason: 'PaymentNotFound' }, replacementKind };
    }
    const reason = parents.stale.has(entry.txid)
      ? 'ParentReplaced'
      : !unspent.has(entry.txid)
        ? 'OutputAlreadySpent'
        : parents.tooManyAncestors.has(entry.txid)
          ? 'TooManyUnconfirmedAncestors'
          : parents.ancestryUnknown.has(entry.txid)
            ? 'AncestryUnknown'
            : null;
    const speedUp: SpeedUpView = reason === null ? { possible: true } : { possible: false, reason };
    return { ...entry, speedUp, replacementKind };
  });
}
