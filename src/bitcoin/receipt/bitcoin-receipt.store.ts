import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { readSnapshot } from '../../database/read-snapshot';
import type { PriceCurrency } from '../../prices/price-periods';
import { ReceiptPriceStore, StoredPrice } from '../../receipts/receipt-price.store';
import { REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS, REQUESTED_ADDRESSES_WINDOW_DAYS } from '../bitcoin-limits';
import { requestExpired } from '../chain/address-request';
import { MULTISIG_DESCRIPTOR_PREFIX, notOwnedByOther } from '../chain/chain.store';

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
   * Only when a valuation was asked for and the transaction is confirmed with a known block time: whether a price
   * series of the currency is stored (stored current prices alone do not count), and the price at the block time.
   */
  prices: { stored: boolean; price: StoredPrice | null } | null;
};

const nullableNumber = (value: unknown): number | null => (value === null ? null : Number(value));

/**
 * SQL: the watched address `w` (an alias of `btc_watched_address`, of blockchain `$1`) is an address of one wallet of
 * the wallet account `$2`: of the passkey wallet while `$6` is null, else of the imported seed or the wallet of
 * `account_wallet` `$6` (README, "Imported seeds" and "Wallets"; coins of different wallets are never answered
 * together, as in `account` and `balance-history`). An address of that wallet is one of its registered descriptors
 * (the descriptors of the account whose `encrypted_secret_id` is `$6`); for a wallet of `account_wallet`, one of its
 * fixed addresses (`account_wallet_address`; of a private-key wallet only while no own descriptor of the account
 * derives it, as `ChainStore.fixedAddresses` reads them), synced after the account's first request of it (the request
 * of a fixed address never expires) or derived by an own descriptor of the account; for the passkey wallet only
 * (`account` takes given addresses only for it), an address the account asked to watch that no private-key wallet of
 * the account holds (that one spends for the private-key wallet, `spendWallet`; an address of a watch-only wallet
 * spends for the passkey wallet and is answered as in `account`), whose request has not expired (`$4` and `$5` are the
 * windows of
 * `requestExpired`) and that the sync service synced after the account's first request of it. Either way not an
 * address another account owns (`btc_address_owner`). An address someone else asked for, or that only another wallet's
 * descriptor derives, is not the wallet's. A DFX Ultra descriptor (`wsh(`) is no descriptor of these wallets: its
 * addresses belong to the Ultra account (docs/ultra-multisig.md).
 */
const syncedSinceRequest = (w: string, condition = '') => `EXISTS (SELECT 1 FROM "btc_address_request" receipt_request
  WHERE receipt_request."blockchain" = ${w}."blockchain" AND receipt_request."address" = ${w}."address"
    AND receipt_request."wallet_account_id" = $2
    AND COALESCE(${w}."synced_at" >= receipt_request."first_requested_at", false) ${condition})`;
/**
 * SQL: the watched address `w` is a fixed address of the wallet `walletId` (an SQL expression of a uuid) of
 * `account_wallet` of the wallet account `$2`; of a private-key wallet only while no own descriptor of the account
 * derives it. The chain receipt asks it for its wallet `$6`; the business receipts use it to find that wallet of a chain
 * transaction (`BusinessReceiptStore.read`), so both choose a wallet by one rule.
 */
export const fixedOfWallet = (w: string, walletId = '$6::uuid') => `EXISTS (
  SELECT 1 FROM "account_wallet_address" receipt_fixed
  JOIN "account_wallet" receipt_wallet ON receipt_wallet."id" = receipt_fixed."wallet_id"
  WHERE receipt_fixed."wallet_id" = ${walletId} AND receipt_fixed."wallet_account_id" = $2
    AND receipt_fixed."blockchain" = ${w}."blockchain" AND receipt_fixed."address" = ${w}."address"
    AND NOT (receipt_wallet."kind" = 'private-key' AND EXISTS (
      SELECT 1 FROM "btc_wallet_descriptor" receipt_own
      WHERE receipt_own."id" = ${w}."descriptor_id" AND receipt_own."wallet_account_id" = $2)))`;
// An address an own descriptor of the account derives has no request row (`requestWatchedAddresses` writes none) and
// is visible at once, as in `account`.
const derivedByOwnDescriptor = (w: string) => `EXISTS (SELECT 1 FROM "btc_wallet_descriptor" receipt_derived
  WHERE receipt_derived."id" = ${w}."descriptor_id" AND receipt_derived."wallet_account_id" = $2)`;
const heldByPrivateKeyWallet = (w: string) => `EXISTS (SELECT 1 FROM "account_wallet_address" receipt_held
  JOIN "account_wallet" receipt_held_wallet ON receipt_held_wallet."id" = receipt_held."wallet_id"
  WHERE receipt_held."wallet_account_id" = $2 AND receipt_held."blockchain" = ${w}."blockchain"
    AND receipt_held."address" = ${w}."address" AND receipt_held_wallet."kind" = 'private-key')`;
const walletAddress = (w: string) => `(${notOwnedByOther(w)} AND (
  EXISTS (SELECT 1 FROM "btc_wallet_descriptor" receipt_descriptor
          WHERE receipt_descriptor."id" = ${w}."descriptor_id" AND receipt_descriptor."wallet_account_id" = $2
            AND receipt_descriptor."encrypted_secret_id" IS NOT DISTINCT FROM $6::uuid
            AND receipt_descriptor."descriptor" NOT LIKE '${MULTISIG_DESCRIPTOR_PREFIX}')
  OR ($6::uuid IS NOT NULL AND ${fixedOfWallet(w)} AND (${syncedSinceRequest(w)} OR ${derivedByOwnDescriptor(w)}))
  OR ($6::uuid IS NULL AND NOT ${heldByPrivateKeyWallet(w)}
      AND ${syncedSinceRequest(w, `AND NOT ${requestExpired('receipt_request', '$4', '$5')}`)})))`;

/**
 * The reads of the receipt of one chain transaction, on one read-only snapshot of the database of wallet-api, so the
 * transaction, the wallet's part in it, the tip, and the prices are of one moment. Nothing else is reached.
 */
@Injectable()
export class BitcoinReceiptStore {
  constructor(@Inject(DataSource) private readonly dataSource: DataSource) {}

  /**
   * The rows of transaction `txid` for one wallet of the wallet account (`importId` null: the passkey wallet, else
   * that imported seed or wallet of `account_wallet`), or null when it is no transaction of that wallet's addresses
   * (also when it is one of another wallet or account only): the caller cannot tell which. `currency` asks for the
   * stored price at the block time as well.
   */
  read(
    blockchain: string,
    walletAccountId: string,
    txid: string,
    currency: PriceCurrency | null,
    importId: string | null,
  ): Promise<ChainReceiptRows | null> {
    return readSnapshot(this.dataSource, async (db) => {
      const addressRows: Record<string, unknown>[] = await db.query(
        `SELECT a."address", a."received", a."sent"
         FROM "btc_address_transaction" a
         JOIN "btc_watched_address" w ON w."blockchain" = a."blockchain" AND w."address" = a."address"
         WHERE a."blockchain" = $1 AND a."txid" = $3 AND ${walletAddress('w')}
         ORDER BY a."address"`,
        [
          blockchain,
          walletAccountId,
          txid,
          REQUESTED_ADDRESSES_WINDOW_DAYS,
          REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
          importId,
        ],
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
