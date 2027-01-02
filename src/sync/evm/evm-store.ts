import { REQUEST_OPEN } from '../../evm/evm-channels';
import type { Hex } from '../../evm/evm-hex';
import type { EvmNetworkId } from '../../evm/evm-networks';
import type { SyncDatabase } from '../database';
import { REPLACED_HASH, finishReorgs, recordReorg, unfinishedReorg } from './deuro-frankencoin-reorgs';
import { rollBackAccounts } from './evm-ledger-store';
import type { EvmBlock, EvmFeeData } from './evm-provider';

export type EvmCheckpoint = { height: number; hash: Hex };

/** How long the checkpoints of the head are kept: the longest stop after which a reorg is still found. */
const CHECKPOINT_HOURS = 24;
/**
 * How long every checkpoint is kept: longer than a block of any network takes to be confirmed. Of the older ones the
 * newest of each `THIN_SECONDS` stays, so a fast network has no more of them than a slow one.
 */
const DENSE_MINUTES = 10;
const THIN_SECONDS = 15;

/**
 * SQL: not the checkpoint the state of the contracts of `dEUROFrankencoin` is known by (`isContractStateValid`): while they
 * are not read again, wallet-api answers that state with its age, however old it is.
 */
const NOT_OF_CONTRACTS = `AND NOT EXISTS (SELECT 1 FROM "frankencoin_state" f WHERE f."height" = b."height")`;

type CheckpointRow = { height: string; hash: Hex };

const checkpointOf = (row: CheckpointRow): EvmCheckpoint => ({ height: Number(row.height), hash: row.hash });

/** The tables of the chain head and the fees (docs/evm-foundation.md, section 6). */
export class EvmStore {
  constructor(private readonly db: Pick<SyncDatabase, 'query' | 'transaction'>) {}

  /** When the head was last confirmed by the provider; null before the first time. */
  async syncedAt(network: EvmNetworkId): Promise<Date | null> {
    const rows = await this.db.query<{ synced_at: Date }>(
      `SELECT "synced_at" FROM "evm_chain_head" WHERE "network_id" = $1`,
      [network],
    );
    return rows[0]?.synced_at ?? null;
  }

  /** The lowest checkpoint the head job has not compared with the chain yet, as the last head stored it; null for none. */
  async unlinkedHeight(network: EvmNetworkId): Promise<number | null> {
    const [row] = await this.db.query<{ unlinked_height: string | null }>(
      `SELECT "unlinked_height" FROM "evm_chain_head" WHERE "network_id" = $1`,
      [network],
    );
    return row === undefined || row.unlinked_height === null ? null : Number(row.unlinked_height);
  }

  /**
   * The time of the database, with its microseconds, and whether a request of a user waits that no head answers yet:
   * only one the provider is asked for after the request does (`takeRequests`).
   */
  async waitingRequests(network: EvmNetworkId): Promise<{ now: string; isWaiting: boolean }> {
    const [row] = await this.db.query<{ now: string; waiting: boolean }>(
      `SELECT clock_timestamp()::text AS "now", EXISTS (
         SELECT 1 FROM "evm_account_address" a
         LEFT JOIN "evm_address" e ON e."network_id" = $1 AND e."address" = a."address"
         LEFT JOIN "evm_chain_head" h ON h."network_id" = $1
         WHERE ${REQUEST_OPEN} AND a."asked_at" > coalesce(h."checked_at", '-infinity')
       ) AS "waiting"`,
      [network],
    );
    return { now: row.now, isWaiting: row.waiting };
  }

  async newestCheckpoint(network: EvmNetworkId): Promise<EvmCheckpoint | null> {
    const rows = await this.db.query<CheckpointRow>(
      `SELECT "height", "hash" FROM "evm_block" WHERE "network_id" = $1 ORDER BY "height" DESC LIMIT 1`,
      [network],
    );
    return rows.length === 0 ? null : checkpointOf(rows[0]);
  }

  /** Every checkpoint, newest first: about 7,000 rows at most, read only in a reorg and after a start or a gap. */
  async checkpoints(network: EvmNetworkId): Promise<EvmCheckpoint[]> {
    const rows = await this.db.query<CheckpointRow>(
      `SELECT "height", "hash" FROM "evm_block" WHERE "network_id" = $1 ORDER BY "height" DESC`,
      [network],
    );
    return rows.map(checkpointOf);
  }

