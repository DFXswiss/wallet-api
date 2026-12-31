import { REQUESTED_MINUTES } from '../../evm/evm-channels';
import type { Hex } from '../../evm/evm-hex';
import type { EvmNetworkId } from '../../evm/evm-networks';
import type { Queryable, SyncDatabase } from '../database';
import { EvmDifference, EvmMovement, EvmRegistry, EvmStoredTransaction, settle } from './evm-ledger';
import { lockHead, saveMovements } from './evm-ledger-store';
import type { EvmBlock } from './evm-provider';

/** An address that is due. */
export type EvmDueAddress = {
  address: Hex;
  /** Null before the first sync. */
  syncedHeight: number | null;
  /** Up to where the ledger explained the native balance; null before the first sync. */
  nativeHeight: number | null;
  historyDone: boolean;
  /** Its last sync failed: it is read alone, so it cannot hold up others. */
  failed: boolean;
};

/** An address that may have changed since `syncedHeight`. */
export type EvmCandidate = { address: Hex; syncedHeight: number; native: bigint };

/** Everything read of one address at one block, stored as a whole. */
export type EvmSnapshot = {
  address: Hex;
  nonce: number;
  /** By registry id; null for a token that could not be read, which keeps what is stored. */
  balances: ReadonlyMap<string, bigint | null>;
  transactions: readonly EvmStoredTransaction[];
  movements: readonly EvmMovement[];
  /** Transactions no node knows anymore. */
  gone: readonly Hex[];
  /** A transaction of the address is still in no block. */
  waiting: boolean;
  /** Too much happened since the last sync for one run: the old history reads it instead. */
  toHistory: boolean;
};

/** An old history that is read. */
export type EvmHistoryScan = {
  /** The highest block that is still to read. */
  to: number;
  /** The first scan of the address: native transfers as well. Later ones read new tokens alone. */
  first: boolean;
  contracts: readonly Hex[];
};

/** How far below its first block an address asks the index for native transfers, which can lag behind the head. */
export const INDEX_LAG_BLOCKS = 500;
/** After how long the next head reads an address with an open difference or a waiting transaction again. */
const RETRY_SECONDS = 120;
/**
 * The same while a difference is young: the internal transfer behind it is most likely only not in the provider's index
 * yet, and nothing tells when it is.
 */
const YOUNG_RETRY_SECONDS = 2;
const YOUNG_MS = 60_000;
const MAX_PAUSE_SECONDS = 3_600;
const NEW_ADDRESSES = 1_000;

/** An account still has the address; the chain data of a deleted one is asked for no more. */
const HAS_ACCOUNT = `EXISTS (SELECT 1 FROM "evm_account_address" a WHERE a."address" = e."address")`;

const numberOrNull = (value: string | null): number | null => (value === null ? null : Number(value));

/** The account data of the EVM networks (docs/evm-foundation.md, sections 6 to 8). */
export class EvmAccountStore {
  constructor(private readonly db: Pick<SyncDatabase, 'query' | 'transaction'>) {}

  /** The newest stored block; everything of a run is read at its height. */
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

  /** Takes up the addresses of accounts this network does not know yet; they are due at once. Whether there were any. */
  async register(network: EvmNetworkId): Promise<boolean> {
    const added = await this.db.query(
      `INSERT INTO "evm_address" ("network_id", "address", "due_at")
       SELECT DISTINCT $1::text, a."address", now() FROM "evm_account_address" a
       WHERE NOT EXISTS (
         SELECT 1 FROM "evm_address" e WHERE e."network_id" = $1::text AND e."address" = a."address"
       ) LIMIT ${NEW_ADDRESSES}
       ON CONFLICT DO NOTHING RETURNING 1`,
      [network],
    );
    return added.length > 0;
  }

  /** Due addresses that were not read at this height yet, the longest waiting ones first, without those of `except`. */
  async due(network: EvmNetworkId, height: number, limit: number, except: readonly Hex[]): Promise<EvmDueAddress[]> {
    const rows = await this.db.query<{
      address: Hex;
      synced_height: string | null;
      native_height: string | null;
      history_done: boolean;
      failed: boolean;
    }>(
      `SELECT "address", "synced_height", "native_height", "history_done_at" IS NOT NULL AS "history_done",
         "failed_attempts" > 0 AS "failed"
       FROM "evm_address" e
       WHERE "network_id" = $1 AND "due_at" <= now() AND ("synced_height" IS NULL OR "synced_height" < $2)
         AND "address" <> ALL($4) AND ${HAS_ACCOUNT}
       ORDER BY "due_at" LIMIT $3`,
      [network, height, limit, except],
    );
    return rows.map((row) => ({
      address: row.address,
      syncedHeight: numberOrNull(row.synced_height),
      nativeHeight: numberOrNull(row.native_height),
      historyDone: row.history_done,
      failed: row.failed,
    }));
  }

