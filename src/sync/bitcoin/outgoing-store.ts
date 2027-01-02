import type { Queryable, SyncDatabase } from '../database';
import type { NextDue } from '../next-run';

/**
 * The channel that announces a queued transaction. The row itself notifies `<blockchain>:<id>` (trigger `payment_queued`),
 * and wallet-api `<blockchain>` alone, which wakes and announces nothing. The same name as `OUTGOING_CHANNEL` of
 * src/bitcoin/bitcoin-send.store.ts; the sync service does not import endpoint code.
 */
export const OUTGOING_CHANNEL = 'btc_outgoing';

/** A row the broadcaster sends now: queued, or broadcast but not seen by the chain sync. */
export type DueTransaction = {
  id: string;
  txid: string;
  rawHex: string;
  status: 'queued' | 'broadcast';
  attempts: number;
  /** Since the row was queued, by the database clock. */
  ageMs: number;
};

/** What one broadcast attempt leads to. */
export type BroadcastOutcome =
  | { kind: 'broadcast'; nextAttemptMs: number }
  | { kind: 'retry'; error: string; nextAttemptMs: number }
  | { kind: 'rejected'; error: string }
  | { kind: 'failed'; error: string };

/** The txids whose status followed the chain sync in one run. */
export type ChainFollow = {
  /** In a block (also again in another block after a reorg). */
  confirmed: string[];
  /** In the mempool: queued ones the node has, and confirmed ones a reorg sent back. */
  seen: string[];
  /** Confirmed before, in no block and not in the mempool any more after a reorg: sent again. */
  unconfirmed: string[];
  /** Broadcast, then dropped from the mempool: sent again. */
  dropped: string[];
  /**
   * Versions of a payment of which a newer version (a cancelling replacement or a speed-up, `replaces_txid`) is in a
   * block: `replaced`, never sent again.
   */
  replaced: string[];
  /** `replaced` before, but a reorg took the replacement's block away: `broadcast` again. */
  unreplaced: string[];
  /**
   * Queued or broadcast versions of a payment of which another version, older than them, is in a block (the payment
   * itself, or an earlier speed-up): they spend an input of it and can never be in a block. `rejected` at once, as the
   * node would refuse them, never sent again.
   */
  superseded: string[];
};

/** The `last_error` of a version {@link ChainFollow.superseded} ends. */
export const SUPERSEDED_ERROR = 'superseded: an older version of the payment is in a block';

/** The `last_error` of an OpenCryptoPay payment that was never handed to its provider before the quote ran out. */
export const HANDOVER_EXPIRED_ERROR = 'not handed over before the quote ran out';

/**
 * SQL: a newer version of the payment of the outbox row `o` with one of `statuses`. The versions of a payment are the
 * payment itself and every row whose `replaces_txid` is the payment: its cancellations (feature `bitcoinCancel`) and
 * its speed-ups (feature `bitcoinSpeedUp`), which all spend an input of every version. A version is newer when it was
 * queued later; every replacement is newer than the payment. For a payment this is the rule before speed-ups (a row
 * whose `replaces_txid` is its txid); for a replacement it is a later replacement of the same payment.
 */
const replacementIn = (statuses: string) => `EXISTS (SELECT 1 FROM "btc_outgoing_transaction" r
  WHERE r."blockchain" = o."blockchain" AND r."replaces_txid" = COALESCE(o."replaces_txid", o."txid")
    AND r."txid" <> o."txid" AND r."status" IN (${statuses})
    AND (o."replaces_txid" IS NULL OR (r."created_at", r."id") > (o."created_at", o."id")))`;

/** SQL: the outbox row `o` may have to be sent, now or later: no end state, and not its provider's to broadcast. */
const WAITING = `o."status" IN ('queued', 'broadcast') AND o."handover_until" IS NULL`;

/** SQL: nobody tried to send this row of the broadcaster yet; the same as {@link isFirstAttempt} of a row it sends. */
const firstAttempt = (row: string) =>
  `${row}."status" = 'queued' AND ${row}."attempts" = 0 AND ${row}."handover_until" IS NULL`;

/**
 * SQL, for the `RETURNING` of an update of the row `o`: its id if it waited for its first attempt until this update, else
 * null. A subquery of a statement reads the rows as they were before the statement.
 */
const FIRST_UNTIL_NOW = `(SELECT b."id"::text FROM "btc_outgoing_transaction" b
  WHERE b."id" = o."id" AND ${firstAttempt('b')}) AS "first"`;

