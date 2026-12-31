import { REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS, REQUESTED_ADDRESSES_WINDOW_DAYS } from '../../bitcoin/bitcoin-limits';
import { accountAddressesSql } from '../../bitcoin/chain/account-addresses';
import { storedSale } from '../../bitcoin/bitcoin-sale';
import { requestLapsed } from '../../bitcoin/chain/address-request';
import type { StoredFiatMovement } from '../../fiat/fiat-history';
import { FiatCurrency, FiatMovementType, toCents } from '../../fiat/fiat-model';
import { storedSwap } from '../../swap/payment-swap';
import type { Queryable } from '../database';
import type { TransactionalDb } from '../prices/price-writer';
import type { DfxRow } from './dfx-parser';
import type { ChainTx, MatchedHistories, StoredSparkPayment, SwapMatch } from './history-matcher';

/** An account is matched again at least this often, also without a change the due query sees (a reorg, for one). */
export const REMATCH_AFTER_MINUTES = 10;

/**
 * A write of another job takes its time stamp (`now()`) when its database transaction starts, and a match does not see
 * it while that transaction has not committed. A chain transaction or link written up to this long before the start of
 * a match therefore makes the account due once more when this margin has passed; the writes it covers (an address sync,
 * a link or unlink) write the database only and commit within it.
 */
export const COMMIT_MARGIN_SECONDS = 60;

/** The SQLSTATE of a serialization failure: the link changed after the snapshot of a match was taken. */
export const SERIALIZATION_FAILURE = '40001';

type ChainRow = {
  blockchain: string;
  txid: string;
  received: string;
  sent: string;
  fee: string | null;
  status: ChainTx['status'];
  block_time: Date | null;
  synced_at: Date;
  sale: unknown;
  swap?: unknown;
  versions?: string[] | null;
};

type DfxTransactionRow = {
  uid: string;
  kind: DfxRow['kind'];
  state: string;
  reason: string | null;
  input_amount: string | null;
  input_asset: string | null;
  input_network: string | null;
  input_payment_method: string | null;
  input_tx_id: string | null;
  output_amount: string | null;
  output_asset: string | null;
  output_network: string | null;
  output_payment_method: string | null;
  output_tx_id: string | null;
  output_date: Date | null;
  exchange_rate: string | null;
  rate: string | null;
  fees: DfxRow['fees'];
  chargeback_amount: string | null;
  chargeback_asset: string | null;
  chargeback_tx_id: string | null;
  chargeback_date: Date | null;
  created_at: Date;
  input_address: string | null;
  output_address: string | null;
  order_uid?: string | null;
};

/** What a match stored and took: `marks` and `more` are the writes of a swap it took (`replace` of the store). */
type Taken = { changed: boolean; marks: string[]; more: number };

type FiatMovementRow = {
  id: string;
  type: FiatMovementType;
  currency: FiatCurrency;
  amount: string;
  order_id: string | null;
  transaction_uid: string | null;
  created: Date;
};

/** A numeric of Postgres as a plain decimal string (Postgres may answer trailing zeros: `0.10000000`). */
export function plainDecimal(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
}

/** The two windows of a request, the parameters after the ones of a query: `REQUESTED_*_WINDOW_DAYS`. */
const REQUEST_WINDOWS = [REQUESTED_ADDRESSES_WINDOW_DAYS, REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS];

/**
 * The accounts with a history: a registered descriptor, a current request of an address (a wallet without a descriptor,
 * the lapse rule of `currentRequestedAddressesSql`), or a DFX link; `$4` and `$5` are the windows of a request. An
 * account with stored entries stays one until a match leaves it without entries, so the entries of an account that lost
 * every source (its last request expired, without a descriptor or a link) are rebuilt as well and do not stay.
 */
const ACCOUNTS = `SELECT DISTINCT "wallet_account_id" AS "id" FROM "btc_wallet_descriptor" WHERE "wallet_account_id" IS NOT NULL
  UNION SELECT r."wallet_account_id" FROM "btc_address_request" r WHERE NOT ${requestLapsed('r', '$4', '$5')}
  UNION SELECT "wallet_account_id" FROM "dfx_link"
  UNION SELECT "wallet_account_id" FROM "wallet_history_entry"`;

