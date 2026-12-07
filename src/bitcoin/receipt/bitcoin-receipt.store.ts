import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { readSnapshot } from '../../database/read-snapshot';
import type { PriceCurrency } from '../../prices/price-periods';
import { ReceiptPriceStore, StoredPrice } from '../../receipts/receipt-price.store';
import { REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS, REQUESTED_ADDRESSES_WINDOW_DAYS } from '../bitcoin-limits';
import { requestExpired } from '../chain/address-request';
import { notOwnedByOther } from '../chain/chain.store';

/** `btc_transaction`: the transaction as the sync service stored it. */
export type ReceiptTransactionRow = {
  rawHex: string;
  blockHeight: number | null;
  blockHash: string | null;
  blockTime: Date | null;
  fee: number | null;
  status: 'mempool' | 'confirmed' | 'dropped';
};

/** `btc_address_transaction`: what one address of the wallet received and sent in the transaction, in sats. */
export type ReceiptAddressRow = { address: string; received: number; sent: number };

export type ChainReceiptRows = {
  transaction: ReceiptTransactionRow;
  /** The wallet's addresses in the transaction, in address order; never empty. */
  addresses: ReceiptAddressRow[];
  /** The tip of the chain index, null while the sync service has stored none. */
  tipHeight: number | null;
  /**
   * Only when a valuation was asked for and the transaction is confirmed with a known block time: whether any price of
   * the currency is stored, and the price at the block time.
   */
  prices: { stored: boolean; price: StoredPrice | null } | null;
};

const nullableNumber = (value: unknown): number | null => (value === null ? null : Number(value));

/**
 * SQL: the watched address `w` (an alias of `btc_watched_address`, of blockchain `$1`) is an address of the wallet
 * account `$2`, as `account` and `balance-history` answer it without given addresses or for addresses the account
 * asked for: an address of one of the account's registered descriptors, or an address the account asked to watch
 * whose request has not expired (`$4` and `$5` are the windows of `requestExpired`) and that the sync service synced
 * after the account's first request of it. Either way not an address another account owns (`btc_address_owner`). An
 * address someone else asked for, or that only another account's descriptor derives, is not the account's.
 */
const accountAddress = (w: string) => `(${notOwnedByOther(w)} AND (
  EXISTS (SELECT 1 FROM "btc_wallet_descriptor" receipt_descriptor
          WHERE receipt_descriptor."id" = ${w}."descriptor_id" AND receipt_descriptor."wallet_account_id" = $2)
  OR EXISTS (SELECT 1 FROM "btc_address_request" receipt_request
             WHERE receipt_request."blockchain" = ${w}."blockchain" AND receipt_request."address" = ${w}."address"
               AND receipt_request."wallet_account_id" = $2
               AND COALESCE(${w}."synced_at" >= receipt_request."first_requested_at", false)
               AND NOT ${requestExpired('receipt_request', '$4', '$5')})))`;

/**
 * The reads of the receipt of one chain transaction, on one read-only snapshot of the database of wallet-api, so the
 * transaction, the wallet's part in it, the tip, and the prices are of one moment. Nothing else is reached.
 */
@Injectable()
export class BitcoinReceiptStore {
  constructor(@Inject(DataSource) private readonly dataSource: DataSource) {}

  /**
   * The rows of transaction `txid` for the wallet account, or null when it is no transaction of the account's
   * addresses (also when it is one of another account only): the caller cannot tell which. `currency` asks for the
   * stored price at the block time as well.
   */
  read(
    blockchain: string,
    walletAccountId: string,
    txid: string,
    currency: PriceCurrency | null,
  ): Promise<ChainReceiptRows | null> {
    return readSnapshot(this.dataSource, async (db) => {
      const addressRows: Record<string, unknown>[] = await db.query(
        `SELECT a."address", a."received", a."sent"
         FROM "btc_address_transaction" a
         JOIN "btc_watched_address" w ON w."blockchain" = a."blockchain" AND w."address" = a."address"
         WHERE a."blockchain" = $1 AND a."txid" = $3 AND ${accountAddress('w')}
         ORDER BY a."address"`,
        [blockchain, walletAccountId, txid, REQUESTED_ADDRESSES_WINDOW_DAYS, REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS],
      );
      if (addressRows.length === 0) {
        return null;
      }
      const [row] = await db.query(
        `SELECT "raw_hex", "block_height", "block_hash", "block_time", "fee", "status" FROM "btc_transaction"
         WHERE "blockchain" = $1 AND "txid" = $2`,
        [blockchain, txid],
      );
      if (!row) {
        return null;
      }
      const transaction: ReceiptTransactionRow = {
        rawHex: row.raw_hex,
        blockHeight: row.block_height,
        blockHash: row.block_hash,
        blockTime: row.block_time,
        fee: nullableNumber(row.fee),
        status: row.status,
      };
      const [tip] = await db.query(`SELECT "height" FROM "btc_chain_tip" WHERE "blockchain" = $1`, [blockchain]);
      // Prices only for a valuation: asked for, and a confirmed transaction with a known block time.
      const time = transaction.blockHeight !== null ? transaction.blockTime : null;
      let prices: ChainReceiptRows['prices'] = null;
      if (currency && time) {
        const store = new ReceiptPriceStore(db);
        const stored = await store.hasPrices(currency);
        prices = { stored, price: stored ? await store.priceAt(currency, time) : null };
      }
      return {
        transaction,
        addresses: addressRows.map((address) => ({
          address: address.address as string,
          received: Number(address.received),
          sent: Number(address.sent),
        })),
        tipHeight: tip ? (tip.height as number) : null,
        prices,
      };
    });
  }
}
