import { INDEX_SECONDS, REQUESTED_MINUTES, REQUEST_OPEN } from '../../evm/evm-channels';
import type { Hex } from '../../evm/evm-hex';
import type { EvmNetworkId } from '../../evm/evm-networks';
import type { Queryable, SyncDatabase } from '../database';
import { hasInternalIndex } from './alchemy-provider';
import { ADJUST_AFTER_MS, EvmDifference, EvmMovement, EvmRegistry, EvmStoredTransaction, settle } from './evm-ledger';
import { lockHead, saveMovements } from './evm-ledger-store';
import type { EvmBlock } from './evm-provider';

/** An address that is due. */
export type EvmDueAddress = {
  address: Hex;
  /** Null before the first sync. */
  syncedHeight: number | null;
  /** Up to where the ledger explained every balance; null before the first sync. */
  explainedHeight: number | null;
  /** How many transactions it had sent up to `nonceHeight`; null before the first sync. */
  nonce: number | null;
  /** Up to this block every transaction it sent is known, or its nonce was compared. */
  nonceHeight: number | null;
  /** Its old history is read, also while its balances were not compared with it yet. */
  historyDone: boolean;
  /** The version of the registry its history was read with, as text; null before one is read. */
  historyAt: string | null;
  /** The index is asked at once for whatever the blocks do not explain: the user asked, or the history just ended. */
  indexDue: boolean;
  /**
   * For how many milliseconds the index may not be asked for a request yet, because it answered for this address less
   * than `INDEX_SECONDS` ago; 0 or absent when it may. The rest of the address is read all the same.
   */
  indexHeldMs?: number;
  /** Its last sync failed: it is read alone, so it cannot hold up others. */
  failed: boolean;
  /** Another one once its user has asked again, or its history was read again: see `saveLook`. */
  mark: string;
};

/** An address that may have changed since `syncedHeight`. */
export type EvmCandidate = {
  address: Hex;
  syncedHeight: number;
  native: bigint;
  /** As of the last sync. */
  nonce: number;
  /** Up to this block every transaction it sent is known, or its nonce was compared. */
  nonceHeight: number;
  /** Its user asked, and no run has answered that yet. */
  asked: boolean;
  /**
   * Its history is not complete. The nonce may be one the address job could not explain yet, and it compares it again at
   * the end; a new transaction makes the address due as ever.
   */
  isOpen: boolean;
};

/** Everything read of one address at one block, stored as a whole. */
export type EvmSnapshot = {
  address: Hex;
  /** `historyAt` of the address when the read began: a history that ended since is not compared with this snapshot. */
  historyAt: string | null;
  nonce: number;
  /** By registry id; null for a token that could not be read, which keeps what is stored. */
  balances: ReadonlyMap<string, bigint | null>;
  transactions: readonly EvmStoredTransaction[];
  movements: readonly EvmMovement[];
  /** Transactions no node knows anymore. */
  gone: readonly Hex[];
  /** A transaction of the address is still in no block. */
  waiting: boolean;
  /** The run could not ask for all transactions that are in no block: the next one asks for more of them. */
  hasMoreLost: boolean;
  /**
   * Whether the index has answered what the blocks do not explain. `pending`: a look at it opens once this is stored,
   * and `saveLook` stores how it ended. `held`: it answered for this address less than `INDEX_SECONDS` ago, so no look
   * opens for the request now and the address is due again, for the index, at the moment that time is over.
   */
  index: 'notAsked' | 'asked' | 'pending' | 'held';
  /**
   * Milliseconds since the last look at the index for an open native difference, `Infinity` when none is known; absent
   * when it was in this run.
   */
  lookedAgo?: number;
  /**
   * How many transactions more the nonce counts since the stored one, or since `sentUpTo`, than are known: while there
   * is one, `nonce` is not stored.
   */
  lacksSent: number;
  /** Up to where everything the nonce counts is known all the same: it is stored then. Absent: up to the stored one. */
  sentUpTo?: { nonce: number; height: number };
  /** What happened since the last sync was too much for one run, or not all of it could be read: the history job does. */
  toHistory: boolean;
};

/** `gap`: blocks after data that is known already, as after a stop. `old`: everything from the first block on. */
export type EvmHistoryKind = 'gap' | 'old';

/** An old history that is read. */
export type EvmHistoryScan = {
  /** The highest block that is still to read. */
  to: number;
  /** The lowest one: 0, or after a gap the last block before it that is known. */
  from: number;
  /** The first scan of the address: native transfers as well. Later ones read new tokens alone. */
  first: boolean;
  contracts: readonly Hex[];
  /** The version of the registry it reads. */
  version: string;
};

/** How far below the block of an old history the index is asked once more at its end: it can lag behind the head. */
export const INDEX_LAG_BLOCKS = 500;
/** An index entry can appear late, so a range that was read before is read again this far. */
export const OVERLAP_BLOCKS = 50;
/** After how long the next head reads an address with a transaction that waits for a block again. */
const RETRY_SECONDS = 120;
/** A native difference is young in its first minute: the index has most transfers a few seconds after their block. */
const YOUNG_MS = 60_000;
const YOUNG_LOOK_MS = 2_000;
/** The longest time between two looks at the index for the same open difference; later heads start them. */
export const LOOK_MS = 120_000;
/** An address is due again after this time when nobody stored how its look ended, as after a restart. */
const PENDING_SECONDS = LOOK_MS / 1_000;
/** The longest pause of an address that keeps failing while its user does not ask for it. */
const MAX_PAUSE_SECONDS = 300;
/** New addresses of one statement. */
export const NEW_ADDRESSES = 1_000;