/** The accounts with stored entries of the history with the swaps, where that table exists (`hasSwapEntries`). */
const SWAP_ACCOUNTS = `UNION SELECT "wallet_account_id" FROM "wallet_history_swap_entry"`;

/**
 * SQL: the state row holds marks of writes of a swap no match has taken: it is due with such a write after its last
 * match (the triggers of the migration `1799512000000-DfxSwap` set them and judge a row the same way).
 */
const SWAP_MARKED = `"due" AND "swap_written_xids" IS NOT NULL
  AND ("matched_at" IS NULL OR "swap_written_at" > "matched_at")`;

/** With the Spark payments in the history: an account with a payment of its Spark wallet has a history as well. */
const SPARK_ACCOUNTS = `UNION SELECT "wallet_account_id" FROM "spark_payment"`;

/** The payment methods of the Spark wallet the history lists, as `GET /v1/wallet/spark/payments` does. */
const SPARK_METHODS = ['lightning', 'spark'];

type SparkPaymentRow = {
  id: string;
  direction: StoredSparkPayment['direction'];
  method: StoredSparkPayment['method'];
  status: StoredSparkPayment['status'];
  amount_sats: string;
  fee_sats: string;
  paid_at: Date;
  updated_at: Date;
  invoice: string | null;
  description: string | null;
  send_destination: string | null;
  payment_hash?: string | null;
  swap?: unknown;
};

/**
 * The sync service's side of the merged history: what the matching job reads (the account's chain transactions and its
 * DFX rows) and writes (`wallet_history_entry`, `wallet_history_state`). The chain transactions of an account are those
 * of its addresses ({@link accountAddressesSql}, the address set the portfolio values): the addresses of its registered
 * descriptors that no other account owns (`btc_address_owner`, the rule of the Bitcoin routes) and the addresses it
 * asked for whose request has not lapsed (`requestLapsed`: the fixed address a wallet of the account holds never lapses),
 * once the sync service synced them after its first request (the rule of `account`),
 * so a wallet without a descriptor has a history as well. They are summed per
 * transaction, so a transfer between two of its addresses is one transaction.
 */
export class HistoryStore {
  /**
   * `fiatBalances`: the features `fiatBalances` and `dfxHistory` are on (src/sync/dfx/dfx-fiat-config.ts), so a match
   * takes the movements of the fiat balances in; while it is false the history is made of chain transactions and DFX
   * rows only, and `fiat_balance_movement` is not read.
   */
  constructor(
    private readonly db: TransactionalDb,
    private readonly options: {
      fiatBalances: boolean;
      spark?: boolean;
      swap?: boolean;
      /**
       * Told the writes of a swap a match has taken (`swapSafetyNet` of dfx-module.ts): the marks the state row kept,
       * and the number of writes beyond them (`more`). Only called while `swap` is on.
       */
      swapMarksTaken?: (marks: string[], more: number) => void;
    } = { fiatBalances: false },
  ) {}

  /**
   * `swap`: the feature `dfxSwap` is on, so a match reads the swaps the account's payments named (README.md "Swap") and
   * the identity of its Spark wallet, stores the history with the swaps next to the plain one, and takes the marks of
   * the writes of a swap ({@link replace}). While it is false none of it is read and only the history without the
   * feature is stored.
   *
   * While it is false, no statement of this store names a column of the migration `1799512000000-DfxSwap`, and its
   * table `wallet_history_swap_entry` only where it exists ({@link hasSwapEntries}): the sync service runs no
   * migrations, so a new one can start before wallet-api has run this one, and then it works as the one before it.
   */
  private get swap(): boolean {
    return this.options.swap === true;
  }

  /**
   * Whether `wallet_history_swap_entry` can be named. While `dfxSwap` is on it can, without a look: the feature needs
   * its migration. While it is off the catalog says so (one read of it, no table is touched): with the table, the
   * entries a match with the feature left are still listed and removed ({@link replace}); without it, before the
   * migration has run, the statements are those of the sync service before the feature.
   */
  private async hasSwapEntries(tx: Queryable): Promise<boolean> {
    if (this.swap) {
      return true;
    }
    const rows = await tx.query(`SELECT 1 WHERE to_regclass('wallet_history_swap_entry') IS NOT NULL`);
    return rows.length > 0;
  }