  /** The sum of the movements of an asset. */
  async ledger(network: EvmNetworkId, address: Hex, assetId: string): Promise<bigint> {
    return (await ledgerOf(this.db, network, address)).get(assetId) ?? 0n;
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
    }>(
      `SELECT "hash", "height", "block_time", "from", "to", "success", "fee"::text AS "fee", "l1_fee"::text AS "l1_fee"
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
    }));
  }

  /** Transactions a reorg took out of their block: those the address paid, and those that moved something of it. */
  async withoutBlock(network: EvmNetworkId, address: Hex): Promise<Hex[]> {
    const rows = await this.db.query<{ hash: Hex }>(
      `SELECT "hash" FROM "evm_transaction" WHERE "network_id" = $1 AND "height" IS NULL
         AND ("from" = $2 OR "moved" @> ARRAY[$2]::text[]) LIMIT 50`,
      [network, address],
    );
    return rows.map(({ hash }) => hash);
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
      for (const snapshot of snapshots) {
        await saveSnapshot(tx, network, head, registry, snapshot);
      }
      return true;
    });
  }

  /**
   * Notes a failure of one address. The next head reads it again: after the first failure in a row the very next one,
   * then the first one after a pause of 1, 3, 7, 15 s and so on. The pause starts nothing, it only bounds what an
   * address that keeps failing takes from the budget, and is about as long as the address has been failing.
   */
  async fail(network: EvmNetworkId, address: Hex, message: string): Promise<void> {
    await this.db.query(
      `UPDATE "evm_address" SET "last_error" = left($3, 500), "failed_attempts" = "failed_attempts" + 1,
         "due_at" = now() + make_interval(secs => least(${MAX_PAUSE_SECONDS}, 2 ^ least("failed_attempts", 12) - 1))
       WHERE "network_id" = $1 AND "address" = $2`,
      [network, address, message],
    );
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
    const rows = await this.db.query<{ address: Hex; synced_height: string; native: string }>(
      `WITH oldest AS MATERIALIZED (
         SELECT e."address", e."synced_height" FROM "evm_address" e
         WHERE e."network_id" = $1 AND e."synced_height" < $2 AND e."failed_attempts" = 0
           AND (e."due_at" IS NULL OR e."due_at" > now())
           AND EXISTS (
             SELECT 1 FROM "evm_account_address" a WHERE a."address" = e."address"
               AND ($4 OR a."last_requested_at" > now() - make_interval(mins => ${REQUESTED_MINUTES}))
           )
         ORDER BY e."synced_height" LIMIT $5
       )
       SELECT o."address", o."synced_height", b."amount"::text AS "native" FROM oldest o
       JOIN "evm_balance" b ON b."network_id" = $1 AND b."address" = o."address" AND b."asset_id" = $3`,
      [network, height, nativeAsset, options.all, options.limit],
    );
    return rows.map((row) => ({
      address: row.address,
      syncedHeight: Number(row.synced_height),
      native: BigInt(row.native),
    }));
  }

  /**
   * The result of `changes` at this block: the changed addresses are due, the others known up to it. False, and nothing
   * stored, when a reorg removed the block.
   */
  async saveChecked(
    network: EvmNetworkId,
    head: EvmBlock,
    result: { changed: readonly Hex[]; unchanged: readonly Hex[] },
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, network, head))) {
        return false;
      }
      await tx.query(
        `UPDATE "evm_address" SET "due_at" = least("due_at", now()) WHERE "network_id" = $1 AND "address" = ANY($2)`,
        [network, result.changed],
      );
      await tx.query(
        `UPDATE "evm_address" SET "synced_height" = $3, "synced_at" = now()
         WHERE "network_id" = $1 AND "address" = ANY($2) AND "synced_height" < $3`,
        [network, result.unchanged, head.height],
      );
      return true;
    });
  }

  /** Opens the history again where the registry has tokens it did not read. */
  async reopenHistories(network: EvmNetworkId, limit: number): Promise<void> {
    await this.db.query(
      `UPDATE "evm_address" SET "history_done_at" = NULL, "history_height" = "synced_height"
       WHERE "network_id" = $1 AND "address" IN (
         SELECT "address" FROM "evm_address" WHERE "network_id" = $1 AND "history_done_at" IS NOT NULL
           AND "history_registry_at" < (
             SELECT max("created_at") FROM "wallet_asset" WHERE "network_id" = $1 AND "type" = 'token'
           ) LIMIT $2
       )`,
      [network, limit],
    );
  }

  /** The next address after this one, in the order of the text, whose old history is not complete. */
  async nextHistory(network: EvmNetworkId, after: string): Promise<Hex | null> {
    const [row] = await this.db.query<{ address: Hex }>(
      `SELECT "address" FROM "evm_address" e
       WHERE "network_id" = $1 AND "history_done_at" IS NULL AND "synced_height" IS NOT NULL AND "address" > $2
         AND ${HAS_ACCOUNT}
       ORDER BY "address" LIMIT 1`,
      [network, after],
    );
    return row?.address ?? null;
  }

  /** Begins or goes on with the history of an address. The registry a scan began with holds for all of it. */
  async openHistory(network: EvmNetworkId, address: Hex, registry: EvmRegistry): Promise<EvmHistoryScan> {
    const [row] = await this.db.query<{ to: string; first: boolean; contracts: Hex[] | null }>(
      `WITH scan AS (
         UPDATE "evm_address" SET "history_scan_at" = coalesce("history_scan_at", $3::timestamptz),
           "history_height" = coalesce("history_height", "synced_height")
         WHERE "network_id" = $1 AND "address" = $2
         RETURNING "history_height", "history_scan_at", "history_registry_at"
       )
       SELECT scan."history_height" AS "to", scan."history_registry_at" IS NULL AS "first",
         (SELECT array_agg(lower(w."contract_address")) FROM "wallet_asset" w
          WHERE w."network_id" = $1 AND w."type" = 'token' AND w."created_at" <= scan."history_scan_at"
            AND w."created_at" > coalesce(scan."history_registry_at", '-infinity')) AS "contracts"
       FROM scan`,
      [network, address, registry.version],
    );
    return { to: Number(row.to), first: row.first, contracts: row.contracts ?? [] };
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

  /** Everything from this block on is stored. */
  async historyReached(network: EvmNetworkId, address: Hex, height: number): Promise<void> {
    await this.db.query(`UPDATE "evm_address" SET "history_height" = $3 WHERE "network_id" = $1 AND "address" = $2`, [
      network,
      address,
      height,
    ]);
  }

  /** The history is complete. The address is due, so its balances are compared with the ledger. */
  async finishHistory(network: EvmNetworkId, address: Hex): Promise<void> {
    await this.db.query(
      `UPDATE "evm_address" SET "history_height" = 0, "history_done_at" = now(),
         "history_registry_at" = "history_scan_at", "history_scan_at" = NULL, "due_at" = now()
       WHERE "network_id" = $1 AND "address" = $2`,
      [network, address],
    );
  }
}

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
  const { address, balances } = snapshot;
  const [state] = await tx.query<{ native_height: string | null; history_done: boolean }>(
    `SELECT "native_height", "history_done_at" IS NOT NULL AS "history_done" FROM "evm_address"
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
  // While the history is not complete, the ledger cannot explain a balance.
  const complete = state.history_done && !snapshot.toHistory;
  const open = complete ? await settleBalances(tx, network, head, snapshot) : new Map<string, EvmDifference>();
  await saveBalances(tx, network, head, registry, balances, address, open);
  const firstNative = Math.max(0, head.height - INDEX_LAG_BLOCKS);
  let nativeHeight = numberOrNull(state.native_height) ?? firstNative;
  if (complete) {
    nativeHeight = open.has(registry.native) ? nativeHeight : head.height;
  } else {
    nativeHeight = Math.max(nativeHeight, firstNative);
  }
  const isYoung = [...open.values()].some(({ since }) => head.time.getTime() - since.getTime() < YOUNG_MS);
  const retrySeconds = isYoung ? YOUNG_RETRY_SECONDS : snapshot.waiting || open.size > 0 ? RETRY_SECONDS : null;
  await tx.query(
    `UPDATE "evm_address" SET "nonce" = $3, "synced_height" = $4, "synced_at" = now(), "native_height" = $5,
       "due_at" = now() + make_interval(secs => $6::integer),
       "last_error" = NULL, "failed_attempts" = 0
       ${snapshot.toHistory ? `, "history_done_at" = NULL, "history_height" = NULL, "history_scan_at" = NULL, "history_registry_at" = NULL` : ''}
     WHERE "network_id" = $1 AND "address" = $2`,
    [network, address, snapshot.nonce, head.height, nativeHeight, retrySeconds],
  );
}

/** Compares every balance with the ledger; writes the adjustments and returns the differences that stay open. */
async function settleBalances(
  tx: Queryable,
  network: EvmNetworkId,
  head: EvmBlock,
  { address, balances }: EvmSnapshot,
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
    const result = settle(assetId, amount - (ledger.get(assetId) ?? 0n), known.get(assetId) ?? null, head);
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