/**
 * These addresses of the network `$1`, locked one after the other in the order of their text. Everybody who writes several
 * of them in a transaction takes them in this order, also the roll-back of a reorg (`rollBackAccounts`), so no two wait for
 * each other.
 */
const IN_ORDER = (where: string, limit = '') => `"network_id" = $1 AND "address" IN (
  SELECT e."address" FROM "evm_address" e WHERE e."network_id" = $1 AND ${where} ORDER BY e."address" ${limit} FOR UPDATE
)`;

/** The wallet of the address is open or was so lately. */
const REQUESTED = (address: string) => `EXISTS (
  SELECT 1 FROM "evm_account_address" a WHERE a."address" = ${address}
    AND a."last_requested_at" > now() - make_interval(mins => ${REQUESTED_MINUTES})
)`;

/** An account still has the address; the chain data of a deleted one is asked for no more. */
const HAS_ACCOUNT = `EXISTS (SELECT 1 FROM "evm_account_address" a WHERE a."address" = e."address")`;

/**
 * The history job has read everything, and the address job has not compared the balances and the nonce with it yet. Only
 * that comparison sets `history_done_at`, so the history is never called complete before what it lacks is stored.
 */
const IS_READ = `("history_height" = 0 AND "history_scan_at" IS NULL AND "history_registry_at" IS NOT NULL)`;

/** The request that was taken up last, and the registry of the history that was read last. */
const MARK = `concat_ws('|', coalesce("asked_at"::text, '-'), "history_registry_at"::text)`;
/** From when the index may be asked for a request of the address again. */
const INDEX_FREE_AT = `("index_asked_at" + make_interval(secs => ${INDEX_SECONDS}))`;
/**
 * The look at the index a request asked for has to wait: the index has not answered since the request was taken up, and
 * its last answer for the address is younger than `INDEX_SECONDS`. What the sync service asks by itself, as for a
 * payment the index lacks, comes after an answer and has its own pauses.
 */
const INDEX_HELD = `(NOT "index_answered" AND coalesce(${INDEX_FREE_AT} > now(), false))`;

/** The scan a turn of the history job goes on with; none anymore once `BEGIN_HISTORY` or another process changed it. */
const OF_SCAN = `"network_id" = $1 AND "address" = $2 AND "history_height" = $3 AND coalesce("history_from", 0) = $4
  AND ("history_registry_at" IS NULL) = $5 AND "history_scan_at" = $6::timestamptz`;
const scanParams = (network: EvmNetworkId, address: Hex, { to, from, first, version }: EvmHistoryScan) => [
  network,
  address,
  to,
  from,
  first,
  version,
];

/** Seconds before the next attempt after so many in a row that failed: 0, 1, 3, 7, 15 and so on. */
const pauseAfter = (attempts: string) => `least(${MAX_PAUSE_SECONDS}, 2 ^ least("${attempts}", 12) - 1)`;

const numberOrNull = (value: string | null): number | null => (value === null ? null : Number(value));

/**
 * Milliseconds until the index may be looked at for a native difference first seen at `since`, `lookedAgo` after the last
 * look; not above 0 when it may now. Where the index names no internal transfer, the only look is the one an adjustment
 * needs: it can still find another transfer the index had too late.
 */
export function waitForLook(network: EvmNetworkId, head: EvmBlock, since: Date, lookedAgo: number): number {
  const age = head.time.getTime() - since.getTime();
  return hasInternalIndex(network)
    ? (age < YOUNG_MS ? YOUNG_LOOK_MS : LOOK_MS) - lookedAgo
    : Math.max(ADJUST_AFTER_MS - age, LOOK_MS - lookedAgo);
}

/** The account data of the EVM networks (docs/evm-foundation.md, sections 6 to 8). */
export class EvmAccountStore {
  constructor(private readonly db: Pick<SyncDatabase, 'query' | 'transaction'>) {}

  /** The newest stored block; everything of a run is read of the chain it is on. */
  async head(network: EvmNetworkId): Promise<EvmBlock | null> {
    const [row] = await this.db.query<{ height: string; hash: Hex; block_time: Date }>(
      `SELECT "height", "hash", "block_time" FROM "evm_chain_head" WHERE "network_id" = $1`,
      [network],
    );
    return row ? { height: Number(row.height), hash: row.hash, time: row.block_time } : null;
  }

  async registry(network: EvmNetworkId): Promise<EvmRegistry> {
    // The newest of both times: `changed_at` is cut to milliseconds, `created_at` is not.
    const rows = await this.db.query<{ id: string; contract: Hex | null; version: string }>(
      `SELECT "id", lower("contract_address") AS "contract",
         greatest((SELECT "changed_at" FROM "wallet_registry_state"),
           (SELECT max("created_at") FROM "wallet_asset"))::text AS "version"
       FROM "wallet_asset" WHERE "network_id" = $1`,
      [network],
    );
    const native = rows.find(({ contract }) => contract === null);
    if (!native) {
      throw new Error(`${network}: the registry has no native coin`);
    }
    const tokens = rows.filter(({ contract }) => contract !== null).map(({ id, contract }) => [contract, id] as const);
    return { native: native.id, tokens: new Map(tokens), version: native.version };
  }

  /** Takes up addresses of accounts this network does not know yet, at most `NEW_ADDRESSES`; they are due at once. */
  async register(network: EvmNetworkId): Promise<Hex[]> {
    const added = await this.db.query<{ address: Hex }>(
      `INSERT INTO "evm_address" ("network_id", "address", "due_at")
       SELECT DISTINCT $1::text, a."address", now() FROM "evm_account_address" a
       WHERE NOT EXISTS (
         SELECT 1 FROM "evm_address" e WHERE e."network_id" = $1::text AND e."address" = a."address"
       ) LIMIT ${NEW_ADDRESSES}
       ON CONFLICT DO NOTHING RETURNING "address"`,
      [network],
    );
    return added.map(({ address }) => address);
  }