  /**
   * `spark`: the spark family is on (`walletFamilies.spark`), so a match takes the payments of the account's Spark
   * wallet in (`spark_payment`), an account with such a payment has a history, and a payment stored or changed after
   * the last match makes the account due. While it is false `spark_payment` is not read and nothing changes.
   */
  private get spark(): boolean {
    return this.options.spark === true;
  }

  /**
   * Accounts with a history ({@link ACCOUNTS}) whose history is due: never matched, its DFX rows or the movements of
   * its fiat balances changed (the DFX store and the fiat balance store mark the state `due`), the last match older
   * than {@link REMATCH_AFTER_MINUTES}, or a chain transaction of its addresses or its link (a link or unlink of
   * wallet-api, an end by the link job) written after the last match. The sync of an address writes its chain
   * transactions again, so an address that becomes visible to the account
   * ({@link accountAddressesSql}) with its first sync after the request makes the account due as well. A write that started shortly before the last match and committed after its snapshot
   * has an older time stamp: it makes the account due once more after {@link COMMIT_MARGIN_SECONDS}. Accounts due for a
   * change (never matched, `due`, a written chain transaction or link) come before the periodic rematches, so a backlog
   * of those never delays a change; within each group the longest unmatched first.
   */
  async dueAccounts(limit: number): Promise<string[]> {
    const margin = 'make_interval(secs => $3::int)';
    const written = (column: string) =>
      `(${column} > s."matched_at"
        OR (${column} > s."matched_at" - ${margin} AND ${column} <= now() - ${margin}))`;
    const addresses = accountAddressesSql({ account: 'a."id"', windowDays: '$4', activeWindowDays: '$5' });
    const sparkWritten = this.spark
      ? `OR EXISTS (
              SELECT 1 FROM "spark_payment" p WHERE p."wallet_account_id" = a."id" AND ${written('p."updated_at"')})`
      : '';
    // The send of a swap names its payment only when it is published, which can be after the payment was stored.
    const swapWritten =
      this.spark && this.swap
        ? `OR EXISTS (
              SELECT 1 FROM "spark_send_request" q WHERE q."wallet_account_id" = a."id" AND q."swap" IS NOT NULL
                AND q."payment_id" IS NOT NULL AND ${written('q."updated_at"')})`
        : '';
    const swapAccounts = (await this.hasSwapEntries(this.db)) ? SWAP_ACCOUNTS : '';
    const rows = await this.db.query<{ id: string }>(
      `WITH "accounts" AS (${ACCOUNTS} ${swapAccounts} ${this.spark ? SPARK_ACCOUNTS : ''}),
       "candidates" AS (
         SELECT a."id", s."matched_at",
           (s."wallet_account_id" IS NULL
            OR s."due"
            OR s."matched_at" IS NULL
            OR EXISTS (
              SELECT 1 FROM (${addresses}) w
              JOIN "btc_address_transaction" x ON x."blockchain" = w."blockchain" AND x."address" = w."address"
              JOIN "btc_transaction" t ON t."blockchain" = x."blockchain" AND t."txid" = x."txid"
              WHERE ${written('t."synced_at"')})
            OR EXISTS (
              SELECT 1 FROM "dfx_link" l WHERE l."wallet_account_id" = a."id" AND ${written('l."updated_at"')})
            ${sparkWritten}
            ${swapWritten}
           ) AS "changed"
         FROM "accounts" a
         LEFT JOIN "wallet_history_state" s ON s."wallet_account_id" = a."id"
       )
       SELECT c."id" FROM "candidates" c
       WHERE c."changed" OR c."matched_at" < now() - make_interval(mins => $2::int)
       ORDER BY c."changed" DESC, c."matched_at" NULLS FIRST, c."id"
       LIMIT $1`,
      [limit, REMATCH_AFTER_MINUTES, COMMIT_MARGIN_SECONDS, ...REQUEST_WINDOWS],
    );
    return rows.map((row) => row.id);
  }

