/** History entries an account view answers by default, and at most. */
export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 100;

/** Unspent outputs one answer of `POST account` names by default, and at most; the others come in further pages. */
export const MAX_UTXO_LIMIT = 1_000;

export type AddressView = {
  address: string;
  confirmed: number;
  unconfirmed: number;
  total: number;
  txCount: number;
  /** True when the address has any confirmed or unconfirmed transaction; drives gap-limit discovery on the device. */
  used: boolean;
};

export type UtxoView = {
  txid: string;
  vout: number;
  value: number;
  address: string;
  confirmed: boolean;
  height: number | null;
  confirmations: number;
};

/** An unspent output as the history looks at it: whether a transaction still has one of the wallet. */
export type HistoryCoin = Pick<UtxoView, 'txid' | 'vout' | 'confirmed'>;

export type HistoryDirection = 'incoming' | 'outgoing' | 'self';

export type HistoryView = {
  txid: string;
  confirmed: boolean;
  height: number | null;
  time: number | null;
  confirmations: number;
  /** Sats received by the wallet's addresses minus sats spent from them; includes the fee when the wallet paid it. */
  netAmount: number;
  /** The transaction's whole fee in sats. */
  fee: number;
  direction: HistoryDirection;
};

export type AccountView = {
  blockchain: string;
  tipHeight: number;
  balance: { confirmed: number; unconfirmed: number; total: number };
  addresses: AddressView[];
  utxos: UtxoView[];
  history: HistoryView[];
  historyLimit: number;
  /** False when older transactions exist than the ones in `history`. */
  historyComplete: boolean;
};

/** Unconfirmed first, then newest first, then by txid. */
export function compareHistory(a: HistoryView, b: HistoryView): number {
  if (a.confirmed !== b.confirmed) {
    return a.confirmed ? 1 : -1;
  }
  if (a.height !== b.height) {
    return (b.height ?? 0) - (a.height ?? 0);
  }
  return a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : 0;
}

/** Unconfirmed first, then newest first, then by txid and output. */
export function compareUtxos(a: UtxoView, b: UtxoView): number {
  if (a.confirmed !== b.confirmed) {
    return a.confirmed ? 1 : -1;
  }
  if (a.height !== b.height) {
    return (b.height ?? 0) - (a.height ?? 0);
  }
  if (a.txid !== b.txid) {
    return a.txid < b.txid ? -1 : 1;
  }
  return a.vout - b.vout;
}