  /**
   * Takes up what the users asked for before the provider was last asked for its newest block, each request once and
   * at once, and answers their addresses; a later request waits for the next such head, which it wakes the head job for.
   * The index may be asked for them without the pause of an open difference, at most once in `INDEX_SECONDS` for an
   * address however many accounts hold it (`INDEX_HELD`): the look of a request within them waits until they are over,
   * the comparison with the chain does not. One that failed, lacks a token balance, has an open difference or was
   * compared at this head already is due at once, the pause of its failures over; for the others `changes` says whether
   * there is something to read. A request is answered once its address is compared up to that head: the database
   * derives `comparing` from it and tells the accounts of the end.
   */
  async takeRequests(network: EvmNetworkId): Promise<Hex[]> {
    const rows = await this.db.query<{ address: Hex }>(
      `WITH a AS MATERIALIZED (
         SELECT e."address", r."height", r."asked_at" FROM "evm_address" e JOIN (
           SELECT a."address", h."height", max(a."asked_at") AS "asked_at" FROM "evm_chain_head" h
           JOIN "evm_account_address" a ON a."asked_at" <= h."checked_at"
             AND a."asked_at" > now() - make_interval(mins => ${REQUESTED_MINUTES})
           WHERE h."network_id" = $1 GROUP BY a."address", h."height"
         ) r ON r."address" = e."address"
         WHERE e."network_id" = $1 AND (e."asked_at" IS NULL OR e."asked_at" < r."asked_at")
         ORDER BY e."address" FOR UPDATE OF e
       )
       UPDATE "evm_address" e SET "asked_at" = a."asked_at", "asked_height" = a."height", "index_due" = true,
         "index_answered" = false, "failed_attempts" = least(e."failed_attempts", 1),
         "incomplete_reads" = least(e."incomplete_reads", 1),
         "due_at" = CASE WHEN e."failed_attempts" > 0 OR e."incomplete_reads" > 0 OR e."synced_height" >= a."height"
           OR EXISTS (
             SELECT 1 FROM "evm_balance" b
             WHERE b."network_id" = e."network_id" AND b."address" = e."address" AND b."unexplained" IS NOT NULL
           ) THEN now() ELSE e."due_at" END
       FROM a WHERE e."network_id" = $1 AND e."address" = a."address" AND ${REQUEST_OPEN}
       RETURNING e."address"`,
      [network],
    );
    return rows.map(({ address }) => address);
  }

  /** The addresses of those of the accounts that have one. */
  async addressesOf(accountIds: readonly string[]): Promise<Map<string, Hex>> {
    const rows = await this.db.query<{ account: string; address: Hex }>(
      `SELECT "wallet_account_id" AS "account", "address" FROM "evm_account_address"
       WHERE "wallet_account_id" = ANY($1::uuid[])`,
      [accountIds],
    );
    return new Map(rows.map(({ account, address }) => [account, address]));
  }

  /** Has these addresses read again, the pause of their failures over. One that is not taken up yet is due then. */
  async makeDue(network: EvmNetworkId, addresses: readonly Hex[]): Promise<void> {
    await this.db.query(
      `UPDATE "evm_address" SET "due_at" = now() WHERE ${IN_ORDER('e."address" = ANY($2::text[])')}`,
      [network, addresses],
    );
  }

  /**
   * Due addresses that were not read at this height yet, or whose user asked since, the longest waiting ones first,
   * without those of `except`.
   */
  async due(network: EvmNetworkId, height: number, limit: number, except: readonly Hex[]): Promise<EvmDueAddress[]> {
    const rows = await this.db.query<{
      address: Hex;
      synced_height: string | null;
      explained_height: string | null;
      nonce: string | null;
      nonce_height: string | null;
      history_done: boolean;
      history_at: string | null;
      index_due: boolean;
      index_held_ms: string;
      failed: boolean;
      mark: string;
    }>(
      `SELECT "address", "synced_height", "explained_height", "nonce", "nonce_height",
         "history_done_at" IS NOT NULL OR ${IS_READ} AS "history_done", "history_registry_at"::text AS "history_at",
         "index_due", "failed_attempts" > 0 AS "failed",
         CASE WHEN ${INDEX_HELD} THEN ceil(extract(epoch FROM ${INDEX_FREE_AT} - now()) * 1000) ELSE 0 END
           AS "index_held_ms",
         ${MARK} AS "mark"
       FROM "evm_address" e
       WHERE "network_id" = $1 AND "due_at" <= now()
         AND ("synced_height" IS NULL OR "synced_height" < $2 OR ("index_due" AND "synced_height" = $2))
         AND "address" <> ALL($4) AND ${HAS_ACCOUNT}
       ORDER BY "due_at" LIMIT $3`,
      [network, height, limit, except],
    );
    return rows.map((row) => ({
      address: row.address,
      syncedHeight: numberOrNull(row.synced_height),
      explainedHeight: numberOrNull(row.explained_height),
      nonce: numberOrNull(row.nonce),
      nonceHeight: numberOrNull(row.nonce_height),
      historyDone: row.history_done,
      historyAt: row.history_at,
      indexDue: row.index_due,
      indexHeldMs: Number(row.index_held_ms),
      failed: row.failed,
      mark: row.mark,
    }));
  }

  /** The sum of the movements of each asset. */
  ledger(network: EvmNetworkId, address: Hex): Promise<ReadonlyMap<string, bigint>> {
    return ledgerOf(this.db, network, address);
  }