  /**
   * Matches one account on one snapshot of the database and stores the result (see {@link replace}); `match` computes
   * the entries from what was read: the chain transactions, the DFX rows, and, while the fiat balances are on
   * (`fiatBalances`), the movements of the fiat balances of the active link, all in that one snapshot.
   *
   * The account's link row is locked `FOR SHARE` first: every change of its DFX rows (a sync, an unlink, a refusal),
   * every store of its fiat balances (`dfx.fiat-balances`, src/sync/dfx/dfx-fiat-store.ts), and every unlink or relink
   * of wallet-api locks that row as well (`FOR UPDATE`, always before the state row, so the two never wait for each
   * other in the opposite order). A change that comes during the match waits for it and then makes the account due
   * again; one that committed after the match's snapshot was taken fails the lock with a serialization failure
   * ({@link SERIALIZATION_FAILURE}) when it wrote the link row, else the match's own write of the state row, which
   * every such change marks `due` (creating the row for an account never matched), fails the same way: nothing is
   * written, and the account stays due. An account without a link row at the snapshot has nothing to lock: a first
   * link and its first sync that commit during the match mark the state row `due` in the same way. So stored entries
   * never stay built from DFX rows or fiat movements that were replaced or deleted.
   *
   * `addresses` are the account's addresses ({@link accountAddressesSql}, the same set as its chain transactions): the
   * matching keeps only the DFX rows of these addresses (`ownDfxRows` of history-matcher.ts), so a DFX business
   * transaction of another wallet of the same DFX account never enters this account's history.
   *
   * The writes of a swap the match takes ({@link replace}) are handed to `swapMarksTaken` once the match has committed,
   * each as the notification of that write names it, `'<account id>:<transaction id>'`, with the number of writes
   * whose mark the row no longer kept.
   */
  async rematch(
    walletAccountId: string,
    match: (
      chain: ChainTx[],
      dfx: DfxRow[],
      fiat: StoredFiatMovement[],
      addresses: string[],
      spark: StoredSparkPayment[],
      swap?: SwapMatch,
    ) => MatchedHistories,
  ): Promise<boolean> {
    const { changed, marks, more } = await this.rematchOnSnapshot(walletAccountId, match);
    // After the commit: the marks of a match that failed were not taken.
    if (marks.length > 0 || more > 0) {
      this.options.swapMarksTaken?.(
        marks.map((mark) => `${walletAccountId}:${mark}`),
        more,
      );
    }
    return changed;
  }

