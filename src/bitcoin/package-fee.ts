import { walletError } from '../common/wallet-error';
import { feeForVsize } from './fee-estimates';

/**
 * Child pays for parent: a payment that spends unconfirmed outputs is mined only together with its unconfirmed
 * ancestors, so the fee rate the user chose must hold for that package, not only for the payment itself.
 *
 * Bitcoin Core's default mempool policy: at most 25 transactions in a transaction's ancestor set (itself included)
 * and at most 101 kvB of their virtual sizes (`-limitancestorcount`, `-limitancestorsize`). A payment beyond them is
 * refused by every node with that policy, so prepare refuses it first (422 `TooManyUnconfirmedAncestors`).
 */
export const MAX_ANCESTOR_COUNT = 25;
export const MAX_ANCESTOR_VSIZE = 101_000;

/** An unconfirmed transaction the payment would depend on, as the sync service stored it. */
export type MempoolAncestor = {
  txid: string;
  /**
   * Sats; null when the sync service could not learn it. {@link packageFeeDeficit} (`POST prepare`) counts it as 0, so
   * the payment then pays for all of it; the two speed-up routes refuse it (`AncestryUnknown`).
   */
  fee: number | null;
  vsize: number;
  /** The txids of its own unconfirmed parents (each one a key of the same map). */
  parents: string[];
  /**
   * True when it may have unconfirmed parents the sync service never stored (Electrum named it with unconfirmed
   * parents, or did not say, and an input's transaction is not stored): its fee, size and chain limits are unknown, so
   * a payment never spends an output that depends on it.
   */
  unknownParents?: boolean;
};

/** What the payment adds for its unconfirmed ancestors. */
export type PackageFee = {
  /** Sats the payment pays on top of its own fee so the package reaches the fee rate; 0 when nothing is lacking. */
  fee: number;
  /** Unconfirmed transactions the payment depends on (its ancestors, itself not counted). */
  ancestorCount: number;
  /** vB of the ancestors the payment pays for (those not mined on their own at the fee rate); 0 without a deficit. */
  ancestorVsize: number;
};

/** The ancestor set of `txid` in `ancestors`, `txid` included. */
function ancestorSet(txid: string, ancestors: ReadonlyMap<string, MempoolAncestor>): Set<string> {
  const set = new Set<string>();
  const queue = [txid];
  while (queue.length > 0) {
    const next = queue.pop() as string;
    if (set.has(next) || !ancestors.has(next)) {
      continue;
    }
    set.add(next);
    queue.push(...(ancestors.get(next) as MempoolAncestor).parents);
  }
  return set;
}

const feeOf = (ancestor: MempoolAncestor): number => ancestor.fee ?? 0;

/**
 * The fee a payment of `childVsize` vB at `feeRate` sat/vB must add for its unconfirmed ancestors (`ancestors`: every
 * unconfirmed transaction it depends on, directly or not).
 *
 * Miners take ancestors without the payment as long as one of them, with those of its own ancestors not taken yet,
 * pays the fee rate: the one of the highest such rate first, then the rest is scored again. What is left the payment
 * pays for: the fee rate times its vsize minus the fee it already pays, rounded up, and never below 0. A parent that
 * pays the fee rate itself therefore adds nothing, and the surplus of a high-fee ancestor mined alone never lowers the
 * fee for a low-fee one that stays behind. An ancestor with an unknown fee counts with 0.
 *
 * Throws 422 `TooManyUnconfirmedAncestors` when the payment would have more than {@link MAX_ANCESTOR_COUNT} transactions
 * in its ancestor set or more than {@link MAX_ANCESTOR_VSIZE} vB with them.
 */
export function packageFeeDeficit(
  ancestors: ReadonlyMap<string, MempoolAncestor>,
  childVsize: number,
  feeRate: number,
): PackageFee {
  const all = [...ancestors.values()];
  const totalVsize = all.reduce((sum, ancestor) => sum + ancestor.vsize, 0);
  if (all.length + 1 > MAX_ANCESTOR_COUNT || totalVsize + childVsize > MAX_ANCESTOR_VSIZE) {
    throw walletError(422, 'TooManyUnconfirmedAncestors');
  }
  // The miner's selection by ancestor score: take the ancestor whose set (counting only what is not taken yet) has the
  // highest fee rate; while that rate meets the target, the set is mined without the payment and leaves, and the rest
  // is scored again. The surplus of a set mined alone never pays for what stays behind.
  const minedAlone = new Set<string>();
  for (;;) {
    let best: { set: MempoolAncestor[]; fee: number; vsize: number } | undefined;
    for (const ancestor of all) {
      if (minedAlone.has(ancestor.txid)) {
        continue;
      }
      const set = [...ancestorSet(ancestor.txid, ancestors)]
        .filter((txid) => !minedAlone.has(txid))
        .map((txid) => ancestors.get(txid) as MempoolAncestor);
      const vsize = set.reduce((sum, each) => sum + each.vsize, 0);
      const fee = set.reduce((sum, each) => sum + feeOf(each), 0);
      // fee / vsize > best.fee / best.vsize without the rounding of a division.
      if (!best || fee * best.vsize > best.fee * vsize) {
        best = { set, fee, vsize };
      }
    }
    if (!best || best.fee < feeForVsize(best.vsize, feeRate)) {
      break;
    }
    best.set.forEach((each) => minedAlone.add(each.txid));
  }
  const unpaid = all.filter((ancestor) => !minedAlone.has(ancestor.txid));
  const vsize = unpaid.reduce((sum, ancestor) => sum + ancestor.vsize, 0);
  const paid = unpaid.reduce((sum, ancestor) => sum + feeOf(ancestor), 0);
  // feeForVsize: ceil(rate × vsize) in integer steps of 0.1 sat/vB (the rate may be fractional).
  const fee = Math.max(0, feeForVsize(vsize, feeRate) - paid);
  return { fee, ancestorCount: all.length, ancestorVsize: fee > 0 ? vsize : 0 };
}
