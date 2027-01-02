import type { Hex } from '../../evm/evm-hex';
import type { EvmNetworkId } from '../../evm/evm-networks';
import { EvmFollowedVersion, LIVE_STATES_SQL, afterEvent } from '../../evm/evm-payment-states';
import type { Queryable } from '../database';

// Reads and writes the versions of payments for `src/evm/evm-payment-states.ts`, which decides what becomes of them
// (docs/evm-foundation.md, section 9, "States and transitions"). Each statement belongs to a transaction of its caller.

/** What all versions of a payment share. */
export type EvmNonce = { from: Hex; nonce: string };

type Row = EvmNonce & {
  id: string;
  version: number;
  status: EvmFollowedVersion['status'];
  height: string | null;
  endedHeight: string | null;
  sent: boolean;
  sends: number;
  sendingMs: number;
};

/**
 * In how many milliseconds a version is due: to be handed to a node (`sendMs`) and, at the latest, to be looked for
 * (`lookMs`, {@link newsAt}), each as it was when absent. One to be looked for at once (0) has news (`is_told`); any other
 * time is that of the timer. One that has ended is due for neither, and one that was just sent is not handed out again.
 */
export type EvmDue = { sendMs?: number; lookMs?: number };

/**
 * The time of the next look after news of a payment: `ms` from now, or earlier where it was due earlier. Never the time
 * it had: a look that is on its way puts the next one off only while that time is the one it was taken with
 * (`saveUnseen`), so what it could not know yet always gets a look of its own.
 */
export const newsAt = (column: string, ms: string): string =>
  `least(${column} - interval '1 microsecond', clock_timestamp() + ${ms} * interval '1 millisecond')`;

/** What becomes of the versions of one nonce; `due` answers nothing for one whose times stay. */
export type EvmChange = {
  versions: readonly EvmFollowedVersion[];
  due: (version: EvmFollowedVersion, isChanged: boolean) => EvmDue | undefined;
};

/**
 * The versions of these nonces that were not rejected, per nonce. With `isLocked` nobody else changes them meanwhile; they
 * are locked in the order of the ids as numbers, the one order of every writer of several versions. `"id"` alone would be
 * the text of the answer, in which 10 comes before 9.
 */
export async function readVersions(
  tx: Queryable,
  network: EvmNetworkId,
  nonces: readonly EvmNonce[],
  isLocked: boolean,
): Promise<EvmFollowedVersion[][]> {
  const rows = await tx.query<Row>(
    `SELECT o."id"::text AS "id", o."from", o."nonce"::text AS "nonce", o."version", o."status",
       o."height"::text AS "height", o."ended_height"::text AS "endedHeight", o."broadcast_at" IS NOT NULL AS "sent",
       o."sends",
       greatest(0, coalesce(extract(epoch FROM o."sending_until" - clock_timestamp()) * 1000, 0))::float AS "sendingMs"
     FROM "evm_outgoing_transaction" o
     WHERE o."network_id" = $1 AND o."status" <> 'rejected' AND (o."from", o."nonce") IN (
       SELECT k."from", k."nonce" FROM jsonb_to_recordset($2::jsonb) AS k("from" text, "nonce" bigint)
     ) ORDER BY o."id"${isLocked ? ' FOR UPDATE' : ''}`,
    [network, JSON.stringify(nonces.map(({ from, nonce }) => ({ from, nonce })))],
  );
  const byNonce = new Map<string, EvmFollowedVersion[]>();
  for (const { from, nonce, height, endedHeight, ...row } of rows) {
    const key = `${from}/${nonce}`;
    const version = {
      ...row,
      height: height === null ? null : Number(height),
      endedHeight: endedHeight === null ? null : Number(endedHeight),
    };
    byNonce.set(key, [...(byNonce.get(key) ?? []), version]);
  }
  return [...byNonce.values()];
}