  /**
   * Stores the head with its checkpoint in one transaction. `forkHeight` is the highest block that is still valid after
   * a reorg: every checkpoint and all account data above it go; null without a reorg. `anchor` is one more checkpoint,
   * below the first head. `checkedAt` is the time of the database before the provider was asked for its newest block,
   * null for a block it only told. `unlinkedTo` is the lowest checkpoint that is not compared with the chain of this head
   * yet (`unlinkedHeight`); null when none is left. `isProven` is false when the hashes did not lead from this head down to
   * the checkpoint at `forkHeight`: on Ethereum no state of `dEUROFrankencoin` stays known then (`recordReorg`).
   *
   * A reorg of Ethereum is recorded in a short transaction before that (`recordReorg`), so what it took back of
   * `dEUROFrankencoin` is not answered while the account data of all addresses is taken back. When the process ends in
   * between, the checkpoint it left above the fork lets the next head find the same reorg, and the record says how deep it
   * went. Both are done with this transaction.
   */
  async saveHead(
    network: EvmNetworkId,
    chainId: bigint,
    head: EvmBlock,
    change: {
      forkHeight: number | null;
      anchor: EvmBlock | null;
      checkedAt?: string | null;
      unlinkedTo?: number | null;
      isProven?: boolean;
    },
  ): Promise<void> {
    if (network === 'Ethereum' && change.forkHeight !== null) {
      await recordReorg(this.db, change.forkHeight, change.isProven ?? true);
    }
    await this.db.transaction(async (tx) => {
      if (change.forkHeight !== null) {
        // Waits first for everyone who holds the head (`lockHead`), and deletes in a statement of its own: one that waited
        // does not see what was added meanwhile. Nobody else holds more than the one checkpoint of its head, and this goes
        // from the newest down, so a decision that holds it never waits for this one in turn.
        await tx.query(
          `SELECT 1 FROM "evm_block" WHERE "network_id" = $1 AND "height" > $2 ORDER BY "height" DESC FOR UPDATE`,
          [network, change.forkHeight],
        );
        await tx.query(`DELETE FROM "evm_block" WHERE "network_id" = $1 AND "height" > $2`, [
          network,
          change.forkHeight,
        ]);
      }
      let forkHeight = change.forkHeight;
      let unfinished: number | null = null;
      if (network === 'Ethereum') {
        await tx.query(`DELETE FROM "evm_block" WHERE "network_id" = 'Ethereum' AND "hash" = $1`, [REPLACED_HASH]);
        unfinished = await unfinishedReorg(tx);
        // A recorded one includes the one of this head.
        forkHeight = unfinished ?? forkHeight;
      }
      if (forkHeight !== null) {
        await rollBackAccounts(tx, network, forkHeight);
      }
      if (unfinished !== null) {
        await finishReorgs(tx);
      }
      for (const block of change.anchor === null ? [head] : [change.anchor, head]) {
        await tx.query(
          `INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ($1, $2, $3)
           ON CONFLICT ("network_id", "height") DO NOTHING`,
          [network, block.height, block.hash],
        );
      }
      await tx.query(
        `INSERT INTO "evm_chain_head" AS h ("network_id", "chain_id", "height", "hash", "block_time", "synced_at",
           "unlinked_height", "checked_at")
         VALUES ($1, $2, $3, $4, $5, now(), $6, $7::timestamptz)
         ON CONFLICT ("network_id") DO UPDATE SET "chain_id" = EXCLUDED."chain_id", "height" = EXCLUDED."height",
           "hash" = EXCLUDED."hash", "block_time" = EXCLUDED."block_time", "synced_at" = EXCLUDED."synced_at",
           "unlinked_height" = EXCLUDED."unlinked_height",
           "checked_at" = greatest(EXCLUDED."checked_at", h."checked_at")`,
        [
          network,
          chainId.toString(),
          head.height,
          head.hash,
          head.time,
          change.unlinkedTo ?? null,
          change.checkedAt ?? null,
        ],
      );
    });
  }

  /**
   * Removes the checkpoints older than a day, and thins out those older than ten minutes. The newest one of confirmed
   * depth stays whatever its age, so there is always a block a reorg can end at, also after a long stop. That one counts
   * only when it is on the chain itself, so the caller has compared every checkpoint by the hashes before. After a stop it
   * is the last head of before, so the newest one of confirmed depth below it stays as well, or the lowest there is.
   * On Ethereum so does that of the stored contract state.
   */
  async pruneCheckpoints(network: EvmNetworkId, confirmations: number): Promise<void> {
    await this.db.query(
      `WITH aged AS (
         SELECT "height", "created_at" < now() - make_interval(hours => $2) AS "expired",
           "height" < max("height") OVER (
             PARTITION BY floor(extract(epoch FROM "created_at") / ${THIN_SECONDS})
           ) AS "followed"
         FROM "evm_block"
         WHERE "network_id" = $1 AND "created_at" < now() - make_interval(mins => ${DENSE_MINUTES})
       ), confirmed AS (
         SELECT max("height") AS "height" FROM "evm_block" WHERE "network_id" = $1
           AND "height" <= (SELECT max("height") FROM "evm_block" WHERE "network_id" = $1) - $3::bigint
       ), below AS (
         SELECT coalesce(
           (SELECT max("height") FROM "evm_block" WHERE "network_id" = $1
              AND "height" <= (SELECT "height" FROM confirmed) - $3::bigint),
           (SELECT min("height") FROM "evm_block" WHERE "network_id" = $1)
         ) AS "height"
       )
       DELETE FROM "evm_block" b USING aged, confirmed, below
       WHERE b."network_id" = $1 AND b."height" = aged."height" AND (aged."expired" OR aged."followed")
         AND b."height" < confirmed."height" AND b."height" <> below."height"
         ${network === 'Ethereum' ? NOT_OF_CONTRACTS : ''}`,
      [network, CHECKPOINT_HOURS, confirmations],
    );
  }

  /** `transferL1Fee`: the fee of the L1 data of a plain transfer, 0n where the network charges none. */
  async saveFees(network: EvmNetworkId, fees: Omit<EvmFeeData, 'height'>, transferL1Fee: bigint): Promise<void> {
    await this.db.query(
      `INSERT INTO "evm_fee" ("network_id", "base_fee", "priority_slow", "priority_normal", "priority_fast",
         "transfer_l1_fee", "synced_at")
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT ("network_id") DO UPDATE SET "base_fee" = EXCLUDED."base_fee",
         "priority_slow" = EXCLUDED."priority_slow", "priority_normal" = EXCLUDED."priority_normal",
         "priority_fast" = EXCLUDED."priority_fast", "transfer_l1_fee" = EXCLUDED."transfer_l1_fee",
         "synced_at" = EXCLUDED."synced_at"`,
      [network, ...[fees.baseFee, fees.slow, fees.normal, fees.fast, transferL1Fee].map(String)],
    );
  }
}