  /** What the last sync left open of this balance, and since when; null when the ledger explained it. */
  async unexplained(
    network: EvmNetworkId,
    address: Hex,
    asset: string,
  ): Promise<Pick<EvmDifference, 'amount' | 'since'> | null> {
    const [row] = await this.db.query<{ amount: string; since: Date }>(
      `SELECT "unexplained"::text AS "amount", "unexplained_since" AS "since" FROM "evm_balance"
       WHERE "network_id" = $1 AND "address" = $2 AND "asset_id" = $3 AND "unexplained" IS NOT NULL`,
      [network, address, asset],
    );
    return row ? { amount: BigInt(row.amount), since: row.since } : null;
  }

  /** Those of the transactions that are stored in a block. */
  async transactions(network: EvmNetworkId, hashes: readonly Hex[]): Promise<EvmStoredTransaction[]> {
    const rows = await this.db.query<{
      hash: Hex;
      height: string;
      block_time: Date;
      from: Hex;
      to: Hex | null;
      success: boolean;
      fee: string;
      l1_fee: string;
      fee_known: boolean;
    }>(
      `SELECT "hash", "height", "block_time", "from", "to", "success", "fee"::text AS "fee", "l1_fee"::text AS "l1_fee",
         "fee_known"
       FROM "evm_transaction" WHERE "network_id" = $1 AND "hash" = ANY($2) AND "height" IS NOT NULL`,
      [network, hashes],
    );
    return rows.map((row) => ({
      hash: row.hash,
      height: Number(row.height),
      time: row.block_time,
      from: row.from,
      to: row.to,
      success: row.success,
      fee: BigInt(row.fee),
      l1Fee: BigInt(row.l1_fee),
      feeKnown: row.fee_known,
    }));
  }

  /** The stored transactions the address sent above this height. */
  async sentAbove(network: EvmNetworkId, address: Hex, above: number): Promise<{ hash: Hex; height: number }[]> {
    const rows = await this.db.query<{ hash: Hex; height: string }>(
      `SELECT "hash", "height" FROM "evm_transaction" WHERE "network_id" = $1 AND "from" = $2 AND "height" > $3`,
      [network, address, above],
    );
    return rows.map(({ hash, height }) => ({ hash, height: Number(height) }));
  }

  /**
   * At most this many of the transactions a reorg took out of their block: those the address paid, and those that moved
   * something of it. In any order, so those that wait for long do not keep the others back; `more` when there are more.
   */
  async withoutBlock(network: EvmNetworkId, address: Hex, limit: number): Promise<{ hashes: Hex[]; more: boolean }> {
    const rows = await this.db.query<{ hash: Hex }>(
      `SELECT "hash" FROM "evm_transaction" WHERE "network_id" = $1 AND "height" IS NULL
         AND ("from" = $2 OR "moved" @> ARRAY[$2]::text[]) ORDER BY random() LIMIT $3`,
      [network, address, limit + 1],
    );
    return { hashes: rows.slice(0, limit).map(({ hash }) => hash), more: rows.length > limit };
  }