/** Carries out what `decide` says of the versions of each nonce, in one statement. Answers how many rows it wrote. */
export async function changeVersions(
  tx: Queryable,
  network: EvmNetworkId,
  nonces: readonly EvmNonce[],
  decide: (versions: readonly EvmFollowedVersion[]) => EvmChange,
): Promise<number> {
  const changes = (await readVersions(tx, network, nonces, true)).flatMap((before) => {
    const { versions, due } = decide(before);
    return versions.flatMap((version, at) => {
      const isChanged = version !== before[at];
      const times = due(version, isChanged);
      return isChanged || times !== undefined ? [{ ...version, ...times, isChanged }] : [];
    });
  });
  if (changes.length > 0) {
    await tx.query(
      `UPDATE "evm_outgoing_transaction" o SET "status" = v."status", "height" = v."height",
         "ended_height" = v."endedHeight",
         "broadcast_at" = CASE WHEN v."sent" THEN coalesce(o."broadcast_at", clock_timestamp()) END,
         "ended_at" = CASE WHEN v."status" NOT IN (${LIVE_STATES_SQL})
           THEN coalesce(o."ended_at", clock_timestamp()) END,
         "next_attempt_at" = CASE WHEN v."status" NOT IN (${LIVE_STATES_SQL}) THEN NULL
           WHEN v."sendMs" IS NOT NULL THEN clock_timestamp() + v."sendMs" * interval '1 millisecond'
           WHEN v."isChanged" AND v."status" = 'broadcast' THEN NULL ELSE o."next_attempt_at" END,
         "next_look_at" = CASE WHEN v."status" NOT IN (${LIVE_STATES_SQL}) THEN NULL
           WHEN v."lookMs" IS NOT NULL THEN ${newsAt('o."next_look_at"', 'v."lookMs"')}
           ELSE o."next_look_at" END,
         "is_told" = o."is_told" OR coalesce(v."lookMs" = 0, false),
         "updated_at" = greatest(o."updated_at", clock_timestamp())
       FROM jsonb_to_recordset($1::jsonb) AS v("id" bigint, "status" text, "height" bigint, "endedHeight" bigint,
         "sent" boolean, "isChanged" boolean, "sendMs" float, "lookMs" float)
       WHERE o."id" = v."id"`,
      [JSON.stringify(changes)],
    );
  }
  return changes.length;
}

/** Versions or addresses one statement of a reorg takes back, so none of them takes long. */
export const ROLL_BACK_PAYMENTS = 2_000;

/** A version a lost block had decided, with how many versions its payment has: {@link changeVersions} writes them all. */
type Decided = EvmNonce & { versions: number };

/** The payments of these rows, in their order, whose versions are one part of a roll-back; always at least one. */
function partOf(rows: readonly Decided[]): Map<string, Decided> {
  const part = new Map<string, Decided>();
  let versions = 0;
  for (const row of rows) {
    const key = `${row.from}/${row.nonce}`;
    if (!part.has(key)) {
      versions += row.versions;
      if (part.size > 0 && versions > ROLL_BACK_PAYMENTS) {
        break;
      }
      part.set(key, row);
    }
  }
  return part;
}

/**
 * Every column of a payment that holds the height of a block. `decided`: the block a version is in or ended by, taken
 * back with its state (`reorganised`). `noted`: a block that only made it due or is being waited for. What an address
 * counted for its payments stands beside them in `evm_address`, `chain_nonce` with `chain_nonce_height`.
 */
export const PAYMENT_BLOCK_COLUMNS = {
  decided: ['height', 'ended_height'],
  noted: ['nonce_height', 'named_height', 'ahead_height'],
} as const;

/** An update answers its rows in no order, and a `bigint` can be above what a number holds. */
const highestId = (rows: readonly { id: string }[]): string =>
  rows.reduce((top, { id }) => (BigInt(id) > top ? BigInt(id) : top), 0n).toString();

const isAnyAbove = (columns: readonly string[]): string =>
  columns.map((column) => `o."${column}" > $2::bigint`).join(' OR ');

/**
 * The one place that takes back what the blocks above the last valid one said of the payments: every version one of them
 * had decided, also the ones another version or another transaction had replaced, every note of such a block
 * ({@link PAYMENT_BLOCK_COLUMNS}), and the nonce the chain counted there. Every live payment of an address it changes
 * anything of has news and is looked for at once, but one that no node can have yet; the same news above that block, also
 * at the same height, make it due again. It only opens: no payment ends here and nothing reserved is released, so it needs
 * no proof.
 */