/** Nobody tried to send the row before this attempt. */
export const isFirstAttempt = (row: Pick<DueTransaction, 'status' | 'attempts'>): boolean =>
  row.status === 'queued' && row.attempts === 0;

/** SQL: the waiting row `o` is sent once it is due: the chain sync has not seen it, nor is a newer version out. */
const SENDABLE = `NOT EXISTS (SELECT 1 FROM "btc_transaction" t
    WHERE t."blockchain" = o."blockchain" AND t."txid" = o."txid" AND t."status" IN ('mempool', 'confirmed'))
  AND NOT ${replacementIn(`'broadcast', 'confirmed'`)}`;

export type OutgoingCounts = { queued: number; broadcast: number; oldestQueuedSeconds: number };

type Database = Queryable & Pick<SyncDatabase, 'transaction'>;

/** A row an update of `followChain` changed; `first` is {@link FIRST_UNTIL_NOW}. */
type Followed = { txid: string; first: string | null };

const txids = (rows: { txid: string }[]) => rows.map((row) => row.txid).sort();

/**
 * The outbox `btc_outgoing_transaction` as the broadcaster of one blockchain sees it. wallet-api inserts the rows; the
 * sync service writes only their status columns. The status follows `btc_transaction`, which the chain sync keeps
 * (docs/sync-migration-plan.md, 1.5).
 */
export class OutgoingStore {
  constructor(
    private readonly db: Database,
    readonly blockchain: string,
  ) {}