  /** Stores the snapshots read at this block in one transaction; false, and nothing stored, when a reorg removed it. */
  async saveSnapshots(
    network: EvmNetworkId,
    head: EvmBlock,
    registry: EvmRegistry,
    snapshots: readonly EvmSnapshot[],
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, network, head))) {
        return false;
      }
      // The order of `IN_ORDER`: each locks its address, and all of them are held until the end.
      for (const snapshot of [...snapshots].sort((one, other) => (one.address < other.address ? -1 : 1))) {
        await saveSnapshot(tx, network, head, registry, snapshot);
      }
      return true;
    });
  }

  /**
   * Stores what a look at the index found after the comparison of this block was stored, and how it ended, in one
   * transaction. What it found is true in any case; how it ended holds only for the newest comparison, and not when the
   * user asked again or the history began again since: then the next comparison decides, which is due at once unless it
   * `hasNewer` look already. False, and nothing stored, when a reorg removed the block.
   */
  async saveLook(
    network: EvmNetworkId,
    head: EvmBlock,
    registry: EvmRegistry,
    { address, mark }: Pick<EvmDueAddress, 'address' | 'mark'>,
    snapshot: EvmSnapshot,
    hasNewer: boolean,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, network, head))) {
        return false;
      }
      const [state] = await tx.query<AddressState & { mark: string }>(
        `SELECT "explained_height", "nonce_height", "history_done_at" IS NOT NULL OR ${IS_READ} AS "history_done",
           "history_registry_at"::text AS "history_at", ${MARK} AS "mark"
         FROM "evm_address" WHERE "network_id" = $1 AND "address" = $2 FOR UPDATE`,
        [network, address],
      );
      // Read after the lock. Every comparison writes the native balance with its block.
      const [native] = await tx.query<{ height: string }>(
        `SELECT "height" FROM "evm_balance" WHERE "network_id" = $1 AND "address" = $2 AND "asset_id" = $3`,
        [network, address, registry.native],
      );
      await saveMovements(tx, network, address, snapshot.transactions, snapshot.movements);
      if (state.history_done && state.mark === mark && Number(native.height) === head.height) {
        await saveComparison(tx, network, head, registry, snapshot, state, true);
      } else if (!hasNewer) {
        await tx.query(
          `UPDATE "evm_address" SET "due_at" = least("due_at", now()) WHERE "network_id" = $1 AND "address" = $2`,
          [network, address],
        );
      }
      return true;
    });
  }

  /**
   * Notes a failure of one address. The next head reads it again: after the first failure in a row the very next one,
   * then the first one after a pause of 1, 3, 7, 15 s and so on, at most 5 min. The pause starts nothing, it only bounds
   * what an address that keeps failing takes from the budget. A request of the user ends it (`takeRequests`).
   */
  async fail(network: EvmNetworkId, address: Hex, message: string): Promise<void> {
    await this.db.query(
      `UPDATE "evm_address" SET "last_error" = left($3, 500), "failed_attempts" = "failed_attempts" + 1,
         "due_at" = now() + make_interval(secs => ${pauseAfter('failed_attempts')})
       WHERE "network_id" = $1 AND "address" = $2`,
      [network, address, message],
    );
  }

  /** Those of the addresses the network keeps. */
  async watched(network: EvmNetworkId, addresses: readonly Hex[]): Promise<Hex[]> {
    const rows = await this.db.query<{ address: Hex }>(
      `SELECT "address" FROM "evm_address" WHERE "network_id" = $1 AND "address" = ANY($2)`,
      [network, addresses],
    );
    return rows.map(({ address }) => address);
  }

  /**
   * The addresses sent something in the blocks of these heights: each one that is not known up to its block is due.
   * Whether any became so. One that fails keeps its pause; its next read covers the block. One whose history is open
   * keeps an old `nonce_height` on purpose, so what counts is up to where it was read.
   */
  async markSent(network: EvmNetworkId, sent: ReadonlyMap<Hex, number>): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE "evm_address" SET "due_at" = now() WHERE ${IN_ORDER(
        `e."address" = ANY($2::text[]) AND EXISTS (
           SELECT 1 FROM unnest($2::text[], $3::bigint[]) AS s("address", "height")
           WHERE s."address" = e."address" AND s."height" >
             greatest(e."nonce_height", CASE WHEN e."history_done_at" IS NULL THEN e."synced_height" END)
         ) AND e."failed_attempts" = 0 AND (e."due_at" IS NULL OR e."due_at" > now())`,
      )} RETURNING 1`,
      [network, [...sent.keys()], [...sent.values()]],
    );
    return rows.length > 0;
  }

  /**
   * Addresses that are known up to a block below this height, the oldest first: those requested lately, or all. An
   * address that is due is read anyway, and one that failed alone.
   */
  async candidates(
    network: EvmNetworkId,
    height: number,
    nativeAsset: string,
    options: { all: boolean; limit: number },
  ): Promise<EvmCandidate[]> {
    // The addresses first: only for those of this batch is the balance looked up.
    const rows = await this.db.query<{
      address: Hex;
      synced_height: string;
      native: string;
      nonce: string;
      nonce_height: string;
      index_due: boolean;
      is_open: boolean;
    }>(
      `WITH oldest AS MATERIALIZED (
         SELECT e."address", e."synced_height", e."nonce", e."nonce_height", e."index_due",
           e."history_done_at" IS NULL AS "is_open"
         FROM "evm_address" e
         WHERE e."network_id" = $1 AND e."synced_height" < $2 AND e."failed_attempts" = 0
           AND (e."due_at" IS NULL OR e."due_at" > now())
           AND EXISTS (
             SELECT 1 FROM "evm_account_address" a WHERE a."address" = e."address"
               AND ($4 OR a."last_requested_at" > now() - make_interval(mins => ${REQUESTED_MINUTES}))
           )
         ORDER BY e."synced_height" LIMIT $5
       )
       SELECT o.*, b."amount"::text AS "native" FROM oldest o
       JOIN "evm_balance" b ON b."network_id" = $1 AND b."address" = o."address" AND b."asset_id" = $3`,
      [network, height, nativeAsset, options.all, options.limit],
    );
    return rows.map((row) => ({
      address: row.address,
      syncedHeight: Number(row.synced_height),
      native: BigInt(row.native),
      nonce: Number(row.nonce),
      nonceHeight: Number(row.nonce_height),
      asked: row.index_due,
      isOpen: row.is_open,
    }));
  }

  /**
   * The result of `changes` at this block: the changed addresses are due, the others known up to it, those of `sent`
   * also with everything they sent. A request of the user is answered for the unchanged ones, unless something of them is
   * still due or unexplained, or their history is open. False, and nothing stored, when a reorg removed the block.
   */
  async saveChecked(
    network: EvmNetworkId,
    head: EvmBlock,
    result: { changed: readonly Hex[]; unchanged: readonly Hex[]; sent: readonly Hex[] },
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, network, head))) {
        return false;
      }
      await tx.query(
        `SELECT 1 FROM "evm_address" WHERE "network_id" = $1 AND "address" = ANY($2) ORDER BY "address" FOR UPDATE`,
        [network, [...result.changed, ...result.unchanged]],
      );
      await tx.query(
        `UPDATE "evm_address" SET "due_at" = least("due_at", now()) WHERE "network_id" = $1 AND "address" = ANY($2)`,
        [network, result.changed],
      );
      await tx.query(
        `UPDATE "evm_address" e SET "synced_height" = $3, "synced_at" = now(),
           "nonce_height" = CASE WHEN "address" = ANY($4) THEN $3 ELSE "nonce_height" END,
           "index_due" = "index_due"
             AND ("history_done_at" IS NULL OR coalesce("due_at" <= now(), false) OR ${INDEX_HELD} OR EXISTS (
               SELECT 1 FROM "evm_balance" b
               WHERE b."network_id" = e."network_id" AND b."address" = e."address" AND b."unexplained" IS NOT NULL
             ))
         WHERE "network_id" = $1 AND "address" = ANY($2) AND "synced_height" < $3`,
        [network, result.unchanged, head.height, result.sent],
      );
      return true;
    });
  }

  /** Opens the history again where the registry has tokens it did not read. */
  async reopenHistories(network: EvmNetworkId, limit: number): Promise<void> {
    await this.db.query(
      `UPDATE "evm_address" SET "history_done_at" = NULL, "history_height" = "synced_height"
       WHERE ${IN_ORDER(
         `e."history_done_at" IS NOT NULL AND e."history_registry_at" < (
           SELECT max("created_at") FROM "wallet_asset" WHERE "network_id" = $1 AND "type" = 'token'
         )`,
         'LIMIT $2',
       )}`,
      [network, limit],
    );
  }

  /** The next address after this one, in the order of the text, whose history of this kind is not read. */
  async nextHistory(network: EvmNetworkId, after: string, kind: EvmHistoryKind): Promise<Hex | null> {
    const [row] = await this.db.query<{ address: Hex }>(
      `SELECT "address" FROM "evm_address" e
       WHERE "network_id" = $1 AND "history_done_at" IS NULL AND "synced_height" IS NOT NULL AND "address" > $2
         AND (coalesce("history_from", 0) > 0) = $3 AND ${IS_READ} IS NOT TRUE AND ${HAS_ACCOUNT}
       ORDER BY "address" LIMIT 1`,
      [network, after, kind === 'gap'],
    );
    return row?.address ?? null;
  }

  /** Begins or goes on with the history of an address. The registry a scan began with holds for all of it. */
  async openHistory(network: EvmNetworkId, address: Hex, registry: EvmRegistry): Promise<EvmHistoryScan> {
    const [row] = await this.db.query<{
      to: string;
      from: string;
      first: boolean;
      contracts: Hex[] | null;
      version: string;
    }>(
      `WITH scan AS (
         UPDATE "evm_address" SET "history_scan_at" = coalesce("history_scan_at", $3::timestamptz),
           "history_height" = coalesce("history_height", "synced_height")
         WHERE "network_id" = $1 AND "address" = $2
         RETURNING "history_height", "history_from", "history_scan_at", "history_registry_at"
       )
       SELECT scan."history_height" AS "to", coalesce(scan."history_from", 0) AS "from", scan."history_registry_at" IS NULL AS "first",
         scan."history_scan_at"::text AS "version",
         (SELECT array_agg(lower(w."contract_address")) FROM "wallet_asset" w
          WHERE w."network_id" = $1 AND w."type" = 'token' AND w."created_at" <= scan."history_scan_at"
            AND w."created_at" > coalesce(scan."history_registry_at", '-infinity')) AS "contracts"
       FROM scan`,
      [network, address, registry.version],
    );
    const { first, version } = row;
    return { to: Number(row.to), from: Number(row.from), first, contracts: row.contracts ?? [], version };
  }

  /** Stores part of the old history; false, and nothing stored, when a reorg removed this block. */
  async saveHistory(
    network: EvmNetworkId,
    address: Hex,
    head: EvmBlock,
    part: { transactions: readonly EvmStoredTransaction[]; movements: readonly EvmMovement[] },
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, network, head))) {
        return false;
      }
      await saveMovements(tx, network, address, part.transactions, part.movements);
      return true;
    });
  }

  /** Everything of this scan from this block on is stored. False, and nothing changed, when it is not the scan anymore. */
  async historyReached(network: EvmNetworkId, address: Hex, scan: EvmHistoryScan, height: number): Promise<boolean> {
    const rows = await this.db.query(`UPDATE "evm_address" SET "history_height" = $7 WHERE ${OF_SCAN} RETURNING 1`, [
      ...scanParams(network, address, scan),
      height,
    ]);
    return rows.length > 0;
  }

  /**
   * Everything of this scan is stored. The address is due, so its balances and its nonce are compared with the ledger,
   * and the index is asked once more where they differ: that ends the load, whose newest blocks the index may not have
   * had yet. False, and nothing changed, when it is not the scan anymore.
   */
  async finishHistory(network: EvmNetworkId, address: Hex, scan: EvmHistoryScan): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE "evm_address" SET "history_height" = 0, "history_from" = NULL, "history_registry_at" = "history_scan_at",
         "history_scan_at" = NULL, "due_at" = now(), "index_due" = true
       WHERE ${OF_SCAN} RETURNING 1`,
      scanParams(network, address, scan),
    );
    return rows.length > 0;
  }
}