export async function rollBackPayments(tx: Queryable, network: EvmNetworkId, forkHeight: number): Promise<void> {
  // What a part took back is not found again, so each one begins with the first payment that is left.
  let isMore = true;
  while (isMore) {
    const rows = await tx.query<Decided>(
      `SELECT o."from", o."nonce"::text AS "nonce", (
         SELECT count(*)::integer FROM "evm_outgoing_transaction" s
         WHERE s."network_id" = o."network_id" AND s."from" = o."from" AND s."nonce" = o."nonce"
           AND s."status" <> 'rejected'
       ) AS "versions"
       FROM "evm_outgoing_transaction" o
       WHERE o."network_id" = $1 AND o."status" <> 'rejected' AND (${isAnyAbove(PAYMENT_BLOCK_COLUMNS.decided)})
       ORDER BY o."id" LIMIT ${ROLL_BACK_PAYMENTS}`,
      [network, forkHeight],
    );
    const part = partOf(rows);
    if (part.size > 0) {
      await changeVersions(tx, network, [...part.values()], (versions) => ({
        versions: afterEvent(versions, { type: 'reorganised', forkHeight }),
        due: ({ status }) => (status === 'queued' ? { sendMs: 0 } : status === 'broadcast' ? { lookMs: 0 } : undefined),
      }));
    }
    isMore = rows.length === ROLL_BACK_PAYMENTS || rows.some(({ from, nonce }) => !part.has(`${from}/${nonce}`));
  }
  const notes = PAYMENT_BLOCK_COLUMNS.noted.map(
    (column) => `"${column}" = CASE WHEN o."${column}" <= $2::bigint THEN o."${column}" END`,
  );
  // Before the nonces of the addresses go: by them it finds the payments something was counted for. Those stay found after
  // their part, so each part goes on behind the last payment of the one before.
  let last: string | null = '0';
  while (last !== null) {
    const noted: { id: string }[] = await tx.query<{ id: string }>(
      `WITH touched AS MATERIALIZED (
         SELECT o."id" FROM "evm_outgoing_transaction" o
         WHERE o."network_id" = $1 AND o."status" IN (${LIVE_STATES_SQL}) AND o."id" > $3::bigint AND (
           ${isAnyAbove(PAYMENT_BLOCK_COLUMNS.noted)} OR EXISTS (
             SELECT 1 FROM "evm_address" e
             WHERE e."network_id" = $1 AND e."address" = o."from" AND e."chain_nonce_height" > $2::bigint
           )
         ) ORDER BY o."id" LIMIT ${ROLL_BACK_PAYMENTS} FOR UPDATE
       )
       UPDATE "evm_outgoing_transaction" o SET ${notes.join(', ')},
         "next_look_at" = CASE WHEN o."next_look_at" IS NOT NULL THEN ${newsAt('o."next_look_at"', '0')} END,
         "is_told" = o."is_told" OR o."next_look_at" IS NOT NULL,
         "updated_at" = greatest(o."updated_at", clock_timestamp())
       FROM touched WHERE o."id" = touched."id" RETURNING o."id"::text AS "id"`,
      [network, forkHeight, last],
    );
    last = noted.length === ROLL_BACK_PAYMENTS ? highestId(noted) : null;
  }
  // A nonce of the lost blocks can be too high: nothing is known of it until it is read again.
  let addresses: unknown[];
  do {
    addresses = await tx.query(
      `UPDATE "evm_address" SET "chain_nonce" = NULL, "chain_nonce_height" = NULL
       WHERE "network_id" = $1 AND "address" IN (
         SELECT "address" FROM "evm_address" WHERE "network_id" = $1 AND "chain_nonce_height" > $2::bigint
         LIMIT ${ROLL_BACK_PAYMENTS}
       ) RETURNING 1`,
      [network, forkHeight],
    );
  } while (addresses.length === ROLL_BACK_PAYMENTS);
}
