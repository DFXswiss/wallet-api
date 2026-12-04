import type { Queryable, SyncDatabase } from '../database';
import { errorText } from '../job-state.store';
import {
  HISTORY_TOO_LONG,
  LOCK_ACCOUNT_REQUESTS,
  refusedForHistory as refused,
  requestExpired,
} from '../../bitcoin/chain/address-request';

export type StoredBlock = { height: number; hash: string; time: Date };

export type WatchedAddress = {
  address: string;
  scripthash: string | null;
  status: 'pending' | 'synced' | 'error';
  electrumStatus: string | null;
  descriptorId: string | null;
};

export type DescriptorRow = {
  id: string;
  walletAccountId: string | null;
  descriptor: string;
  gapLimit: number | null;
  nextReceiveIndex: number;
  nextChangeIndex: number;
  scannedAt: Date | null;
};

export type NewWatchedAddress = {
  address: string;
  scripthash: string;
  walletAccountId: string | null;
  descriptorId: string;
  chain: 0 | 1;
  index: number;
};

export type StoredTransaction = { rawHex: string; vsize: number };

export type TransactionRow = {
  txid: string;
  rawHex: string;
  blockHeight: number | null;
  blockHash: string | null;
  blockTime: Date | null;
  fee: bigint | null;
  vsize: number;
};

export type AddressTransactionRow = {
  txid: string;
  received: bigint;
  sent: bigint;
  blockHeight: number | null;
  blockTime: Date | null;
};

export type UtxoRow = {
  txid: string;
  vout: number;
  value: bigint;
  script: string;
  blockHeight: number | null;
  spentByTxid: string | null;
};

export type AddressSync = {
  address: string;
  electrumStatus: string | null;
  tipHeight: number | null;
  confirmedBalance: bigint;
  unconfirmedBalance: bigint;
  transactions: TransactionRow[];
  addressTransactions: AddressTransactionRow[];
  utxos: UtxoRow[];
};

const big = (value: bigint | null) => (value === null ? null : value.toString());

type Database = Queryable & Pick<SyncDatabase, 'transaction'>;

/** The Bitcoin tables of the sync service (docs/sync-migration-plan.md, 2.3), per blockchain. */
export class BitcoinStore {
  constructor(
    private readonly db: Database,
    readonly blockchain: string,
  ) {}