  private rematchOnSnapshot(walletAccountId: string, match: Parameters<HistoryStore['rematch']>[1]): Promise<Taken> {
    return this.db.transaction(async (tx) => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await tx.query(`SELECT 1 FROM "dfx_link" WHERE "wallet_account_id" = $1 FOR SHARE`, [walletAccountId]);
      const chain = await this.chainTransactions(tx, walletAccountId);
      const dfx = await this.dfxRows(tx, walletAccountId);
      const fiat = this.options.fiatBalances ? await this.fiatMovements(tx, walletAccountId) : [];
      const addresses = await this.addresses(tx, walletAccountId);
      const spark = this.spark ? await this.sparkPayments(tx, walletAccountId) : [];
      const swap = this.swap ? { sparkIdentity: await this.sparkIdentity(tx, walletAccountId) } : undefined;
      const result = match(chain, dfx, fiat, addresses, spark, swap);
      return this.replace(tx, walletAccountId, result);
    });
  }

  /**
   * The identity key of the account's Spark wallet (its session, open or ended: the key the account proved for its
   * stored Spark address), or null without one or while the spark family is off.
   */
  private async sparkIdentity(tx: Queryable, walletAccountId: string): Promise<string | null> {
    if (!this.spark) {
      return null;
    }
    const [session] = await tx.query<{ identity_public_key: string }>(
      `SELECT "identity_public_key" FROM "spark_session" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    return session?.identity_public_key ?? null;
  }

  /** The account's addresses ({@link accountAddressesSql}), each once. */
  private async addresses(tx: Queryable, walletAccountId: string): Promise<string[]> {
    const rows = await tx.query<{ address: string }>(
      `SELECT DISTINCT w."address"
       FROM (${accountAddressesSql({ account: '$1', windowDays: '$2', activeWindowDays: '$3' })}) w
       ORDER BY w."address"`,
      [walletAccountId, ...REQUEST_WINDOWS],
    );
    return rows.map((row) => row.address);
  }

  /**
   * The payments of the account's Spark wallet of the methods `GET /v1/wallet/spark/payments` lists, with the invoice
   * the SDK reports, else the one the account's send named, and the Spark address a send went to (the rule of that
   * route, README.md "Spark payments"). While `dfxSwap` is on, each also with its payment hash and the swap its send
   * named.
   */
  private async sparkPayments(tx: Queryable, walletAccountId: string): Promise<StoredSparkPayment[]> {
    const swapColumns = this.swap
      ? `, lower(p."details" ->> 'paymentHash') AS "payment_hash",
         (SELECT s."swap" FROM "spark_send_request" AS s
          WHERE s."wallet_account_id" = p."wallet_account_id" AND s."payment_id" = p."id" AND s."swap" IS NOT NULL
          ORDER BY s."created_at" DESC, s."id" LIMIT 1) AS "swap"`
      : '';
    const rows = await tx.query<SparkPaymentRow>(
      `SELECT p."id", p."direction", p."method", p."status", p."amount_sats"::text AS "amount_sats",
         p."fee_sats"::text AS "fee_sats", p."paid_at", p."updated_at",
         p."details" ->> 'invoice' AS "invoice", p."details" ->> 'description' AS "description",
         (SELECT s."destination" FROM "spark_send_request" AS s
          WHERE s."wallet_account_id" = p."wallet_account_id" AND s."payment_id" = p."id"
          ORDER BY s."created_at" DESC, s."id" LIMIT 1) AS "send_destination"${swapColumns}
       FROM "spark_payment" AS p
       WHERE p."wallet_account_id" = $1 AND p."method" = ANY($2::text[])
       ORDER BY p."paid_at", p."id"`,
      [walletAccountId, SPARK_METHODS],
    );
    return rows.map((row) => {
      const destination = row.send_destination;
      // A send stores its destination normalized: an invoice in lower case, `ln…` (as `paymentView` of the route reads it).
      const sentToInvoice = destination !== null && destination.startsWith('ln');
      return {
        id: row.id,
        direction: row.direction,
        method: row.method,
        status: row.status,
        amountSats: BigInt(row.amount_sats),
        feeSats: BigInt(row.fee_sats),
        paidAt: new Date(row.paid_at),
        updatedAt: new Date(row.updated_at),
        invoice: row.invoice ?? (sentToInvoice ? destination : null),
        address: destination !== null && !sentToInvoice ? destination : null,
        description: row.description ?? null,
        ...(this.swap ? { paymentHash: row.payment_hash, swap: storedSwap(row.swap) } : {}),
      };
    });
  }

  /** The movements of the account's fiat balances while its link is active, oldest first; none otherwise. */
  private async fiatMovements(tx: Queryable, walletAccountId: string): Promise<StoredFiatMovement[]> {
    const rows = await tx.query<FiatMovementRow>(
      `SELECT m."id", m."type", m."currency", m."amount"::text AS "amount", m."order_id", m."transaction_uid",
         m."created"
       FROM "fiat_balance_movement" m
       JOIN "dfx_link" l ON l."wallet_account_id" = m."wallet_account_id" AND l."state" = 'active'
       WHERE m."wallet_account_id" = $1
       ORDER BY m."created", m."id"`,
      [walletAccountId],
    );
    return rows.map((row) => ({
      id: row.id,
      type: row.type,
      currency: row.currency,
      amount: toCents(row.amount) as bigint,
      orderId: row.order_id,
      transactionUid: row.transaction_uid,
      created: new Date(row.created),
    }));
  }

  /**
   * The account's chain transactions, each with the sale the account named for it (README.md "Sales": the `sale` of its
   * outbox row, a payment of a DFX sale or a speed-up of one), or none, and while `dfxSwap` is on with the swap it named
   * (README.md "Swap") the same way and the other versions of that payment: every outbox row of the same payment (the
   * payment or a row that replaces it) with a swap, so its speed-ups and never its cancellation, which carries none.
   */
  private async chainTransactions(tx: Queryable, walletAccountId: string): Promise<ChainTx[]> {
    const swapColumn = this.swap
      ? `,
         (SELECT o."swap" FROM "btc_outgoing_transaction" o
          WHERE o."blockchain" = x."blockchain" AND o."txid" = x."txid" AND o."wallet_account_id" = $1
            AND o."swap" IS NOT NULL
          ORDER BY o."created_at" LIMIT 1) AS "swap",
         (SELECT array_agg(DISTINCT v."txid"::text) FROM "btc_outgoing_transaction" o
          JOIN "btc_outgoing_transaction" v ON v."blockchain" = o."blockchain"
            AND v."wallet_account_id" = o."wallet_account_id" AND v."txid" <> o."txid"
            AND (v."txid" = COALESCE(o."replaces_txid", o."txid")
              OR v."replaces_txid" = COALESCE(o."replaces_txid", o."txid"))
          WHERE o."blockchain" = x."blockchain" AND o."txid" = x."txid" AND o."wallet_account_id" = $1
            AND o."swap" IS NOT NULL AND v."swap" IS NOT NULL) AS "versions"`
      : '';
    const rows = await tx.query<ChainRow>(
      `SELECT x."blockchain", x."txid", sum(x."received")::text AS "received", sum(x."sent")::text AS "sent",
         t."fee"::text AS "fee", t."status", t."block_time", t."synced_at",
         (SELECT o."sale" FROM "btc_outgoing_transaction" o
          WHERE o."blockchain" = x."blockchain" AND o."txid" = x."txid" AND o."wallet_account_id" = $1
            AND o."sale" IS NOT NULL
          ORDER BY o."created_at" LIMIT 1) AS "sale"${swapColumn}
       FROM (${accountAddressesSql({ account: '$1', windowDays: '$2', activeWindowDays: '$3' })}) w
       JOIN "btc_address_transaction" x ON x."blockchain" = w."blockchain" AND x."address" = w."address"
       JOIN "btc_transaction" t ON t."blockchain" = x."blockchain" AND t."txid" = x."txid"
       WHERE t."status" <> 'dropped'
       GROUP BY x."blockchain", x."txid", t."fee", t."status", t."block_time", t."synced_at"`,
      [walletAccountId, ...REQUEST_WINDOWS],
    );
    return rows.map((row) => ({
      networkId: row.blockchain,
      txId: row.txid,
      received: BigInt(row.received),
      sent: BigInt(row.sent),
      fee: row.fee === null ? null : BigInt(row.fee),
      status: row.status,
      blockTime: row.block_time,
      seenAt: row.synced_at,
      sale: storedSale(row.sale),
      ...(this.swap ? { swap: storedSwap(row.swap), versions: row.versions ?? [] } : {}),
    }));
  }

  /** The DFX rows of the account while its link is active; none otherwise. */
  private async dfxRows(tx: Queryable, walletAccountId: string): Promise<DfxRow[]> {
    const rows = await tx.query<DfxTransactionRow>(
      `SELECT t.* FROM "dfx_transaction" t
       JOIN "dfx_link" l ON l."wallet_account_id" = t."wallet_account_id" AND l."state" = 'active'
       WHERE t."wallet_account_id" = $1`,
      [walletAccountId],
    );
    return rows.map((row) => ({
      uid: row.uid,
      kind: row.kind,
      state: row.state,
      reason: row.reason,
      inputAmount: plainDecimal(row.input_amount),
      inputAsset: row.input_asset,
      inputNetwork: row.input_network,
      inputPaymentMethod: row.input_payment_method,
      inputTxId: row.input_tx_id,
      inputAddress: row.input_address,
      outputAmount: plainDecimal(row.output_amount),
      outputAsset: row.output_asset,
      outputNetwork: row.output_network,
      outputPaymentMethod: row.output_payment_method,
      outputTxId: row.output_tx_id,
      outputAddress: row.output_address,
      outputDate: row.output_date,
      exchangeRate: plainDecimal(row.exchange_rate),
      rate: plainDecimal(row.rate),
      fees: row.fees,
      chargebackAmount: plainDecimal(row.chargeback_amount),
      chargebackAsset: row.chargeback_asset,
      chargebackTxId: row.chargeback_tx_id,
      chargebackDate: row.chargeback_date,
      // Absent before the migration `1799512000000-DfxSwap` has run, which only a sync service with `dfxSwap` off meets.
      orderUid: row.order_uid ?? null,
      createdAt: row.created_at,
    }));
  }

  /**
   * Replaces the account's entries when their fingerprint changed, and records the match with the start time of the
   * transaction and clears `due` (a chain transaction stored during the match makes the account due again, see
   * {@link dueAccounts}). Under REPEATABLE READ the write of the state row fails with a serialization failure when
   * another transaction wrote that row after the snapshot. `changed`: the entries were rewritten.
   *
   * `marks` and `more`, while `dfxSwap` is on: the writes of a swap this match takes, all of them since the last match
   * (`swap_written_xids` of a state that is due with a write after its last match, and `swap_written_more`, the number
   * of writes beyond the marks the row keeps; the triggers of the migration `1799512000000-DfxSwap` set them). The row
   * read here is the one the write below replaces, because that write fails when the row changed after the snapshot:
   * the marks are read and cleared as one, so none is ever cleared that was not handed on ({@link rematch}). While
   * `dfxSwap` is off, the two statements of the state are those of the sync service before the feature: they name no
   * mark column, take nothing and clear nothing. A mark left so is taken by the first match of the account once the
   * feature is on, if the account is still due with it; that is a run after a start, which is not judged
   * (`swapSafetyNet`). A list of an account that was matched meanwhile is none and is cleared with that match.
   *
   * `wallet_history_entry` always holds the history without the feature `dfxSwap`, and `wallet_history_swap_entry` the
   * one with the swaps of the wallet for an account whose histories differ, so a reader answers by its own switch at
   * once (`historyEntries` of src/dfx-history/history-source.ts). Both are replaced together; a match with the feature
   * off leaves none of the second, where that table exists ({@link hasSwapEntries}).
   */
  private async replace(
    tx: Queryable,
    walletAccountId: string,
    { entries, swapEntries = [], fingerprint }: MatchedHistories,
  ): Promise<Taken> {
    const taken = this.swap
      ? `, COALESCE(CASE WHEN ${SWAP_MARKED} THEN "swap_written_xids"::text[] END, '{}') AS "marks",
         CASE WHEN ${SWAP_MARKED} THEN "swap_written_more" ELSE 0 END AS "more"`
      : '';
    const [state] = await tx.query<{ fingerprint: string; marks?: string[]; more?: number }>(
      `SELECT "fingerprint"${taken} FROM "wallet_history_state" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    const changed = state?.fingerprint !== fingerprint;
    if (changed) {
      const swapTable = (await this.hasSwapEntries(tx)) ? [['wallet_history_swap_entry', swapEntries] as const] : [];
      for (const [table, rows] of [...swapTable, ['wallet_history_entry', entries] as const]) {
        // Only the history with the swaps has entries with joined payments.
        const [joined, value] =
          table === 'wallet_history_swap_entry' ? [', "joined"', `, COALESCE(e."joined", '{}')`] : ['', ''];
        await tx.query(`DELETE FROM "${table}" WHERE "wallet_account_id" = $1`, [walletAccountId]);
        await tx.query(
          `INSERT INTO "${table}" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail", "dfx_uid"${joined})
           SELECT $1, e."id", e."kind", e."state", e."time", e."entry", e."detail", e."dfxUid"${value}
           FROM jsonb_to_recordset($2::jsonb) AS e("id" text, "kind" text, "state" text, "time" timestamptz,
             "entry" jsonb, "detail" jsonb, "dfxUid" text, "joined" text[])`,
          [walletAccountId, JSON.stringify(rows)],
        );
      }
    }
    const cleared = this.swap ? `, "swap_written_at" = NULL, "swap_written_xids" = NULL, "swap_written_more" = 0` : '';
    await tx.query(
      `INSERT INTO "wallet_history_state" ("wallet_account_id", "matched_at", "fingerprint", "due")
       VALUES ($1, now(), $2, false)
       ON CONFLICT ("wallet_account_id") DO UPDATE SET "matched_at" = now(), "fingerprint" = EXCLUDED."fingerprint",
         "due" = false${cleared}`,
      [walletAccountId, fingerprint],
    );
    return { changed, marks: state?.marks ?? [], more: state?.more ?? 0 };
  }
}
