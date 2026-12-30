import type { WalletNetworks } from '../config/wallet-networks';
import type { HistoryDetail, HistoryEntry } from './history-entry';

/** An entry with the parts of its detail that name assets or a network, as the list or the detail reads them. */
type NetworkEntry = HistoryEntry &
  Partial<Pick<HistoryDetail, 'fees' | 'rates' | 'chainTransactions'>> & { spark?: { method?: unknown } | null };

/**
 * The entry as the network policy answers it (README.md, "Wallet networks"), or undefined for one it withholds
 * (`WalletNetworks.answersEntry`: an entry that names a network that is not effective).
 *
 * While the feature `dfxSwap` is on (`swaps`), a swap that moved coins of the wallet on an effective network is never
 * withheld for what it was swapped into or from: it is answered without the parts that name the other network (its legs,
 * fees, rates and transactions), so the debit stays in the history and nothing reveals the network that is off.
 */
export function answeredEntry<E extends NetworkEntry>(
  networks: WalletNetworks,
  entry: E,
  swaps: boolean,
): E | undefined {
  if (networks.answersEntry(entry)) {
    return entry;
  }
  if (!swaps || entry.kind !== 'swap') {
    return undefined;
  }
  // A payment of the Spark wallet is judged by its rail: without it, nothing of the wallet's Spark coins is named.
  const sparkOff = !networks.answersEntry({ chainTxIds: [], spark: entry.spark });
  // Each part by the policy of the whole entry, so a part is left out exactly when it alone would withhold the entry.
  const answers = (assetId: string | undefined) =>
    assetId === undefined ||
    (networks.answersEntry({ chainTxIds: [], legs: [{ assetId }] }) && !(sparkOff && assetId.startsWith('Spark:')));
  const answersTx = (tx: { networkId: string }) => networks.answersChainTxs([tx]);
  const { spark, ...rest } = entry;
  const kept = {
    ...rest,
    ...(sparkOff || spark === undefined ? {} : { spark }),
    legs: entry.legs.filter((leg) => answers(leg.assetId)),
    chainTxIds: entry.chainTxIds.filter(answersTx),
    ...(entry.fees ? { fees: entry.fees.filter((fee) => answers(fee.assetId)) } : {}),
    ...(entry.rates ? { rates: entry.rates.filter((rate) => answers(rate.from) && answers(rate.to)) } : {}),
    ...(entry.chainTransactions ? { chainTransactions: entry.chainTransactions.filter(answersTx) } : {}),
  } as E;
  const moved =
    kept.legs.some((leg) => !leg.estimated) &&
    (Boolean(kept.spark) || (kept.chainTransactions ?? []).some((tx) => tx.synced));
  return moved && networks.answersEntry(kept) ? kept : undefined;
}
