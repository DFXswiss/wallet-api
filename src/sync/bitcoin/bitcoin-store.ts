import type { Queryable, SyncDatabase } from '../database';
import { errorText } from '../job-state.store';
import {
  HISTORY_TOO_LONG,
  LOCK_ACCOUNT_REQUESTS,
  LOCK_DESCRIPTOR_LINKS_SHARED,
  refusedForHistory as refused,
  requestExpired,
} from '../../bitcoin/chain/address-request';
import { ElectrumTimeoutError } from './electrum-client';
import type { FeeHistogram } from '../../bitcoin/fee-estimates';
import { REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS, REQUESTED_ADDRESSES_WINDOW_DAYS } from '../../bitcoin/bitcoin-limits';
import {
  AccountAddressParams,
  currentRequestedAddressesSql,
  ownDescriptorAddressesSql,
} from '../../bitcoin/chain/account-addresses';

export type StoredBlock = { height: number; hash: string; time: Date };

export type WatchedAddress = {
  address: string;
  scripthash: string | null;
  status: 'pending' | 'synced' | 'error';
  electrumStatus: string | null;
  descriptorId: string | null;
  syncedAt: Date | null;
};

/** An address on probation, with the account whose turn it is (null: a derived address, or one without a request). */
export type ProbationAddress = WatchedAddress & { turnAccountId: string | null };

/** An address whose balance an account has; `confirmed`: read on the address connection, otherwise by the probe. */
export type BalanceAddress = { accountId: string; address: string; scripthash: string | null; confirmed: boolean };

/**
 * The first pause of an address the server refused (`QUARANTINE_MIN_SECONDS`) or did not answer in time
 * (`QUARANTINE_TIMEOUT_SECONDS`: a timeout costs a whole request timeout and closes the connection); it doubles with
 * every further failure up to `QUARANTINE_MAX_SECONDS`.
 */
export const QUARANTINE_MIN_SECONDS = 60;
export const QUARANTINE_TIMEOUT_SECONDS = 3_600;
export const QUARANTINE_MAX_SECONDS = 86_400;

/**
 * A confirmed address: synced at least once, its subscription taken by the server since its last failure, and not sent
 * back to probation. Only these are subscribed.
 */
const CONFIRMED_ROW = (row = ''): string => {
  const prefix = row ? `"${row}".` : '';
  return `${prefix}"synced_at" IS NOT NULL AND ${prefix}"failed_attempts" = 0 AND ${prefix}"status" <> 'error'`;
};
const CONFIRMED = CONFIRMED_ROW();

/**
 * SQL: the request row `request` (an alias of `btc_address_request`) is of a fixed address of a wallet of its own
 * account (`account_wallet_address`: an address, private-key, or `xpub` wallet, README "Wallets"). Such a request never
 * expires while the wallet holds the address, like the watch of the address itself.
 */
const OWN_WALLET_ADDRESS = (request: string): string => `EXISTS (
  SELECT 1 FROM "account_wallet_address" f
  WHERE f."blockchain" = ${request}."blockchain" AND f."address" = ${request}."address"
    AND f."wallet_account_id" = ${request}."wallet_account_id")`;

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
  /** Electrum's height -1 (`true`) or 0 (`false`) of a mempool transaction; `false` in a block; absent: not known. */
  unconfirmedParents?: boolean | null;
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

