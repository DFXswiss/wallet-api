import { HttpException } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import type { HistoryView, UtxoView } from './account-view';
import { CancelOutgoingStatus, INCREMENTAL_RELAY_SAT_PER_VB } from './bitcoin-cancel';
import { MAX_PAYMENT_VERSIONS } from './bitcoin-limits';
import { DUST_THRESHOLD } from './bitcoin-network';
import type { ParentTransaction } from './bitcoin-send.store';
import { MAX_INPUTS, P2WPKH_INPUT_VBYTES, P2WPKH_SCRIPT_LENGTH, estimateVsize } from './coin-selection';
import { feeForVsize, feeRateOf, feeRateSteps, rateOfSteps } from './fee-estimates';
import { MAX_ANCESTOR_VSIZE, MempoolAncestor, PackageFee, packageFeeDeficit } from './package-fee';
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
 * is above the rate of the replaced version by at least the incremental relay fee, {@link INCREMENTAL_RELAY_SAT_PER_VB}.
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
 * The rate at which a miner takes a version that paid `fee` for `vsize` together with its unconfirmed `ancestors` (its
 * package rate), rounded up to the next 0.1 sat/vB ({@link feeRateOf}). Miners select by ancestor score: of the
 * transactions not taken yet, the one whose ancestor set (itself with its ancestors not taken yet) has the highest fee
 * rate is taken with that set, and the rest is scored again. Over the ancestors and the version alone, ancestors whose
 * set scores higher than the version's set are taken first (they pay for themselves, and their surplus pays for nothing
 * of the version); the version is taken with every ancestor still left, and the rate of that set is the version's
 * package rate. A miner may break a tie either way; here the version's set is taken, which gives the higher rate (taking
 * the tying ancestor set first leaves the version's set at the same rate, and every later set taken before it pays
 * more, which lowers it), so a replacement above this rate beats the live version either way. Without ancestors, and with ancestors that
 * pay at least the version's own rate, this is its own rate; ancestors it pays for make it lower, and ancestors whose
 * sets overlap may make it higher (their union may score above each of their sets). The fee a version lacks for a
 * target rate ({@link packageFeeDeficit}) is no monotonic function of that rate, so it does not define this rate. Every
 * ancestor's fee must be known ({@link assertAncestryKnown}).
 */