  /**
   * Brings the status in line with the chain sync, in one transaction: a transaction in a block is `confirmed` (with
   * its block's height and time, whatever its status was); one in the mempool is `broadcast`; a confirmed one that a
   * reorg removed from every block and from the mempool goes back to `broadcast` and is sent again at once, and so is a
   * broadcast one the chain sync saw dropped since the last attempt. Versions of a payment follow the version in a
   * block: an older one is `replaced`, a newer one `rejected` ({@link ChainFollow.superseded}). `rebroadcastMs` is the
   * pause before a transaction in the mempool is sent again should it drop out.
   *
   * `first` gets, after the commit, the ids of the rows that waited for their first attempt until one of these updates:
   * they will have none. The updates name them, so a row queued at any moment before its update is among them.
   */
  async followChain(
    rebroadcastMs: number,
    first: (ids: readonly string[]) => void = () => undefined,
  ): Promise<ChainFollow> {
    const ended: string[] = [];
    const follow = await this.db.transaction(async (tx) => {
      const confirmed = await tx.query<Followed>(
        `UPDATE "btc_outgoing_transaction" o SET "status" = 'confirmed',
           "confirmed_at" = COALESCE(t."block_time", now()), "block_height" = t."block_height",
           "broadcast_at" = COALESCE(o."broadcast_at", now()), "last_error" = NULL, "updated_at" = now()
         FROM "btc_transaction" t
         WHERE o."blockchain" = $1 AND t."blockchain" = o."blockchain" AND t."txid" = o."txid"
           AND t."status" = 'confirmed' AND t."block_height" IS NOT NULL
           AND (o."status" <> 'confirmed' OR o."block_height" IS DISTINCT FROM t."block_height")
         RETURNING o."txid", ${FIRST_UNTIL_NOW}`,
        [this.blockchain],
      );
      const seen = await tx.query<Followed>(
        `UPDATE "btc_outgoing_transaction" o SET "status" = 'broadcast',
           "broadcast_at" = COALESCE(o."broadcast_at", now()), "confirmed_at" = NULL, "block_height" = NULL,
           "last_error" = NULL, "next_attempt_at" = now() + make_interval(secs => $2::double precision / 1000),
           "updated_at" = now()
         FROM "btc_transaction" t
         WHERE o."blockchain" = $1 AND t."blockchain" = o."blockchain" AND t."txid" = o."txid"
           AND t."status" = 'mempool' AND o."status" NOT IN ('broadcast', 'replaced')
         RETURNING o."txid", ${FIRST_UNTIL_NOW}`,
        [this.blockchain, rebroadcastMs],
      );
      const unconfirmed = await tx.query<{ txid: string }>(
        `UPDATE "btc_outgoing_transaction" o SET "status" = 'broadcast', "confirmed_at" = NULL,
           "block_height" = NULL, "next_attempt_at" = now(), "updated_at" = now()
         WHERE o."blockchain" = $1 AND o."status" = 'confirmed'
           AND NOT EXISTS (SELECT 1 FROM "btc_transaction" t
                           WHERE t."blockchain" = o."blockchain" AND t."txid" = o."txid"
                             AND t."status" IN ('mempool', 'confirmed'))
         RETURNING o."txid"`,
        [this.blockchain],
      );
      const dropped = await tx.query<{ txid: string }>(
        `UPDATE "btc_outgoing_transaction" o SET "next_attempt_at" = now(), "updated_at" = now()
         FROM "btc_transaction" t
         WHERE o."blockchain" = $1 AND t."blockchain" = o."blockchain" AND t."txid" = o."txid"
           AND o."status" = 'broadcast' AND t."status" = 'dropped' AND t."synced_at" > o."updated_at"
         RETURNING o."txid"`,
        [this.blockchain],
      );
      // After the replacements' own status followed the chain above: a payment whose replacement is in a block is
      // `replaced` (it can never be in one; a payment that is itself in a block stays `confirmed`), and one whose
      // replacement left every block again goes back to `broadcast` and is sent again.
      const replaced = await tx.query<Followed>(
        `UPDATE "btc_outgoing_transaction" o SET "status" = 'replaced', "last_error" = NULL, "updated_at" = now()
         WHERE o."blockchain" = $1 AND o."status" IN ('queued', 'broadcast') AND ${replacementIn(`'confirmed'`)}
         RETURNING o."txid", ${FIRST_UNTIL_NOW}`,
        [this.blockchain],
      );
      const unreplaced = await tx.query<{ txid: string }>(
        `UPDATE "btc_outgoing_transaction" o SET "status" = 'broadcast', "next_attempt_at" = now(), "updated_at" = now()
         WHERE o."blockchain" = $1 AND o."status" = 'replaced' AND NOT ${replacementIn(`'confirmed'`)}
         RETURNING o."txid"`,
        [this.blockchain],
      );
      // A replacement queued after a version of its payment that is in a block (the payment itself, or an earlier
      // replacement of it) conflicts with that version: it ends `rejected` now instead of when the node refuses it
      // after the pause before it is sent again, so no account shows it as the live version meanwhile. A payment
      // (`replaces_txid` null) matches neither condition: nothing is older than it.
      const superseded = await tx.query<Followed>(
        `UPDATE "btc_outgoing_transaction" o SET "status" = 'rejected', "last_error" = $2, "updated_at" = now()
         WHERE o."blockchain" = $1 AND o."status" IN ('queued', 'broadcast')
           AND EXISTS (SELECT 1 FROM "btc_outgoing_transaction" r
             WHERE r."blockchain" = o."blockchain" AND r."status" = 'confirmed' AND r."txid" <> o."txid"
               AND (r."txid" = o."replaces_txid"
                    OR (r."replaces_txid" = o."replaces_txid" AND (r."created_at", r."id") < (o."created_at", o."id"))))
         RETURNING o."txid", ${FIRST_UNTIL_NOW}`,
        [this.blockchain, SUPERSEDED_ERROR],
      );
      // An OpenCryptoPay payment the provider was never given before its quote ran out: nobody has the transaction, so it
      // ends and its coins are free. Here and not in the hand-over job, so it ends also while the feature is off.
      await tx.query(
        `UPDATE "btc_outgoing_transaction" SET "status" = 'rejected', "last_error" = $2, "updated_at" = now()
         WHERE "blockchain" = $1 AND "status" = 'queued' AND "handover_until" <= now() AND "handover_sent_at" IS NULL`,
        [this.blockchain, HANDOVER_EXPIRED_ERROR],
      );
      ended.push(...[confirmed, seen, replaced, superseded].flat().flatMap((row) => row.first ?? []));
      return {
        confirmed: txids(confirmed),
        seen: txids(seen),
        unconfirmed: txids(unconfirmed),
        dropped: txids(dropped),
        replaced: txids(replaced),
        unreplaced: txids(unreplaced),
        superseded: txids(superseded),
      };
    });
    first(ended);
    return follow;
  }