type AddressState = {
  explained_height: string | null;
  nonce_height: string | null;
  history_done: boolean;
  history_at: string | null;
};

async function ledgerOf(
  db: Queryable | Pick<SyncDatabase, 'query'>,
  network: EvmNetworkId,
  address: Hex,
): Promise<Map<string, bigint>> {
  const rows = await db.query<{ asset_id: string; amount: string }>(
    `SELECT "asset_id", sum("amount")::text AS "amount" FROM "evm_transfer"
     WHERE "network_id" = $1 AND "address" = $2 GROUP BY "asset_id"`,
    [network, address],
  );
  return new Map(rows.map((row) => [row.asset_id, BigInt(row.amount)]));
}

async function saveSnapshot(
  tx: Queryable,
  network: EvmNetworkId,
  head: EvmBlock,
  registry: EvmRegistry,
  snapshot: EvmSnapshot,
): Promise<void> {
  const { address } = snapshot;
  const [state] = await tx.query<AddressState>(
    `SELECT "explained_height", "nonce_height", "history_done_at" IS NOT NULL OR ${IS_READ} AS "history_done",
       "history_registry_at"::text AS "history_at"
     FROM "evm_address"
     WHERE "network_id" = $1 AND "address" = $2 AND ("synced_height" IS NULL OR "synced_height" <= $3) FOR UPDATE`,
    [network, address, head.height],
  );
  if (!state) {
    // Another process has read it at a later block.
    return;
  }
  await saveMovements(tx, network, address, snapshot.transactions, snapshot.movements);
  await tx.query(`DELETE FROM "evm_transaction" WHERE "network_id" = $1 AND "hash" = ANY($2) AND "height" IS NULL`, [
    network,
    snapshot.gone,
  ]);
  await saveComparison(tx, network, head, registry, snapshot, state, false);
}

