import { AccountView, HistoryDirection, HistoryView, UtxoView, compareHistory, compareUtxos } from '../account-view';
import { parseRawTransaction } from '../raw-transaction';
import type { AddressRow, HistoryRow, TipRow, UtxoRow } from './chain.store';

/** The index may lag its node by this many blocks and the answer still counts as complete (as `/health` of the sync). */
export const MAX_INDEX_LAG_BLOCKS = 2;

/** The tip row of the sync service must be at most this old; older means the sync service or Electrum is down. */
export const MAX_TIP_AGE_MS = 60_000;

/** The account view of the database, with the sync state of the data. */
export type ChainAccountView = Omit<AccountView, 'addresses'> & {
  /** See {@link SyncState}. */
  syncedAt: string | null;
  /** See {@link SyncState}. */
  complete: boolean;
  addresses: (AccountView['addresses'][number] & { syncing: boolean })[];
};

function confirmations(tipHeight: number, height: number | null): number {
  return height === null ? 0 : Math.max(0, tipHeight - height + 1);
}

/** Sum of the outputs of a stored transaction (without witness). */
function outputTotal(rawHex: string): number {
  return parseRawTransaction(Buffer.from(rawHex, 'hex'), Number.MAX_SAFE_INTEGER).outputs.reduce(
    (sum, output) => sum + Number(output.value),
    0,
  );
}

/**
 * The direction of one transaction for the wallet, from what its addresses together received and sent in it: nothing
 * sent is `incoming`; every input from the wallet and every output to it (sent = received + fee) is `self`, a transfer
 * between own addresses; anything else is `outgoing`. `account` and the receipt of a transaction share it, both for
 * the addresses of one wallet (the passkey wallet or one imported seed).
 */
export function historyDirection(tx: {
  received: number;
  sent: number;
  fee: number | null;
  rawHex: string;
}): HistoryDirection {
  const self =
    tx.sent > 0 && tx.fee !== null && tx.received === outputTotal(tx.rawHex) && tx.sent === tx.received + tx.fee;
  return tx.sent === 0 ? 'incoming' : self ? 'self' : 'outgoing';
}

function historyEntries(rows: readonly HistoryRow[], tipHeight: number): HistoryView[] {
  const byTxid = new Map<string, HistoryRow & { received: number; sent: number }>();
  for (const row of rows) {
    const entry = byTxid.get(row.txid);
    if (entry) {
      entry.received += row.received;
      entry.sent += row.sent;
    } else {
      byTxid.set(row.txid, { ...row });
    }
  }
  return [...byTxid.values()].map((tx) => {
    const direction = historyDirection(tx);
    return {
      txid: tx.txid,
      confirmed: tx.blockHeight !== null,
      height: tx.blockHeight,
      time: tx.blockTime === null ? null : Math.floor(tx.blockTime.getTime() / 1000),
      confirmations: confirmations(tipHeight, tx.blockHeight),
      netAmount: tx.received - tx.sent,
      fee: tx.fee ?? 0,
      direction,
    };
  });
}

export type SyncState = {
  /** When the sync service last confirmed the chain tip, ISO, once every address is synced; null before. */
  syncedAt: string | null;
  /**
   * True when every address is synced, the sync service confirmed the tip within the last minute, and the index is no
   * more than 2 blocks behind its node.
   */
  complete: boolean;
};

/**
 * How far the rows of the sync service cover the addresses; `account` and `balance-history` answer it. The rule is
 * the one of sending (`prepare`): the sync service keeps a synced address current through its Electrum subscription
 * (an address without new payments is not read again at a new block), so an address counts as current while its
 * status is `synced` and the tip row is fresh; a stale tip row means the sync service or its index is down.
 */
export function syncState(
  tip: TipRow | undefined,
  addresses: readonly string[],
  rows: readonly AddressRow[],
  now: number,
): SyncState {
  const byAddress = new Map(rows.map((row) => [row.address, row]));
  // No address yet (a descriptor whose addresses the sync has not derived) is not synced either.
  const allSynced = addresses.length > 0 && addresses.every((address) => byAddress.get(address)?.status === 'synced');
  const fresh = tip !== undefined && now - tip.syncedAt.getTime() <= MAX_TIP_AGE_MS;
  const indexCurrent =
    tip !== undefined && tip.nodeHeight !== null && tip.nodeHeight - tip.height <= MAX_INDEX_LAG_BLOCKS;
  return {
    syncedAt: allSynced && tip !== undefined ? tip.syncedAt.toISOString() : null,
    complete: allSynced && fresh && indexCurrent,
  };
}

export type ChainAccountInput = {
  blockchain: string;
  /** The wallet's addresses, in the order of the answer. */
  addresses: readonly string[];
  tip: TipRow | undefined;
  rows: readonly AddressRow[];
  utxos: readonly UtxoRow[];
  history: readonly HistoryRow[];
  historyLimit: number;
  /** Unix milliseconds of the answer. */
  now: number;
};

/**
 * The account view of `POST account`, built from the rows of the sync service, in the shape the route answered from
 * Esplora, plus the sync state: `syncedAt`, `complete`, and `syncing` per address. An address without a row yet
 * counts as syncing with no balance.
 */
export function buildChainAccountView(input: ChainAccountInput): ChainAccountView {
  const { tip } = input;
  const tipHeight = tip?.height ?? 0;
  const rows = new Map(input.rows.map((row) => [row.address, row]));
  const addresses = input.addresses.map((address) => {
    const row = rows.get(address);
    const confirmed = row?.confirmedBalance ?? 0;
    const unconfirmed = row?.unconfirmedBalance ?? 0;
    const txCount = row?.txCount ?? 0;
    return {
      address,
      confirmed,
      unconfirmed,
      total: confirmed + unconfirmed,
      txCount,
      used: txCount > 0,
      syncing: row?.status !== 'synced',
    };
  });
  const confirmed = addresses.reduce((sum, entry) => sum + entry.confirmed, 0);
  const unconfirmed = addresses.reduce((sum, entry) => sum + entry.unconfirmed, 0);

  const utxos: UtxoView[] = input.utxos
    .map((utxo) => ({
      txid: utxo.txid,
      vout: utxo.vout,
      value: utxo.value,
      address: utxo.address,
      confirmed: utxo.blockHeight !== null,
      height: utxo.blockHeight,
      confirmations: confirmations(tipHeight, utxo.blockHeight),
    }))
    .sort(compareUtxos);

  const history = historyEntries(input.history, tipHeight).sort(compareHistory);

  const { syncedAt, complete } = syncState(tip, input.addresses, input.rows, input.now);

  return {
    blockchain: input.blockchain,
    tipHeight,
    balance: { confirmed, unconfirmed, total: confirmed + unconfirmed },
    addresses,
    utxos,
    history: history.slice(0, input.historyLimit),
    historyLimit: input.historyLimit,
    historyComplete: history.length <= input.historyLimit,
    syncedAt,
    complete,
  };
}