export function packageRate(fee: number, vsize: number, ancestors: ReadonlyMap<string, MempoolAncestor>): number {
  const left = new Set(ancestors.keys());
  /** The ancestor set of `txid` among the ancestors not taken yet, `txid` included. */
  const setOf = (txid: string): MempoolAncestor[] => {
    const set = new Map<string, MempoolAncestor>();
    const queue = [txid];
    while (queue.length > 0) {
      const next = queue.pop() as string;
      if (left.has(next) && !set.has(next)) {
        const ancestor = ancestors.get(next) as MempoolAncestor;
        set.set(next, ancestor);
        queue.push(...ancestor.parents);
      }
    }
    return [...set.values()];
  };
  const total = (set: MempoolAncestor[]) => ({
    fee: set.reduce((sum, each) => sum + (each.fee as number), 0),
    vsize: set.reduce((sum, each) => sum + each.vsize, 0),
  });
  for (;;) {
    // The version's set: itself and every ancestor not taken yet (all of them are its ancestors).
    const rest = total([...left].map((txid) => ancestors.get(txid) as MempoolAncestor));
    const own = { fee: fee + rest.fee, vsize: vsize + rest.vsize };
    let best: { set: MempoolAncestor[]; fee: number; vsize: number } | undefined;
    for (const txid of left) {
      const set = setOf(txid);
      const sum = total(set);
      // sum.fee / sum.vsize > best.fee / best.vsize without the rounding of a division.
      if (!best || sum.fee * best.vsize > best.fee * sum.vsize) {
        best = { set, ...sum };
      }
    }
    if (!best || best.fee * own.vsize <= own.fee * best.vsize) {
      return feeRateOf(own.fee, own.vsize);
    }
    best.set.forEach((each) => left.delete(each.txid));
  }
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
 * sat/kvB, each rate cut off, as Bitcoin Core up to v29 compares them (`CFeeRate`); a higher rate cut off is also a
 * higher exact rate, so newer nodes that compare exact rates accept it as well. `vsize` is an upper bound of the signed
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
 * ancestors of the inputs lack for the rate ({@link packageFeeDeficit}): the replacement has the same ancestors as the
 * live version, whose fee already paid for them. The fee comes from the change first; when it does not cover it, the
 * next candidate coin is added (only confirmed coins: rule 2), as long as a coin is worth more than the cost of spending
 * it. A coin whose previous transaction does not fit the rest of `previousBytesBudget` is skipped, so the signed PSBT
 * stays within the `psbt` limit of submit as a prepared payment does. The amount is never reduced.
 *
 * Throws 422 `AncestryUnknown` while an ancestor is not fully known ({@link assertAncestryKnown}); 422 `FeeRateTooLow`
 * when the rate is below {@link minimumSpeedUpRate} of the live version's package, or when the replacement's own rate
 * would not be above the live version's own rate in whole sat/kvB (a larger replacement at a low package rate), always
 * with `min`, the lowest rate from the requested one (and from the package minimum) up that these guards do not refuse
 * ({@link lowestAcceptedRate}): at `min` this function plans or refuses for another reason below;
 * 422 `SpeedUpSendsEverything` when the live version has no change and there is no candidate coin, 422
 * `InsufficientFunds` when change and candidates do not cover the fee (or more than {@link MAX_INPUTS} inputs would be
 * needed), 422 `PsbtTooLarge` instead when a coin was skipped for the budget, and 422 `TooManyUnconfirmedAncestors` of
 * {@link packageFeeDeficit}. The accepted rates need not be one range: a lower rate that needs fewer coins (or gives a
 * remainder below the dust limit to the fee) may be accepted where a higher one is refused.
 */
export function planSpeedUp<T extends SpeedUpCandidate>(input: SpeedUpPlanInput<T>): SpeedUpPlan<T> {
  assertAncestryKnown(input.ancestors);
  const floor = minimumSpeedUpRate(input.currentFee, input.currentVsize, input.ancestors);
  if (input.feeRate >= floor) {
    const plan = acceptedPlan(input, input.feeRate);
    if (plan) {
      return plan;
    }
  }
  throw walletError(422, 'FeeRateTooLow', { min: lowestAcceptedRate(input, Math.max(floor, input.feeRate)) });
}

/** The plan at `rate`, or null when its own rate is not above the live version's; throws what {@link planCoins} throws. */
function acceptedPlan<T extends SpeedUpCandidate>(input: SpeedUpPlanInput<T>, rate: number): SpeedUpPlan<T> | null {
  const plan = planCoins({ ...input, feeRate: rate });
  return ownRateAbove(plan.fee, plan.vsize, input.currentFee, input.currentVsize) ? plan : null;
}

/**
 * The rate `FeeRateTooLow` names (`min`): the lowest multiple of 0.1 sat/vB from `from` up that the rate guards do not
 * refuse, found by planning every step in turn: the first step whose plan ({@link planCoins}, with a remainder below the
 * dust limit in its fee) pays a higher own rate than the live version, or whose plan is refused for another reason (the
 * funds, the bound of the PSBT, the ancestor limits). A prepare at `min` answers that plan or that refusal, at that rate.
 * The steps end at the live version's own rate plus 0.1 sat/vB at the latest, which every plan meets (its fee is at
 * least that rate times its vsize, so its own rate is above the live version's by 100 sat/kvB). The rate may lie above
 * the bounds of a custom fee rate; a prepare at it then answers 422 `FeeRateOutOfRange`.
 */
function lowestAcceptedRate<T extends SpeedUpCandidate>(input: SpeedUpPlanInput<T>, from: number): number {
  for (let steps = feeRateSteps(from) as number; ; steps++) {
    try {
      if (acceptedPlan(input, rateOfSteps(steps))) {
        return rateOfSteps(steps);
      }
    } catch {
      // Refused for another reason than the rate: a prepare at this step answers that refusal.
      return rateOfSteps(steps);
    }
  }
}

/**
 * The coins and fee of {@link planSpeedUp} at the chosen rate: the fee of a replacement of `vsize` vB is the higher of
 * the package fee at the rate (`ceil(rate × vsize)` plus what the ancestors lack for it, {@link packageFeeDeficit}) and
 * the live fee plus the incremental relay fee for the new size (BIP 125 rules 3 and 4).
 */
function planCoins<T extends SpeedUpCandidate>(input: SpeedUpPlanInput<T>): SpeedUpPlan<T> {
  const candidates = input.candidates.filter((coin) => coin.value > feeForVsize(P2WPKH_INPUT_VBYTES, input.feeRate));
  const added: T[] = [];
  let next = 0;
  let budget = input.previousBytesBudget;
  let skipped = false;
  // What the ancestors lack for the rate does not depend on the replacement's size; only their limits do, checked for
  // every size below. Read once per rate.
  const firstVsize = estimateVsize(input.inputValues.length, [input.destinationScriptLength, P2WPKH_SCRIPT_LENGTH]);
  const packageFee = input.ancestors.size > 0 ? packageFeeDeficit(input.ancestors, firstVsize, input.feeRate) : null;
  const ancestorsVsize = [...input.ancestors.values()].reduce((sum, ancestor) => sum + ancestor.vsize, 0);
  for (;;) {
    const inputCount = input.inputValues.length + added.length;
    const vsize = estimateVsize(inputCount, [input.destinationScriptLength, P2WPKH_SCRIPT_LENGTH]);
    if (ancestorsVsize + vsize > MAX_ANCESTOR_VSIZE) {
      // As packageFeeDeficit refuses a payment beyond the limits of its ancestors.
      throw walletError(422, 'TooManyUnconfirmedAncestors');
    }
    const fee = Math.max(
      feeForVsize(vsize, input.feeRate) + (packageFee?.fee ?? 0),
      input.currentFee + feeForVsize(vsize, INCREMENTAL_RELAY_SAT_PER_VB),
    );
    const totalInput =
      input.inputValues.reduce((sum, value) => sum + value, 0) + added.reduce((sum, coin) => sum + coin.value, 0);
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
};

/**
 * The child that spends the parent's outputs to the wallet: its fee is `ceil(rate × vsize)` plus what the parent and
 * its unconfirmed ancestors lack for the rate ({@link packageFeeDeficit}), so the package pays the rate. Throws 422
 * `AncestryUnknown` while the fee of the parent or of an ancestor is not stored, or an ancestor's chain may go beyond
 * what is stored ({@link assertAncestryKnown}: the child cannot know what it pays for), 422
 * `TooManyUnconfirmedAncestors` beyond the ancestor limits, 422 `ParentFeeSufficient` when the ancestors lack nothing
 * (the parent is mined at the rate without help), and 422 `OutputBelowCost` when less than the dust limit of a P2WPKH
 * output would remain.
 */
export function planChildPaysForParent(input: ChildPlanInput): ChildPlan {
  assertAncestryKnown(input.ancestors);
  const vsize = estimateVsize(input.inputValues.length, [P2WPKH_SCRIPT_LENGTH]);
  const packageFee = packageFeeDeficit(input.ancestors, vsize, input.feeRate);
  if (packageFee.fee === 0) {
    throw walletError(422, 'ParentFeeSufficient');
  }
  const fee = feeForVsize(vsize, input.feeRate) + packageFee.fee;
  const totalInput = input.inputValues.reduce((sum, value) => sum + value, 0);
  const value = totalInput - fee;
  if (value < DUST_THRESHOLD.wpkh) {
    throw walletError(422, 'OutputBelowCost');
  }
  const ancestors = [...input.ancestors.values()];
  return {
    vsize,
    fee,
    value,
    totalInput,
    packageFee,
    // Every fee is known here (assertAncestryKnown above).
    currentFee: ancestors.reduce((sum, ancestor) => sum + (ancestor.fee as number), 0),
    currentVsize: ancestors.reduce((sum, ancestor) => sum + ancestor.vsize, 0),
  };
}

/** An outgoing row as `speedUpOfHistory` reads it. */
export type SpeedUpOutgoing = { txid: string; speedUp?: SpeedUpView; replacementKind?: 'cancel' | 'speedUp' | null };

/** A history row with the fields of the feature. */
export type HistorySpeedUpView = HistoryView & { speedUp: SpeedUpView; replacementKind: 'cancel' | 'speedUp' | null };

/**
 * What the incoming route reads of the unconfirmed parents of the history: the txids that are out-of-date versions of a
 * payment (`stale`: 409 `ParentReplaced`), and those with an unconfirmed ancestor, themselves included, whose fee or
 * chain is not stored (`ancestryUnknown`: 422 `AncestryUnknown`, {@link ancestryUnknown}).
 */
export type SpeedUpParents = { stale: ReadonlySet<string>; ancestryUnknown: ReadonlySet<string> };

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
 * then `AncestryUnknown` while the fee or chain of it or of an unconfirmed ancestor is not stored
 * (`parents.ancestryUnknown`). What needs the fee rate is decided by the route.
 */
export function historyWithSpeedUp(
  history: readonly HistoryView[],
  outgoing: readonly SpeedUpOutgoing[],
  utxos: readonly UtxoView[],
  reserved: ReadonlySet<string> = new Set(),
  parents: SpeedUpParents = { stale: new Set(), ancestryUnknown: new Set() },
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
        : parents.ancestryUnknown.has(entry.txid)
          ? 'AncestryUnknown'
          : null;
    const speedUp: SpeedUpView = reason === null ? { possible: true } : { possible: false, reason };
    return { ...entry, speedUp, replacementKind };
  });
}