/**
 * Compares what was read with the ledger and stores what is open of it. `isLook`: the same comparison once more, now that
 * its look at the index has ended. It has read nothing newer, so it takes nothing back that was stored since.
 */
async function saveComparison(
  tx: Queryable,
  network: EvmNetworkId,
  head: EvmBlock,
  registry: EvmRegistry,
  snapshot: EvmSnapshot,
  state: AddressState,
  isLook: boolean,
): Promise<void> {
  const { address, balances } = snapshot;
  // While the history is not complete, the ledger cannot explain a balance.
  // A token whose contract did not answer keeps its old balance, so the address is read again until it does: by itself
  // while the wallet is open, else when it opens. A token that is broken for good costs nothing for closed wallets.
  const lacksToken = [...balances.values()].includes(null);
  // The history job ended while this was read: the comparison it left due, with the look at the index, is still to come.
  const isOutdated = state.history_done && !snapshot.toHistory && state.history_at !== snapshot.historyAt;
  const isRead = state.history_done && !snapshot.toHistory && !isOutdated;
  const open = isRead ? await settleBalances(tx, network, head, snapshot) : new Map<string, EvmDifference>();
  await saveBalances(tx, network, head, registry, balances, address, open);
  // The index never names a transaction that reverted. It costs a fee, so it is the one when that has become an
  // adjustment, after the time the index may lag behind. One adjustment stands for one transaction: what is missing beside
  // it stays open. What came in, and a difference from before the first block that can hold the transaction, says nothing
  // of it.
  const sentUpTo = snapshot.sentUpTo?.height ?? Number(state.nonce_height);
  const adjusted =
    isRead && snapshot.lacksSent > 0 ? await paidAdjustments(tx, network, address, registry.native, sentUpTo) : 0;
  const lacksSent = snapshot.lacksSent > adjusted;
  const isPending = snapshot.index === 'pending';
  // The index is still to be asked, at the moment it may be asked for this address again.
  const isHeld = snapshot.index === 'held';
  // The index was asked and does not have all of them yet: it is asked again, as for a token that did not answer.
  const isLagging = isRead && lacksSent && !isPending && !isHeld;
  const isIncomplete = lacksToken || isLagging;
  let explainedHeight = numberOrNull(state.explained_height);
  if (explainedHeight === null || snapshot.toHistory) {
    // The history that begins now is read up to this block; what came since is asked for once more at its end.
    explainedHeight = Math.max(0, head.height - INDEX_LAG_BLOCKS);
  } else if (isRead && open.size === 0 && !isIncomplete && !lacksSent) {
    explainedHeight = head.height;
  }
  // The index can lag behind the head and tells nobody when it has caught up, so an open native difference is looked at
  // again: the first head after the pause starts it. What is open of a token waits for the next request of the user, and
  // a payment that is missing has the growing pause below.
  const native = isLagging ? undefined : open.get(registry.native);
  const lookSeconds =
    native && Math.max(0, Math.ceil(waitForLook(network, head, native.since, snapshot.lookedAgo ?? 0) / 1_000));
  const pauseSeconds = snapshot.hasMoreLost ? 0 : (lookSeconds ?? (snapshot.waiting ? RETRY_SECONDS : null));
  // The comparison the history job left due comes at once, whatever else this one found.
  const retrySeconds = isOutdated ? 0 : isPending ? PENDING_SECONDS : pauseSeconds;
  const history = snapshot.toHistory
    ? BEGIN_HISTORY
    : isRead && lacksSent
      ? `, "history_done_at" = NULL`
      : isRead && !isPending
        ? `, "history_done_at" = coalesce("history_done_at", now())`
        : '';
  // The same head has nothing new to say, so the index has a second at least before it is asked again.
  const pause = `greatest($9::integer, ${pauseAfter('incomplete_reads')})`;
  // While a look is open, what it will decide keeps its value. What became due or failed during the look stays so.
  // `nonce` waits until everything that used one is known. `chain_nonce` is what the chain says, for the payments: also a
  // nonce nothing explains is news for the one that has it (`NONCE_NEWS` of `evm-payment-store.ts`).
  await tx.query(
    `UPDATE "evm_address" SET "nonce" = CASE WHEN $10 THEN coalesce($11::bigint, "nonce") ELSE $3 END,
       "nonce_height" = CASE WHEN $10 THEN coalesce($12::bigint, "nonce_height") ELSE greatest("nonce_height", $4) END,
       "chain_nonce" = CASE WHEN "chain_nonce_height" > $4 THEN "chain_nonce" ELSE $3 END,
       "chain_nonce_height" = greatest("chain_nonce_height", $4),
       "synced_height" = greatest("synced_height", $4), "synced_at" = CASE WHEN $13::boolean THEN "synced_at" ELSE now() END,
       "explained_height" = $5,
       "due_at" = CASE WHEN $13::boolean AND ("failed_attempts" > 0 OR "due_at" <= clock_timestamp()) THEN "due_at"
         WHEN $16::boolean THEN greatest(now(), ${INDEX_FREE_AT})
         ELSE now() + make_interval(
           secs => least($6::integer, CASE WHEN $8 AND ${REQUESTED('$2')} AND NOT $14::boolean THEN ${pause} END)) END,
       "incomplete_reads" = CASE WHEN $14::boolean THEN "incomplete_reads" WHEN $8 THEN "incomplete_reads" + 1 ELSE 0 END,
       "index_due" = CASE WHEN $14::boolean THEN "index_due" ELSE $7 END,
       "index_answered" = "index_answered" OR $15::boolean,
       "index_asked_at" = CASE WHEN $15::boolean OR ($14::boolean AND NOT $13::boolean) THEN now() ELSE "index_asked_at" END,
       "last_error" = CASE WHEN $13::boolean THEN "last_error" END,
       "failed_attempts" = CASE WHEN $13::boolean THEN "failed_attempts" ELSE 0 END
       ${history}
     WHERE "network_id" = $1 AND "address" = $2`,
    [
      network,
      address,
      snapshot.nonce,
      head.height,
      explainedHeight,
      retrySeconds,
      isLagging || isOutdated || isHeld,
      isIncomplete,
      isLagging ? 1 : 0,
      lacksSent,
      snapshot.sentUpTo?.nonce ?? null,
      snapshot.sentUpTo?.height ?? null,
      isLook,
      isPending,
      // The index answered, which also counts from when it may be asked for this address again; so does a look that opens.
      snapshot.index === 'asked',
      isHeld,
    ],
  );
}