  /**
   * The tip of the Electrum index (`height`, `hash`) and the height of its node (`node_height`, null when unknown).
   * wallet-api answers `complete: false` while the index is behind (step 3).
   */
  async saveTip(height: number, hash: string, nodeHeight: number | null): Promise<void> {
    await this.db.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT ("blockchain") DO UPDATE SET "height" = $2, "hash" = $3, "node_height" = $4, "synced_at" = now()`,
      [this.blockchain, height, hash, nodeHeight],
    );
  }

  async saveFees(estimates: Record<string, number>): Promise<void> {
    await this.db.query(
      `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "synced_at") VALUES ($1, $2, now())
       ON CONFLICT ("blockchain") DO UPDATE SET "estimates" = $2, "synced_at" = now()`,
      [this.blockchain, JSON.stringify(estimates)],
    );
  }

  /** The newest stored blocks, newest first. */
  async recentBlocks(limit: number): Promise<StoredBlock[]> {
    return this.db.query<StoredBlock>(
      `SELECT "height", "hash", "time" FROM "btc_block" WHERE "blockchain" = $1 ORDER BY "height" DESC LIMIT $2`,
      [this.blockchain, limit],
    );
  }

  async blocksAt(heights: readonly number[]): Promise<Map<number, StoredBlock>> {
    const rows = await this.db.query<StoredBlock>(
      `SELECT "height", "hash", "time" FROM "btc_block" WHERE "blockchain" = $1 AND "height" = ANY($2::int[])`,
      [this.blockchain, heights],
    );
    return new Map(rows.map((row) => [row.height, row]));
  }

  async saveBlocks(blocks: readonly StoredBlock[]): Promise<void> {
    for (const block of blocks) {
      await this.db.query(
        `INSERT INTO "btc_block" ("blockchain", "height", "hash", "time") VALUES ($1, $2, $3, $4)
         ON CONFLICT ("blockchain", "height") DO UPDATE SET "hash" = $3, "time" = $4`,
        [this.blockchain, block.height, block.hash, block.time],
      );
    }
  }

  /**
   * Rolls back everything above `forkHeight` in one transaction: the blocks go, transactions above it are back in the
   * mempool until the chain shows them again, and every address with such a transaction is synced again. Answers the
   * number of addresses marked for a new sync.
   */
  async rollback(forkHeight: number): Promise<number> {
    return this.db.transaction(async (tx) => {
      const params = [this.blockchain, forkHeight];
      const affected = await tx.query<{ address: string }>(
        `SELECT DISTINCT "address" FROM "btc_address_transaction" WHERE "blockchain" = $1 AND "block_height" > $2`,
        params,
      );
      await tx.query(`DELETE FROM "btc_block" WHERE "blockchain" = $1 AND "height" > $2`, params);
      await tx.query(
        `UPDATE "btc_transaction" SET "block_height" = NULL, "block_hash" = NULL, "block_time" = NULL,
           "status" = 'mempool', "synced_at" = now()
         WHERE "blockchain" = $1 AND "block_height" > $2`,
        params,
      );
      await tx.query(
        `UPDATE "btc_address_transaction" SET "block_height" = NULL, "block_time" = NULL
         WHERE "blockchain" = $1 AND "block_height" > $2`,
        params,
      );
      await tx.query(
        `UPDATE "btc_utxo" SET "block_height" = NULL WHERE "blockchain" = $1 AND "block_height" > $2`,
        params,
      );
      await tx.query(
        `UPDATE "btc_watched_address" SET "status" = 'pending', "electrum_status" = NULL
         WHERE "blockchain" = $1 AND "address" = ANY($2::text[])`,
        [this.blockchain, affected.map((row) => row.address)],
      );
      return affected.length;
    });
  }

  async descriptors(): Promise<DescriptorRow[]> {
    return this.db.query<DescriptorRow>(
      `SELECT "id", "wallet_account_id" AS "walletAccountId", "descriptor", "gap_limit" AS "gapLimit",
         "next_receive_index" AS "nextReceiveIndex", "next_change_index" AS "nextChangeIndex",
         "scanned_at" AS "scannedAt"
       FROM "btc_wallet_descriptor" WHERE "blockchain" = $1 ORDER BY "created_at", "id"`,
      [this.blockchain],
    );
  }

  /** Per chain (0, 1) the highest derivation index of the descriptor that has a transaction. */
  async lastUsedIndexes(descriptorId: string): Promise<Map<number, number>> {
    const rows = await this.db.query<{ chain: number; used: number }>(
      `SELECT w."chain", max(w."derivation_index") AS "used" FROM "btc_watched_address" w
       WHERE w."descriptor_id" = $1 AND EXISTS (
         SELECT 1 FROM "btc_address_transaction" a WHERE a."blockchain" = w."blockchain" AND a."address" = w."address")
       GROUP BY w."chain"`,
      [descriptorId],
    );
    return new Map(rows.map((row) => [Number(row.chain), Number(row.used)]));
  }

  async pendingOfDescriptor(descriptorId: string): Promise<number> {
    const [row] = await this.db.query<{ count: string }>(
      `SELECT count(*) AS "count" FROM "btc_watched_address" WHERE "descriptor_id" = $1 AND "status" <> 'synced'`,
      [descriptorId],
    );
    return Number(row.count);
  }

  /**
   * Adds derived addresses and moves the descriptor's indexes, in one transaction. An address that wallet-api added
   * before (without descriptor) is linked to the descriptor; one refused for its long history is synced again.
   */
  async addDerived(descriptorId: string, rows: readonly NewWatchedAddress[], next: [number, number]): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const row of rows) {
        await tx.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
             "derivation_index", "scripthash")
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT ("blockchain", "address") DO UPDATE SET "descriptor_id" = $4, "chain" = $5,
             "derivation_index" = $6, "scripthash" = $7,
             "wallet_account_id" = COALESCE("btc_watched_address"."wallet_account_id", $3),
             "status" = CASE WHEN ${refused('btc_watched_address')} THEN 'pending'
               ELSE "btc_watched_address"."status" END,
             "last_error" = CASE WHEN ${refused('btc_watched_address')} THEN NULL
               ELSE "btc_watched_address"."last_error" END
           WHERE "btc_watched_address"."descriptor_id" IS NULL`,
          [this.blockchain, row.address, row.walletAccountId, row.descriptorId, row.chain, row.index, row.scripthash],
        );
      }
      await tx.query(
        `UPDATE "btc_wallet_descriptor" SET "next_receive_index" = $2, "next_change_index" = $3, "scanned_at" = NULL,
           "last_error" = NULL
         WHERE "id" = $1`,
        [descriptorId, next[0], next[1]],
      );
    });
  }

  async markDescriptorScanned(descriptorId: string): Promise<void> {
    await this.db.query(
      `UPDATE "btc_wallet_descriptor" SET "scanned_at" = now(), "last_error" = NULL WHERE "id" = $1`,
      [descriptorId],
    );
  }

  async markDescriptorError(descriptorId: string, error: unknown): Promise<void> {
    await this.db.query(`UPDATE "btc_wallet_descriptor" SET "last_error" = $2 WHERE "id" = $1`, [
      descriptorId,
      errorText(error),
    ]);
  }

  /** Watched addresses; one refused for its long history is left out (not subscribed, not synced). */
  private async addresses(where: string, params: readonly unknown[]): Promise<WatchedAddress[]> {
    return this.db.query<WatchedAddress>(
      `SELECT "address", "scripthash", "status", "electrum_status" AS "electrumStatus", "descriptor_id" AS "descriptorId"
       FROM "btc_watched_address" WHERE "blockchain" = $1 AND (${where}) AND NOT ${refused()}
       ORDER BY "first_requested_at", "address"`,
      [this.blockchain, ...params],
    );
  }

  /**
   * Marks a requested address whose history is too long (`HISTORY_TOO_LONG`) and deletes the transaction and output
   * rows it had from before, in one transaction: it shows no stale balance, and it counts as an address without
   * activity for the expiry of the address and of its requests alike. The transactions themselves stay.
   */
  async markHistoryTooLong(address: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const params = [this.blockchain, address];
      await tx.query(`DELETE FROM "btc_address_transaction" WHERE "blockchain" = $1 AND "address" = $2`, params);
      await tx.query(`DELETE FROM "btc_utxo" WHERE "blockchain" = $1 AND "address" = $2`, params);
      await tx.query(
        `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = $3, "confirmed_balance" = 0,
           "unconfirmed_balance" = 0, "electrum_status" = NULL
         WHERE "blockchain" = $1 AND "address" = $2`,
        [...params, HISTORY_TOO_LONG],
      );
    });
  }

  /**
   * Stops watching the addresses without descriptor that nobody asked for recently (counted from the last request of
   * any account): within `windowDays` for an address that never had any activity (no transaction, no output, an empty
   * Electrum history, or refused for its long history, which is not followed anyway), within `activeWindowDays` for one
   * with activity, so a wallet that comes back after a month still finds its balance at once, and requested addresses
   * with history cannot fill the watch set for good. Then deletes the expired requests ({@link requestExpired}: by each
   * request's own last request, whether or not the address stays watched for someone else). Answers the scripthashes
   * of the deleted addresses, to unsubscribe them. A request of wallet-api that comes in meanwhile either renews a row
   * first (then it stays) or adds it again (then it is new). A live prepare renews its addresses (change included)
   * when it is made, so none of them is due.
   *
   * No deadlock with wallet-api's requests (`requestWatchedAddresses`, which writes `btc_watched_address` in address
   * order, then `btc_address_request`, under the advisory lock of the account): the addresses are deleted in a
   * transaction of their own that locks them in address order and touches nothing else, and the requests of each
   * account in one more under that account's advisory lock.
   */
  async expireRequested(windowDays: number, activeWindowDays: number): Promise<string[]> {
    const deleted = await this.db.transaction(async (tx) =>
      tx.query<{ scripthash: string | null }>(
        `DELETE FROM "btc_watched_address" d
         USING (SELECT w."address" FROM "btc_watched_address" w
                WHERE w."blockchain" = $1 AND w."descriptor_id" IS NULL
                  AND (COALESCE(w."last_requested_at", w."first_requested_at") < now() - make_interval(days => $3::int)
                    OR (COALESCE(w."last_requested_at", w."first_requested_at") < now() - make_interval(days => $2::int)
                      AND (${refused('w')} OR (
                        w."electrum_status" IS NULL
                        AND NOT EXISTS (SELECT 1 FROM "btc_address_transaction" a
                                        WHERE a."blockchain" = w."blockchain" AND a."address" = w."address")
                        AND NOT EXISTS (SELECT 1 FROM "btc_utxo" u
                                        WHERE u."blockchain" = w."blockchain" AND u."address" = w."address")))))
                ORDER BY w."address" FOR UPDATE) due
         WHERE d."blockchain" = $1 AND d."address" = due."address"
         RETURNING d."scripthash"`,
        [this.blockchain, windowDays, activeWindowDays],
      ),
    );
    const accounts = await this.db.query<{ walletAccountId: string }>(
      `SELECT DISTINCT r."wallet_account_id" AS "walletAccountId" FROM "btc_address_request" r
       WHERE r."blockchain" = $1 AND ${requestExpired('r', '$2', '$3')}`,
      [this.blockchain, windowDays, activeWindowDays],
    );
    for (const { walletAccountId } of accounts) {
      await this.db.transaction(async (tx) => {
        await tx.query(LOCK_ACCOUNT_REQUESTS, [this.blockchain, walletAccountId]);
        await tx.query(
          `DELETE FROM "btc_address_request" r
           WHERE r."blockchain" = $1 AND r."wallet_account_id" = $4 AND ${requestExpired('r', '$2', '$3')}`,
          [this.blockchain, windowDays, activeWindowDays, walletAccountId],
        );
      });
    }
    return deleted.flatMap((row) => (row.scripthash === null ? [] : [row.scripthash]));
  }

  /**
   * Addresses an account asked for after their last sync (`first_requested_at` of a request newer than `synced_at`),
   * among the requests made after `since` (all when null), and the database time to continue from. wallet-api answers
   * such an address as not synced to that account until the next sync, so the sync reads it again even when Electrum
   * reports no change. Refused addresses and addresses of another network are left out.
   */
  async requestedSinceSync(since: Date | null): Promise<{ rows: WatchedAddress[]; now: Date }> {
    const rows = await this.db.query<WatchedAddress>(
      `SELECT DISTINCT w."address", w."scripthash", w."status", w."electrum_status" AS "electrumStatus",
         w."descriptor_id" AS "descriptorId"
       FROM "btc_address_request" r
       JOIN "btc_watched_address" w ON w."blockchain" = r."blockchain" AND w."address" = r."address"
       WHERE r."blockchain" = $1 AND ($2::timestamptz IS NULL OR r."first_requested_at" > $2::timestamptz)
         AND (w."synced_at" IS NULL OR w."synced_at" < r."first_requested_at")
         AND NOT ${refused('w')} AND NOT (w."status" = 'error' AND w."scripthash" IS NULL)
       ORDER BY w."address"`,
      [this.blockchain, since],
    );
    const [{ now }] = await this.db.query<{ now: Date }>(`SELECT now() AS "now"`);
    return { rows, now };
  }

  allAddresses(): Promise<WatchedAddress[]> {
    return this.addresses('true', []);
  }

  /**
   * Addresses that need a sync: new, rolled back, or failed last time (tried again on every run). An address refused as
   * no address of this network (`error` without scripthash) is not tried again; it stays visible as an error.
   */
  pendingAddresses(): Promise<WatchedAddress[]> {
    return this.addresses(`"status" <> 'synced' AND NOT ("status" = 'error' AND "scripthash" IS NULL)`, []);
  }

  addressesByScripthash(scripthashes: readonly string[]): Promise<WatchedAddress[]> {
    return this.addresses(`"scripthash" = ANY($2::text[])`, [scripthashes]);
  }

  async countAddresses(): Promise<number> {
    const [row] = await this.db.query<{ count: string }>(
      `SELECT count(*) AS "count" FROM "btc_watched_address" WHERE "blockchain" = $1`,
      [this.blockchain],
    );
    return Number(row.count);
  }

  async setScripthash(address: string, scripthash: string): Promise<void> {
    await this.db.query(
      `UPDATE "btc_watched_address" SET "scripthash" = $3 WHERE "blockchain" = $1 AND "address" = $2`,
      [this.blockchain, address, scripthash],
    );
  }

  async markAddressError(address: string, error: unknown): Promise<void> {
    await this.db.query(
      `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = $3 WHERE "blockchain" = $1 AND "address" = $2`,
      [this.blockchain, address, errorText(error)],
    );
  }

  async transactions(txids: readonly string[]): Promise<Map<string, StoredTransaction>> {
    const rows = await this.db.query<{ txid: string; rawHex: string; vsize: number }>(
      `SELECT "txid", "raw_hex" AS "rawHex", "vsize" FROM "btc_transaction"
       WHERE "blockchain" = $1 AND "txid" = ANY($2::text[])`,
      [this.blockchain, txids],
    );
    return new Map(rows.map((row) => [row.txid, { rawHex: row.rawHex, vsize: row.vsize }]));
  }

  /**
   * Writes the result of one address sync in one transaction: its transactions, its rows of
   * `btc_address_transaction` and `btc_utxo` (rows that are gone are deleted; a mempool transaction that no watched
   * address shows any more is marked dropped), and its status and balances.
   */
  async saveAddressSync(sync: AddressSync): Promise<void> {
    const { address } = sync;
    await this.db.transaction(async (tx) => {
      for (const row of sync.transactions) {
        await tx.query(
          `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_hash", "block_time",
             "fee", "vsize", "status", "synced_at")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
           ON CONFLICT ("blockchain", "txid") DO UPDATE SET "block_height" = $4, "block_hash" = $5, "block_time" = $6,
             "fee" = COALESCE($7, "btc_transaction"."fee"), "status" = $9, "synced_at" = now()`,
          [
            this.blockchain,
            row.txid,
            row.rawHex,
            row.blockHeight,
            row.blockHash,
            row.blockTime,
            big(row.fee),
            row.vsize,
            row.blockHeight === null ? 'mempool' : 'confirmed',
          ],
        );
      }
      const current = sync.addressTransactions.map((row) => row.txid);
      const removed = await tx.query<{ txid: string }>(
        `DELETE FROM "btc_address_transaction"
         WHERE "blockchain" = $1 AND "address" = $2 AND NOT ("txid" = ANY($3::text[])) RETURNING "txid"`,
        [this.blockchain, address, current],
      );
      for (const row of sync.addressTransactions) {
        await tx.query(
          `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
             "block_time")
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT ("blockchain", "address", "txid") DO UPDATE SET "received" = $4, "sent" = $5,
             "block_height" = $6, "block_time" = $7`,
          [this.blockchain, address, row.txid, big(row.received), big(row.sent), row.blockHeight, row.blockTime],
        );
      }
      if (removed.length > 0) {
        await tx.query(
          `UPDATE "btc_transaction" t SET "status" = 'dropped', "synced_at" = now()
           WHERE t."blockchain" = $1 AND t."txid" = ANY($2::text[]) AND t."status" = 'mempool'
             AND NOT EXISTS (SELECT 1 FROM "btc_address_transaction" a
                             WHERE a."blockchain" = t."blockchain" AND a."txid" = t."txid")`,
          [this.blockchain, removed.map((row) => row.txid)],
        );
      }
      const outpoints = sync.utxos.map((row) => `${row.txid}:${row.vout}`);
      await tx.query(
        `DELETE FROM "btc_utxo" WHERE "blockchain" = $1 AND "address" = $2
           AND NOT ("txid" || ':' || "vout" = ANY($3::text[]))`,
        [this.blockchain, address, outpoints],
      );
      for (const row of sync.utxos) {
        await tx.query(
          `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height",
             "spent_by_txid", "synced_at")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
           ON CONFLICT ("blockchain", "txid", "vout") DO UPDATE SET "address" = $4, "value" = $5, "script" = $6,
             "block_height" = $7, "spent_by_txid" = $8, "synced_at" = now()`,
          [this.blockchain, row.txid, row.vout, address, big(row.value), row.script, row.blockHeight, row.spentByTxid],
        );
      }
      await tx.query(
        `UPDATE "btc_watched_address" SET "electrum_status" = $3, "synced_at" = now(), "synced_tip_height" = $4,
           "confirmed_balance" = $5, "unconfirmed_balance" = $6, "status" = 'synced', "last_error" = NULL
         WHERE "blockchain" = $1 AND "address" = $2`,
        [
          this.blockchain,
          address,
          sync.electrumStatus,
          sync.tipHeight,
          big(sync.confirmedBalance),
          big(sync.unconfirmedBalance),
        ],
      );
    });
  }
}