/** SQLSTATE `undefined_table`. */
const UNDEFINED_TABLE = '42P01';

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

  /**
   * The estimates and the top of the mempool fee histogram in sat/vB (null: the server gave none) of one fee run.
   */
  async saveFees(estimates: Record<string, number>, histogram: FeeHistogram | null): Promise<void> {
    await this.db.query(
      `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "mempool_histogram", "synced_at")
       VALUES ($1, $2, $3, now())
       ON CONFLICT ("blockchain") DO UPDATE SET "estimates" = $2, "mempool_histogram" = $3, "synced_at" = now()`,
      [this.blockchain, JSON.stringify(estimates), histogram === null ? null : JSON.stringify(histogram)],
    );
  }

  /**
   * Stores the lowest fee rate the node relays, in sat/vB (null: it gives no rate), with the time its answer arrived
   * (`answeredAt`, of `performance.now()`) by the database clock. wallet-api judges by it only while it is recent
   * (`SpendTransaction.relayFeeRate`), so no wait of this write may make it look newer. What has passed since the answer
   * is measured once the transaction has begun, and taken from the time it began (`now()`): that covers the wait for a
   * connection of the pool, a later wait for a lock changes neither, and no two clocks are compared. The stored time lies
   * before the true one by the answer to `BEGIN` at most, and never after it.
   */
  async saveRelayFee(rate: number | null, answeredAt: number): Promise<void> {
    await this.unlessTableMissing(() =>
      this.db.transaction((tx) =>
        tx.query(
          `INSERT INTO "btc_relay_fee" ("blockchain", "rate", "read_at")
           VALUES ($1, $2, now() - make_interval(secs => $3::double precision / 1000))
           ON CONFLICT ("blockchain") DO UPDATE SET "rate" = EXCLUDED."rate", "read_at" = EXCLUDED."read_at"`,
          [this.blockchain, rate, performance.now() - answeredAt],
        ),
      ),
    );
  }

  /**
   * Takes the marks of the notifications wallet-api sent for requested addresses so far (`NOTIFY_ADDRESS_REQUEST`), each as
   * the payload its notification carries.
   */
  async takeAddressWakes(): Promise<string[]> {
    const rows = await this.unlessTableMissing(() =>
      this.db.query<{ id: string }>(`DELETE FROM "btc_address_wake" WHERE "blockchain" = $1 RETURNING "id"`, [
        this.blockchain,
      ]),
    );
    return rows.map((row) => `${this.blockchain}:${row.id}`);
  }

  /**
   * Runs the statement; no rows while its table is missing: wallet-api runs the migrations, in a container of its own, so
   * this service can meet a database before its migration (a deploy) or after `down()` (a rollback). Every other failure is
   * passed on.
   */
  private async unlessTableMissing<T>(statement: () => Promise<T[]>): Promise<T[]> {
    try {
      return await statement();
    } catch (error) {
      if ((error as { code?: unknown }).code !== UNDEFINED_TABLE) {
        throw error;
      }
      return [];
    }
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
   * mempool until the chain shows them again, and every address with such a transaction is synced again (one in
   * quarantine or back on probation keeps that state and is read by the probe). Answers the number of addresses
   * affected.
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
      // An address in quarantine or back on probation (`error`) keeps that state: its pause, its failures, and its
      // probe read stay as they were; the probe reads it again in full anyway.
      await tx.query(
        `UPDATE "btc_watched_address"
         SET "status" = CASE WHEN "status" = 'error' THEN 'error' ELSE 'pending' END, "electrum_status" = NULL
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
   * before (without descriptor) is linked to the descriptor; one refused for its long history is synced again. An
   * address another wallet account owns (`btc_address_owner`) is neither added nor linked: a descriptor proves no
   * control of its keys, so registering another wallet's public descriptor must not take over addresses that wallet
   * spends from already. Under the shared lock of the descriptor's watch rows, which the delete of an imported seed
   * takes exclusively, so wallet-api never misses a fixed wallet address linked in the meantime (README, "Wallets").
   */
  async addDerived(descriptorId: string, rows: readonly NewWatchedAddress[], next: [number, number]): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(LOCK_DESCRIPTOR_LINKS_SHARED, [descriptorId]);
      for (const row of rows) {
        await tx.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
             "derivation_index", "scripthash")
           SELECT $1::text, $2::text, $3::uuid, $4::uuid, $5::smallint, $6::integer, $7::text
           WHERE NOT EXISTS (
             SELECT 1 FROM "btc_address_owner" o
             WHERE o."blockchain" = $1::text AND o."address" = $2::text AND o."wallet_account_id" IS DISTINCT FROM $3::uuid)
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

  /** Watched addresses; one refused for its long history is left out (not subscribed, not synced, not probed). */
  private async addresses(where: string, order: string, params: readonly unknown[]): Promise<WatchedAddress[]> {
    return this.db.query<WatchedAddress>(
      `SELECT "address", "scripthash", "status", "electrum_status" AS "electrumStatus", "descriptor_id" AS "descriptorId",
         "synced_at" AS "syncedAt"
       FROM "btc_watched_address" WHERE "blockchain" = $1 AND (${where}) AND NOT ${refused()} ORDER BY ${order}`,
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
      await this.refuseForHistory(tx, address, '');
    });
  }

  /**
   * The own history lookup (`blockchain.scripthash.get_history`) of the address timed out: when it is still a requested
   * address (no descriptor), it is marked like a history that is too long ({@link markHistoryTooLong}), in one
   * transaction, and the answer is true. Otherwise (a descriptor linked it meanwhile, which keeps it followed) nothing is
   * written and the answer is false: the caller quarantines it.
   */
  async refuseAfterHistoryTimeout(address: string): Promise<boolean> {
    return this.db.transaction((tx) => this.refuseForHistory(tx, address, `AND "descriptor_id" IS NULL`));
  }

  /**
   * Marks the address `HISTORY_TOO_LONG` when it matches `condition` (SQL after the address), then deletes its
   * transaction and output rows, in the caller's transaction; answers whether it was marked.
   */
  private async refuseForHistory(tx: Queryable, address: string, condition: string): Promise<boolean> {
    const params = [this.blockchain, address];
    const marked = await tx.query(
      `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = $3, "confirmed_balance" = 0,
         "unconfirmed_balance" = 0, "electrum_status" = NULL
       WHERE "blockchain" = $1 AND "address" = $2 ${condition}
       RETURNING "address"`,
      [...params, HISTORY_TOO_LONG],
    );
    if (marked.length === 0) {
      return false;
    }
    await tx.query(`DELETE FROM "btc_address_transaction" WHERE "blockchain" = $1 AND "address" = $2`, params);
    await tx.query(`DELETE FROM "btc_utxo" WHERE "blockchain" = $1 AND "address" = $2`, params);
    return true;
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
   * No deadlock with wallet-api's requests (`requestWatchedAddresses`, which writes `btc_watched_address`, then
   * `btc_address_request`, each in address order, under the advisory lock of the account):
   * the addresses are deleted in a transaction of their own that locks them in address order and touches nothing else,
   * and the requests of each account in one more under that account's advisory lock. The expiry never touches
   * `btc_address_owner`: the owner of an address stays when its watch row goes.
   */
  async expireRequested(windowDays: number, activeWindowDays: number): Promise<string[]> {
    const deleted = await this.db.transaction(async (tx) =>
      tx.query<{ scripthash: string | null }>(
        `DELETE FROM "btc_watched_address" d
         USING (SELECT w."address" FROM "btc_watched_address" w
                WHERE w."blockchain" = $1 AND w."descriptor_id" IS NULL
                  AND NOT EXISTS (SELECT 1 FROM "account_wallet_address" f
                                  WHERE f."blockchain" = w."blockchain" AND f."address" = w."address")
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
       WHERE r."blockchain" = $1 AND ${requestExpired('r', '$2', '$3')} AND NOT ${OWN_WALLET_ADDRESS('r')}`,
      [this.blockchain, windowDays, activeWindowDays],
    );
    for (const { walletAccountId } of accounts) {
      await this.db.transaction(async (tx) => {
        await tx.query(LOCK_ACCOUNT_REQUESTS, [this.blockchain, walletAccountId]);
        await tx.query(
          `DELETE FROM "btc_address_request" r
           WHERE r."blockchain" = $1 AND r."wallet_account_id" = $4 AND ${requestExpired('r', '$2', '$3')}
             AND NOT ${OWN_WALLET_ADDRESS('r')}`,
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
   * reports no change. Only confirmed addresses (subscribed, read on the address connection) are answered: the others
   * are on probation and read by the probe anyway, or refused.
   */
  async requestedSinceSync(since: Date | null): Promise<{ rows: WatchedAddress[]; now: Date }> {
    const rows = await this.db.query<WatchedAddress>(
      `SELECT DISTINCT w."address", w."scripthash", w."status", w."electrum_status" AS "electrumStatus",
         w."descriptor_id" AS "descriptorId", w."synced_at" AS "syncedAt"
       FROM "btc_address_request" r
       JOIN "btc_watched_address" w ON w."blockchain" = r."blockchain" AND w."address" = r."address"
       WHERE r."blockchain" = $1 AND ($2::timestamptz IS NULL OR r."first_requested_at" > $2::timestamptz)
         AND w."synced_at" < r."first_requested_at" AND ${CONFIRMED_ROW('w')}
       ORDER BY w."address"`,
      [this.blockchain, since],
    );
    const [{ now }] = await this.db.query<{ now: Date }>(`SELECT now() AS "now"`);
    return { rows, now };
  }

  /**
   * The watched addresses whose balances these accounts have: those of their descriptors and those they asked for, as the
   * portfolio counts them (`account-addresses.ts`). Without the ones the sync does not read: refused for a long history,
   * or no address of this network. An address on probation is among them; the probe reads it.
   *
   * Only those not synced since `takenAt` of their account (`databaseTime`), and at most `limit` per account: the
   * confirmed ones first, the longest unsynced first. Name few accounts: the database goes through the addresses of each.
   */
  balanceAddresses(
    reloads: readonly { accountId: string; takenAt: string }[],
    limit: number,
  ): Promise<BalanceAddress[]> {
    const params: AccountAddressParams = {
      account: `"asked"."account"`,
      blockchain: '$1',
      windowDays: '$3',
      activeWindowDays: '$4',
    };
    return this.db.query<BalanceAddress>(
      `SELECT "asked"."account" AS "accountId", "left"."address", "left"."scripthash", "left"."confirmed"
       FROM unnest($2::uuid[], $5::timestamptz[]) AS "asked"("account", "taken_at")
       CROSS JOIN LATERAL (
         SELECT w."address", w."scripthash", w."synced_at", ${CONFIRMED_ROW('w')} AS "confirmed"
         FROM (
           SELECT own."address" FROM (${ownDescriptorAddressesSql(params)}) own
           UNION
           SELECT req."address" FROM (${currentRequestedAddressesSql(params)}) req
         ) a
         JOIN "btc_watched_address" w ON w."blockchain" = $1 AND w."address" = a."address"
         WHERE NOT ${refused('w')} AND NOT (w."status" = 'error' AND w."scripthash" IS NULL)
           AND (w."synced_at" IS NULL OR w."synced_at" <= "asked"."taken_at")
         ORDER BY "confirmed" DESC, w."synced_at", w."address" LIMIT $6
       ) "left"
       ORDER BY "asked"."account", "left"."confirmed" DESC, "left"."synced_at", "left"."address"`,
      [
        this.blockchain,
        reloads.map(({ accountId }) => accountId),
        REQUESTED_ADDRESSES_WINDOW_DAYS,
        REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
        reloads.map(({ takenAt }) => takenAt),
        limit,
      ],
    );
  }

  /** The time of the clock that writes `synced_at`, to the microsecond (a `Date` would cut it to the millisecond). */
  async databaseTime(): Promise<string> {
    const [{ time }] = await this.db.query<{ time: string }>(`SELECT clock_timestamp()::text AS "time"`);
    return time;
  }

  /** Every confirmed address, the longest unsynced first. */
  confirmedAddresses(): Promise<WatchedAddress[]> {
    return this.addresses(CONFIRMED, `"synced_at", "address"`, []);
  }

  /** Confirmed addresses that need a sync again (rolled back), the longest unsynced first. */
  pendingConfirmedAddresses(): Promise<WatchedAddress[]> {
    return this.addresses(`${CONFIRMED} AND "status" <> 'synced'`, `"synced_at", "address"`, []);
  }

  /**
   * Those of these scripthashes that still have a watched address of this blockchain, in any status. A subscribed one
   * without a row lost it with its descriptor (an imported seed was deleted) and is no longer followed.
   */
  async knownScripthashes(scripthashes: readonly string[]): Promise<Set<string>> {
    const rows = await this.db.query<{ scripthash: string }>(
      `SELECT DISTINCT "scripthash" FROM "btc_watched_address"
       WHERE "blockchain" = $1 AND "scripthash" = ANY($2::text[])`,
      [this.blockchain, scripthashes],
    );
    return new Set(rows.map((row) => row.scripthash));
  }

  /** The confirmed addresses with these scripthashes (a notification of another one is ignored). */
  addressesByScripthash(scripthashes: readonly string[]): Promise<WatchedAddress[]> {
    return this.addresses(`${CONFIRMED} AND "scripthash" = ANY($2::text[])`, `"synced_at", "address"`, [scripthashes]);
  }

  /**
   * Addresses on probation, at most `limit`: never synced, or failed and out of their quarantine. Derived addresses of
   * descriptors first (not bounded across accounts), then the requested ones by failure count (never failed first), and
   * within each failure count in turns of the accounts that asked for them: every account's oldest request first, then
   * every account's second, and so on (by `first_requested_at`, which a renewed request keeps). Within a turn the
   * accounts come in the order their turn came due: the time of the request, or the account's last read on probation
   * (`btc_probe_turn`, see `takeTurn`) if that was later. So an account whose address was just read goes behind every
   * account that waits from before in the lists of the next rounds, and asking again moves nothing ahead. An address
   * several accounts asked for takes the earliest turn among their requests, with the account and the time of that same
   * request, so an account that asks later for an address cannot lend it an older time; one without a request is a turn
   * of its own, due at the time the address was added. What this guarantees: an account's never-failed first address
   * (its oldest never-failed address on probation) waits, counted from the first probe round that starts after it is
   * due, after the derived addresses and the addresses without a request that were due before, for at most one read of
   * every other account whose first turn was not due later, however many addresses they asked for and over any number
   * of rounds; failed addresses come after, in turns per failure count. A round reads the list it took at its start, so
   * a round already underway when the address comes due first finishes that list: up to `limit` reads, possibly several
   * of one account (when fewer accounts wait than the list holds), and at most one timeout. `turnAccountId` names the account whose turn the address is (null for a derived address or
   * one without a request). An address refused as no address of this network (`error` without scripthash) is not tried
   * again; it stays visible as an error.
   */
  probationAddresses(limit: number): Promise<ProbationAddress[]> {
    return this.db.query<ProbationAddress>(
      `WITH "probation" AS (
         SELECT w."address", w."scripthash", w."status", w."electrum_status", w."descriptor_id", w."synced_at",
           w."failed_attempts", w."first_requested_at"
         FROM "btc_watched_address" w
         WHERE w."blockchain" = $1 AND NOT (${CONFIRMED_ROW('w')}) AND NOT (w."status" = 'error' AND w."scripthash" IS NULL)
           AND (w."next_retry_at" IS NULL OR w."next_retry_at" <= now()) AND NOT ${refused('w')}
       ), "turns" AS (
         -- Turn, due time, and account of one and the same request: the address's earliest turn, the earlier due on a
         -- tie. A request is due at its time, or at its account's last read on probation if that was later.
         SELECT DISTINCT ON (t."address") t."address", t."turn", t."due", t."wallet_account_id"
         FROM (SELECT r."address", r."wallet_account_id", r."first_requested_at",
                 GREATEST(r."first_requested_at", a."taken_at") AS "due",
                 row_number() OVER (PARTITION BY r."wallet_account_id", p."failed_attempts"
                                    ORDER BY r."first_requested_at", r."address") AS "turn"
               FROM "btc_address_request" r JOIN "probation" p ON p."address" = r."address"
               LEFT JOIN "btc_probe_turn" a
                 ON a."blockchain" = r."blockchain" AND a."wallet_account_id" = r."wallet_account_id"
               WHERE r."blockchain" = $1 AND p."descriptor_id" IS NULL) t
         ORDER BY t."address", t."turn", t."due", t."first_requested_at", t."wallet_account_id"
       )
       SELECT p."address", p."scripthash", p."status", p."electrum_status" AS "electrumStatus",
         p."descriptor_id" AS "descriptorId", p."synced_at" AS "syncedAt", t."wallet_account_id" AS "turnAccountId"
       FROM "probation" p LEFT JOIN "turns" t ON t."address" = p."address"
       ORDER BY p."descriptor_id" IS NULL, p."failed_attempts", COALESCE(t."turn", 1),
         COALESCE(t."due", p."first_requested_at"), p."address"
       LIMIT $2`,
      [this.blockchain, limit],
    );
  }

  /**
   * The probe read an address on probation on this account's turn (whatever the result: synced, failed, timed out, or
   * refused): its next turns are due from now on (`probationAddresses`). Nothing for a derived address or one without a
   * request.
   */
  async takeTurn(walletAccountId: string | null): Promise<void> {
    if (walletAccountId === null) {
      return;
    }
    await this.db.query(
      `INSERT INTO "btc_probe_turn" ("blockchain", "wallet_account_id", "taken_at") VALUES ($1, $2, now())
       ON CONFLICT ("blockchain", "wallet_account_id") DO UPDATE SET "taken_at" = now()`,
      [this.blockchain, walletAccountId],
    );
  }

  async countAddresses(): Promise<number> {
    const [row] = await this.db.query<{ count: string }>(
      `SELECT count(*) AS "count" FROM "btc_watched_address" WHERE "blockchain" = $1`,
      [this.blockchain],
    );
    return Number(row.count);
  }

  /**
   * Addresses whose last sync or subscription failed (`error` with a scripthash): in quarantine until `next_retry_at`,
   * or back on probation until a probe reads them. A row that is no address of the network (no scripthash) is not one,
   * and neither is a requested address refused for its long history (it is not tried again).
   */
  async countFailing(): Promise<number> {
    const [row] = await this.db.query<{ count: string }>(
      `SELECT count(*) AS "count" FROM "btc_watched_address"
       WHERE "blockchain" = $1 AND "status" = 'error' AND "scripthash" IS NOT NULL AND NOT ${refused()}`,
      [this.blockchain],
    );
    return Number(row.count);
  }

  /**
   * Records a failed sync or subscription of the address with this scripthash and puts it into quarantine: it is not
   * watched or synced again before `next_retry_at`, which starts at `QUARANTINE_TIMEOUT_SECONDS` after a timeout and
   * at `QUARANTINE_MIN_SECONDS` otherwise, and doubles with every further failure up to `QUARANTINE_MAX_SECONDS`. A
   * successful sync ends the pause; the failures count until the server takes the address's subscription (`confirm`).
   */
  async quarantine(scripthash: string, error: unknown): Promise<void> {
    const first = error instanceof ElectrumTimeoutError ? QUARANTINE_TIMEOUT_SECONDS : QUARANTINE_MIN_SECONDS;
    await this.db.query(
      `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = $3,
         "failed_attempts" = "failed_attempts" + 1,
         "next_retry_at" = now() + make_interval(secs => LEAST($4 * power(2, LEAST("failed_attempts", 20)), $5))
       WHERE "blockchain" = $1 AND "scripthash" = $2`,
      [this.blockchain, scripthash, errorText(error), first, QUARANTINE_MAX_SECONDS],
    );
  }

  /**
   * Sends a confirmed address back to probation without counting a failure: its subscription failed among others,
   * so the failure may not be its own. The probe reads it alone and decides.
   */
  async demote(scripthash: string, error: unknown): Promise<void> {
    await this.db.query(
      `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = $3 WHERE "blockchain" = $1 AND "scripthash" = $2`,
      [this.blockchain, scripthash, errorText(error)],
    );
  }

  /** The server took the subscription of a synced address: its failures are over. */
  async confirm(scripthash: string): Promise<void> {
    await this.db.query(
      `UPDATE "btc_watched_address" SET "failed_attempts" = 0 WHERE "blockchain" = $1 AND "scripthash" = $2`,
      [this.blockchain, scripthash],
    );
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
   * address shows any more is marked dropped), and its status and balances; a quarantine pause ends. Each table is written
   * with one statement for all rows (the txids of a sync are distinct, and so are its outpoints).
   */
  async saveAddressSync(sync: AddressSync): Promise<void> {
    const { address } = sync;
    const transactions = sync.transactions;
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_hash", "block_time",
           "fee", "vsize", "status", "synced_at", "unconfirmed_parents")
         SELECT $1, t."txid", t."raw_hex", t."block_height", t."block_hash", t."block_time", t."fee", t."vsize",
           CASE WHEN t."block_height" IS NULL THEN 'mempool' ELSE 'confirmed' END, now(), t."unconfirmed_parents"
         FROM unnest($2::text[], $3::text[], $4::int[], $5::text[], $6::timestamptz[], $7::bigint[], $8::int[],
             $9::boolean[])
           AS t("txid", "raw_hex", "block_height", "block_hash", "block_time", "fee", "vsize", "unconfirmed_parents")
         ON CONFLICT ("blockchain", "txid") DO UPDATE SET "block_height" = EXCLUDED."block_height",
           "block_hash" = EXCLUDED."block_hash", "block_time" = EXCLUDED."block_time",
           "fee" = COALESCE(EXCLUDED."fee", "btc_transaction"."fee"), "status" = EXCLUDED."status", "synced_at" = now(),
           "unconfirmed_parents" = EXCLUDED."unconfirmed_parents"`,
        [
          this.blockchain,
          transactions.map((row) => row.txid),
          transactions.map((row) => row.rawHex),
          transactions.map((row) => row.blockHeight),
          transactions.map((row) => row.blockHash),
          transactions.map((row) => row.blockTime),
          transactions.map((row) => big(row.fee)),
          transactions.map((row) => row.vsize),
          transactions.map((row) => row.unconfirmedParents ?? null),
        ],
      );
      const current = sync.addressTransactions.map((row) => row.txid);
      const removed = await tx.query<{ txid: string }>(
        `DELETE FROM "btc_address_transaction"
         WHERE "blockchain" = $1 AND "address" = $2 AND NOT ("txid" = ANY($3::text[])) RETURNING "txid"`,
        [this.blockchain, address, current],
      );
      const flows = sync.addressTransactions;
      await tx.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
           "block_time")
         SELECT $1, $2, t."txid", t."received", t."sent", t."block_height", t."block_time"
         FROM unnest($3::text[], $4::bigint[], $5::bigint[], $6::int[], $7::timestamptz[])
           AS t("txid", "received", "sent", "block_height", "block_time")
         ON CONFLICT ("blockchain", "address", "txid") DO UPDATE SET "received" = EXCLUDED."received",
           "sent" = EXCLUDED."sent", "block_height" = EXCLUDED."block_height", "block_time" = EXCLUDED."block_time"`,
        [
          this.blockchain,
          address,
          current,
          flows.map((row) => big(row.received)),
          flows.map((row) => big(row.sent)),
          flows.map((row) => row.blockHeight),
          flows.map((row) => row.blockTime),
        ],
      );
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
      const utxos = sync.utxos;
      await tx.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height",
           "spent_by_txid", "synced_at")
         SELECT $1, t."txid", t."vout", $2, t."value", t."script", t."block_height", t."spent_by_txid", now()
         FROM unnest($3::text[], $4::int[], $5::bigint[], $6::text[], $7::int[], $8::text[])
           AS t("txid", "vout", "value", "script", "block_height", "spent_by_txid")
         ON CONFLICT ("blockchain", "txid", "vout") DO UPDATE SET "address" = EXCLUDED."address",
           "value" = EXCLUDED."value", "script" = EXCLUDED."script", "block_height" = EXCLUDED."block_height",
           "spent_by_txid" = EXCLUDED."spent_by_txid", "synced_at" = now()`,
        [
          this.blockchain,
          address,
          utxos.map((row) => row.txid),
          utxos.map((row) => row.vout),
          utxos.map((row) => big(row.value)),
          utxos.map((row) => row.script),
          utxos.map((row) => row.blockHeight),
          utxos.map((row) => row.spentByTxid),
        ],
      );
      await tx.query(
        `UPDATE "btc_watched_address" SET "electrum_status" = $3, "synced_at" = now(), "synced_tip_height" = $4,
           "confirmed_balance" = $5, "unconfirmed_balance" = $6, "status" = 'synced', "last_error" = NULL,
           "next_retry_at" = NULL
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