/**
 * From where the ledger explained everything and every payment is known, when the history before that is there; else from
 * where it began.
 */
const BEGIN_HISTORY = `, "history_from" = CASE WHEN "history_done_at" IS NOT NULL OR ${IS_READ}
         THEN greatest(0, least("explained_height", "nonce_height") - ${OVERLAP_BLOCKS}) ELSE "history_from" END,
       "history_done_at" = NULL, "history_height" = NULL, "history_scan_at" = NULL, "history_registry_at" = NULL`;

/** How many adjustments above this height took something of the native coin, those of earlier runs as well. */
async function paidAdjustments(
  tx: Queryable,
  network: EvmNetworkId,
  address: Hex,
  native: string,
  above: number,
): Promise<number> {
  const [row] = await tx.query<{ count: string }>(
    `SELECT count(*) AS "count" FROM "evm_transfer" WHERE "network_id" = $1 AND "address" = $2
       AND "kind" = 'adjustment' AND "asset_id" = $3 AND "amount" < 0 AND "height" > $4`,
    [network, address, native, above],
  );
  return Number(row.count);
}

/** Compares every balance with the ledger and writes the adjustments; answers the differences that stay open. */
async function settleBalances(
  tx: Queryable,
  network: EvmNetworkId,
  head: EvmBlock,
  { address, balances, index }: EvmSnapshot,
): Promise<Map<string, EvmDifference>> {
  const ledger = await ledgerOf(tx, network, address);
  const rows = await tx.query<{ asset_id: string; unexplained: string; height: string; since: Date }>(
    `SELECT "asset_id", "unexplained"::text AS "unexplained", "unexplained_height" AS "height",
       "unexplained_since" AS "since"
     FROM "evm_balance" WHERE "network_id" = $1 AND "address" = $2 AND "unexplained" IS NOT NULL`,
    [network, address],
  );
  const known = new Map(
    rows.map((row) => [
      row.asset_id,
      { amount: BigInt(row.unexplained), height: Number(row.height), since: row.since },
    ]),
  );
  const open = new Map<string, EvmDifference>();
  const adjustments: EvmMovement[] = [];
  for (const [assetId, amount] of balances) {
    if (amount === null) {
      if (known.has(assetId)) {
        open.set(assetId, known.get(assetId));
      }
      continue;
    }
    const difference = amount - (ledger.get(assetId) ?? 0n);
    const result = settle(assetId, difference, known.get(assetId) ?? null, head, index === 'asked');
    if (result.open) {
      open.set(assetId, result.open);
    }
    if (result.adjustment) {
      adjustments.push(result.adjustment);
    }
  }
  await saveMovements(tx, network, address, [], adjustments);
  return open;
}

async function saveBalances(
  tx: Queryable,
  network: EvmNetworkId,
  head: EvmBlock,
  registry: EvmRegistry,
  balances: ReadonlyMap<string, bigint | null>,
  address: Hex,
  open: ReadonlyMap<string, EvmDifference>,
): Promise<void> {
  const read = [...balances].filter(([, amount]) => amount !== null);
  // The native coin always has its row: `changes` compares with it.
  const kept = read.filter(([assetId, amount]) => amount > 0n || open.has(assetId) || assetId === registry.native);
  await tx.query(`DELETE FROM "evm_balance" WHERE "network_id" = $1 AND "address" = $2 AND "asset_id" = ANY($3)`, [
    network,
    address,
    read.filter((entry) => !kept.includes(entry)).map(([assetId]) => assetId),
  ]);
  // What did not answer keeps its amount, but no block: after a reorg that of its last read can have the height of this
  // one again, and it would pass for a part of this read (`BALANCE_UNREAD`).
  await tx.query(
    `UPDATE "evm_balance" SET "height" = 0 WHERE "network_id" = $1 AND "address" = $2 AND "asset_id" = ANY($3)`,
    [network, address, [...balances].filter(([, amount]) => amount === null).map(([assetId]) => assetId)],
  );
  await tx.query(
    `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height", "unexplained",
       "unexplained_height", "unexplained_since")
     SELECT $1, $2, b."asset", b."amount", $4::bigint, b."unexplained", b."height", b."since"
     FROM jsonb_to_recordset($3::jsonb) AS b("asset" text, "amount" numeric, "unexplained" numeric, "height" bigint,
       "since" timestamptz)
     ON CONFLICT ("network_id", "address", "asset_id") DO UPDATE SET "amount" = EXCLUDED."amount",
       "height" = EXCLUDED."height", "unexplained" = EXCLUDED."unexplained",
       "unexplained_height" = EXCLUDED."unexplained_height", "unexplained_since" = EXCLUDED."unexplained_since"`,
    [
      network,
      address,
      JSON.stringify(
        kept.map(([asset, amount]) => {
          const difference = open.get(asset);
          return {
            asset,
            amount: amount.toString(),
            unexplained: difference?.amount.toString() ?? null,
            height: difference?.height ?? null,
            since: difference?.since ?? null,
          };
        }),
      ),
      head.height,
    ],
  );
}
