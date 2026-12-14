import { walletError } from '../common/wallet-error';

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
  /** Sats; null when the sync service could not learn it (counted as 0: the payment then pays for all of it). */
  fee: number | null;
  vsize: number;
  /** The txids of its own unconfirmed parents (each one a key of the same map). */
  parents: string[];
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
 * An ancestor whose own ancestor set (itself included) already pays the fee rate is mined without the payment, together
 * with that set, so it and its ancestors are left out. The payment pays for the rest: the fee rate times their vsize
 * minus the fee they already pay, rounded up, and never below 0. A parent that pays the fee rate itself therefore adds
 * nothing. An ancestor with an unknown fee counts with 0.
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
  const minedAlone = new Set<string>();
  for (const ancestor of all) {
    if (minedAlone.has(ancestor.txid)) {
      continue;
    }
    const set = [...ancestorSet(ancestor.txid, ancestors)].map((txid) => ancestors.get(txid) as MempoolAncestor);
    const vsize = set.reduce((sum, each) => sum + each.vsize, 0);
    const fee = set.reduce((sum, each) => sum + feeOf(each), 0);
    if (fee >= feeRate * vsize) {
      set.forEach((each) => minedAlone.add(each.txid));
    }
  }
  const unpaid = all.filter((ancestor) => !minedAlone.has(ancestor.txid));
  const vsize = unpaid.reduce((sum, ancestor) => sum + ancestor.vsize, 0);
  const paid = unpaid.reduce((sum, ancestor) => sum + feeOf(ancestor), 0);
  const fee = Math.max(0, Math.ceil(feeRate * vsize) - paid);
  return { fee, ancestorCount: all.length, ancestorVsize: fee > 0 ? vsize : 0 };
}
