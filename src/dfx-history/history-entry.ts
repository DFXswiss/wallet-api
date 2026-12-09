/**
 * One entry of the merged history (README.md, "DFX history"): a business transaction, never a raw transfer. The sync
 * service computes the entries (src/sync/dfx/history-matcher.ts) and stores them in `wallet_history_entry`; the routes
 * answer them as stored. Amounts are positive decimal strings; `direction` says whether the wallet (with the user's
 * DFX account) gains (`in`) or gives (`out`). Asset ids are `<network id>:<symbol>` (for example `Bitcoin:BTC`), fiat
 * currencies their ISO code.
 */
export const HISTORY_KINDS = ['buy', 'sell', 'swap', 'deposit', 'send', 'receive', 'self', 'referral'] as const;
export type HistoryKind = (typeof HISTORY_KINDS)[number];

export const HISTORY_STATES = ['pending', 'processing', 'completed', 'failed', 'returned', 'unassigned'] as const;
export type HistoryState = (typeof HISTORY_STATES)[number];

export type Direction = 'in' | 'out';

export type AssetLeg = { assetId: string; amount: string; direction: Direction };
export type FiatLeg = { currency: string; amount: string; direction: Direction };
export type ChainTxRef = { networkId: string; txId: string };

/** The list view of an entry. */
export type HistoryEntry = {
  id: string;
  kind: HistoryKind;
  state: HistoryState;
  time: string;
  legs: AssetLeg[];
  fiatLegs: FiatLeg[];
  chainTxIds: ChainTxRef[];
  dfxReference: string | null;
};

/**
 * `network`: the fee the wallet paid on its own chain transaction; `dfx`, `payoutNetwork` (the network fee of the DFX
 * payout), `bank`, `platform`: the fees DFX charged, in the unit of the business transaction's input.
 */
export type HistoryFee = {
  kind: 'network' | 'dfx' | 'payoutNetwork' | 'bank' | 'platform';
  amount: string;
  assetId?: string;
  currency?: string;
};

export type HistoryRate = { from: string; to: string; rate: string; kind: 'exchange' | 'final' };

export type HistoryChainTransaction = ChainTxRef & {
  direction: Direction | 'self';
  assetId: string;
  /** The wallet's amount in this transaction, when the wallet's own chain data holds it. */
  amount: string | null;
  /** True when the wallet's own chain data holds the transaction (it is synced); false when only DFX reported it. */
  synced: boolean;
  confirmed: boolean;
  blockTime: string | null;
};

/** What the detail view adds to the list view. */
export type HistoryDetail = {
  fees: HistoryFee[];
  rates: HistoryRate[];
  paymentMethod: 'bank' | 'instant' | 'card' | 'crypto' | null;
  times: { created: string; updated: string; completed: string | null };
  chainTransactions: HistoryChainTransaction[];
  /** The DFX status as the DFX API reports it, for a business transaction of DFX; null otherwise. */
  dfx: { uid: string; state: string; reason: string | null } | null;
};

export type HistoryEntryDetail = HistoryEntry & HistoryDetail;
