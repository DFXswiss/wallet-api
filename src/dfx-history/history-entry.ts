/**
 * One entry of the merged history (README.md, "DFX history"): a business transaction, never a raw transfer. The sync
 * service computes the entries (src/sync/dfx/history-matcher.ts) and stores them in `wallet_history_entry`; the routes
 * answer them as stored. Amounts are positive decimal strings; `direction` says whether the wallet (with the user's
 * DFX account) gains (`in`) or gives (`out`). Asset ids are `<network id>:<symbol>` (for example `Bitcoin:BTC`), fiat
 * currencies their ISO code. `payout` is a bank payout from the fiat balance of the linked DFX account (README.md,
 * "Fiat balances"); `deposit`, `buy`, and `sell` are also the kinds of the other movements of that balance.
 */
export const HISTORY_KINDS = [
  'buy',
  'sell',
  'swap',
  'deposit',
  'send',
  'receive',
  'self',
  'referral',
  'payout',
] as const;
export type HistoryKind = (typeof HISTORY_KINDS)[number];

export const HISTORY_STATES = ['pending', 'processing', 'completed', 'failed', 'returned', 'unassigned'] as const;
export type HistoryState = (typeof HISTORY_STATES)[number];

export type Direction = 'in' | 'out';

/**
 * `estimated`: only on what the customer receives from a swap the wallet paid while DFX names no amount for it yet
 * (README.md "Swap"): the amount DFX estimated for the order. Absent on every other leg.
 */
export type AssetLeg = { assetId: string; amount: string; direction: Direction; estimated?: true };
/**
 * `estimated`: only on the proceeds of a sale the wallet paid that DFX has not processed yet (README.md "Sales"): the
 * amount DFX quoted, not the final one. Absent on every other leg.
 */
export type FiatLeg = { currency: string; amount: string; direction: Direction; estimated?: true };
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

/**
 * One movement of a fiat balance of the linked DFX account (`fiat_balance_movement`): its DFX id and type, the
 * currency, the amount it moved as a positive decimal string with two places, `in` when it adds to the available
 * balance (a deposit, sale proceeds, a released reservation, a returned payout) and `out` when it takes from it (a
 * reservation, a settled buy, a sent payout), and its time.
 */
export type HistoryFiatMovement = {
  id: string;
  type: string;
  currency: string;
  amount: string;
  direction: Direction;
  time: string;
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
  /**
   * The movements of the fiat balance an entry is made of (an entry of the fiat balance) or that belong to it (a DFX
   * business transaction that moved the balance), oldest first. Absent on every other entry.
   */
  fiatMovements?: HistoryFiatMovement[];
  /**
   * The payout account of a sale the wallet paid (README.md "Sales"), masked to its country code and last four
   * characters (`CH…2957`), or null when the wallet did not name it. Absent on every other entry.
   */
  payoutAccount?: string | null;
  /**
   * The payment of the Spark wallet an entry is (an entry with the id `s-…`), or the one of a swap through DFX that was
   * paid from or into the Spark wallet (README.md "Swap"; the payment that paid it, else the one that came in): its id in `GET /v1/wallet/spark/payments`,
   * `lightning` (a BOLT11 invoice) or `spark` (a transfer between Spark wallets), and what it names: the invoice, the
   * Spark address a send went to, the description of the invoice; null where it names none. Absent on every other
   * entry.
   */
  spark?: HistorySparkPayment;
};

export type HistorySparkPayment = {
  paymentId: string;
  method: 'lightning' | 'spark';
  invoice: string | null;
  address: string | null;
  description: string | null;
};

export type HistoryEntryDetail = HistoryEntry & HistoryDetail;