  /**
   * Takes the next due row (`FOR UPDATE SKIP LOCKED`, so a second instance takes another one), hands it to `send`, and
   * writes the outcome, all in one transaction: a crash in between leaves the row due, and the next run sends it again
   * (a repeated broadcast is answered as already known). Answers the row, or undefined when none is due.
   *
   * An OpenCryptoPay payment its provider broadcasts (`handover_until`) is never due here, whatever its status: a second
   * broadcast of it would be one the provider does not know of (src/sync/open-crypto-pay).
   */
  async sendNext(send: (row: DueTransaction) => Promise<BroadcastOutcome>): Promise<DueTransaction | undefined> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.query<DueTransaction>(
        `SELECT o."id", o."txid", o."raw_hex" AS "rawHex", o."status", o."attempts",
           (extract(epoch FROM now() - o."created_at") * 1000)::double precision AS "ageMs"
         FROM "btc_outgoing_transaction" o
         WHERE o."blockchain" = $1 AND ${WAITING} AND o."next_attempt_at" <= now() AND ${SENDABLE}
         ORDER BY o."next_attempt_at", o."created_at"
         LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [this.blockchain],
      );
      if (!row) {
        return undefined;
      }
      const outcome = await send(row);
      if (outcome.kind === 'broadcast') {
        await tx.query(
          `UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast', "broadcast_at" = COALESCE("broadcast_at", now()),
             "attempts" = "attempts" + 1, "last_error" = NULL,
             "next_attempt_at" = now() + make_interval(secs => $2::double precision / 1000), "updated_at" = now()
           WHERE "id" = $1`,
          [row.id, outcome.nextAttemptMs],
        );
      } else if (outcome.kind === 'retry') {
        await tx.query(
          `UPDATE "btc_outgoing_transaction" SET "attempts" = "attempts" + 1, "last_error" = $2,
             "next_attempt_at" = now() + make_interval(secs => $3::double precision / 1000), "updated_at" = now()
           WHERE "id" = $1`,
          [row.id, outcome.error, outcome.nextAttemptMs],
        );
      } else {
        await tx.query(
          `UPDATE "btc_outgoing_transaction" SET "status" = $2, "attempts" = "attempts" + $3, "last_error" = $4,
             "updated_at" = now()
           WHERE "id" = $1`,
          [row.id, outcome.kind, outcome.kind === 'rejected' ? 1 : 0, outcome.error],
        );
      }
      return row;
    });
  }

  /**
   * The ids of the queued rows nobody tried to send yet. Each has its event, the one of its insert; a later attempt comes
   * at a time known before (`next_attempt_at`) or follows the chain, and has none.
   */
  async firstAttempts(): Promise<string[]> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT o."id"::text AS "id" FROM "btc_outgoing_transaction" o
       WHERE o."blockchain" = $1 AND ${firstAttempt('o')}`,
      [this.blockchain],
    );
    return rows.map(({ id }) => id);
  }

  /**
   * When the next row comes due, and the row that came due last of those {@link sendNext} would take now. One read by one
   * clock: a row is in either of the two, so none that comes due around this read is missed.
   */
  async nextAttempt(): Promise<NextDue> {
    const [row] = await this.db.query<NextDue>(
      `SELECT ceil(extract(epoch FROM min(o."next_attempt_at") FILTER (WHERE o."next_attempt_at" > c."now")
           - min(c."now")) * 1000)::float8 AS "ms",
         (array_agg(o."id"::text || ' ' || o."next_attempt_at"::text ORDER BY o."next_attempt_at" DESC, o."id")
           FILTER (WHERE o."next_attempt_at" <= c."now" AND ${SENDABLE}))[1] AS "overdue"
       FROM "btc_outgoing_transaction" o CROSS JOIN (SELECT clock_timestamp() AS "now") c
       WHERE o."blockchain" = $1 AND ${WAITING}`,
      [this.blockchain],
    );
    return row ?? { ms: null, overdue: null };
  }

  /** Rows waiting for the node, and the age of the oldest queued one (the lag of the broadcaster). */
  async counts(): Promise<OutgoingCounts> {
    const [row] = await this.db.query<{ queued: string; broadcast: string; oldest: number | null }>(
      `SELECT count(*) FILTER (WHERE "status" = 'queued') AS "queued",
         count(*) FILTER (WHERE "status" = 'broadcast') AS "broadcast",
         (max(extract(epoch FROM now() - "created_at")) FILTER (WHERE "status" = 'queued'))::double precision
           AS "oldest"
       FROM "btc_outgoing_transaction" WHERE "blockchain" = $1 AND "handover_until" IS NULL`,
      [this.blockchain],
    );
    return { queued: Number(row.queued), broadcast: Number(row.broadcast), oldestQueuedSeconds: row.oldest ?? 0 };
  }
}
