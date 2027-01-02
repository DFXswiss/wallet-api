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
export const readVersions = async (
  tx: Queryable,
  network: EvmNetworkId,
  nonces: readonly EvmNonce[],
  isLocked: boolean,
): Promise<EvmFollowedVersion[][]> => [...(await versionsByNonce(tx, network, nonces, isLocked)).values()];

const keyOf = ({ from, nonce }: EvmNonce): string => `${from}/${nonce}`;
/** The nonces as the statements below take them. */
const json = (nonces: readonly EvmNonce[]): string =>
  JSON.stringify(nonces.map(({ from, nonce }) => ({ from, nonce })));
const OF_NONCES = `"network_id" = $1 AND ("from", "nonce") IN (
  SELECT k."from", k."nonce" FROM jsonb_to_recordset($2::jsonb) AS k("from" text, "nonce" bigint)
)`;

async function versionsByNonce(
  tx: Queryable,
  network: EvmNetworkId,
  nonces: readonly EvmNonce[],
  isLocked: boolean,
): Promise<Map<string, EvmFollowedVersion[]>> {
  const rows = await tx.query<Row>(
    `SELECT o."id"::text AS "id", o."from", o."nonce"::text AS "nonce", o."version", o."status",
       o."height"::text AS "height", o."ended_height"::text AS "endedHeight", o."broadcast_at" IS NOT NULL AS "sent",
       o."sends",
       greatest(0, coalesce(extract(epoch FROM o."sending_until" - clock_timestamp()) * 1000, 0))::float AS "sendingMs"
     FROM "evm_outgoing_transaction" o
     WHERE o."network_id" = $1 AND o."status" <> 'rejected' AND (o."from", o."nonce") IN (
       SELECT k."from", k."nonce" FROM jsonb_to_recordset($2::jsonb) AS k("from" text, "nonce" bigint)
     ) ORDER BY o."id"${isLocked ? ' FOR UPDATE' : ''}`,
    [network, json(nonces)],
  );
  const byNonce = new Map<string, EvmFollowedVersion[]>();
  for (const { from, nonce, height, endedHeight, ...row } of rows) {
    const key = keyOf({ from, nonce });
    const version = {
      ...row,
      height: height === null ? null : Number(height),
      endedHeight: endedHeight === null ? null : Number(endedHeight),
    };
    byNonce.set(key, [...(byNonce.get(key) ?? []), version]);
  }
  return byNonce;
}

/**
 * Carries out what `decide` says of the versions of each nonce, in one statement. Answers how many rows it wrote. A
 * payment that waits for its roll-back is taken back first, in the same transaction, so nothing is decided by a block
 * that is gone, and nothing stored now is taken back later. The mark of that is locked before the versions, so the
 * transaction must not hold any of them yet: one that does goes on with {@link changeHeld}.
 */
export async function changeVersions(
  tx: Queryable,
  network: EvmNetworkId,
  nonces: readonly EvmNonce[],
  decide: (versions: readonly EvmFollowedVersion[]) => EvmChange,
): Promise<number> {
  const waiting = await tx.query<Waiting>(
    `SELECT ${WAITING} FROM "evm_payment_roll_back" r WHERE ${OF_NONCES} ORDER BY r."from", r."nonce" FOR UPDATE`,
    [network, json(nonces)],
  );
  await takeBack(tx, network, waiting);
  return changeHeld(tx, network, nonces, decide);
}

/** {@link changeVersions} without the roll-back, for what stores no block and no end. */
export async function changeHeld(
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
  await writeVersions(tx, changes);
  return changes.length;
}

/** A version as it is written. `forkHeight`: no note of a block above it stays, and one that was looked for has news. */
type EvmWrite = EvmFollowedVersion & EvmDue & { isChanged: boolean; forkHeight?: number };

const NOTES_LEFT = (column: string) =>
  `"${column}" = CASE WHEN o."${column}" > v."forkHeight" THEN NULL ELSE o."${column}" END`;

async function writeVersions(tx: Queryable, changes: readonly EvmWrite[]): Promise<void> {
  if (changes.length === 0) {
    return;
  }
  const lookMs = `coalesce(v."lookMs", CASE WHEN v."forkHeight" IS NOT NULL AND o."next_look_at" IS NOT NULL THEN 0 END)`;
  await tx.query(
    `UPDATE "evm_outgoing_transaction" o SET "status" = v."status", "height" = v."height",
       "ended_height" = v."endedHeight", ${PAYMENT_BLOCK_COLUMNS.noted.map(NOTES_LEFT).join(', ')},
       "broadcast_at" = CASE WHEN v."sent" THEN coalesce(o."broadcast_at", clock_timestamp()) END,
       "ended_at" = CASE WHEN v."status" NOT IN (${LIVE_STATES_SQL})
         THEN coalesce(o."ended_at", clock_timestamp()) END,
       "next_attempt_at" = CASE WHEN v."status" NOT IN (${LIVE_STATES_SQL}) THEN NULL
         WHEN v."sendMs" IS NOT NULL THEN clock_timestamp() + v."sendMs" * interval '1 millisecond'
         WHEN v."isChanged" AND v."status" = 'broadcast' THEN NULL ELSE o."next_attempt_at" END,
       "next_look_at" = CASE WHEN v."status" NOT IN (${LIVE_STATES_SQL}) THEN NULL
         WHEN ${lookMs} IS NOT NULL THEN ${newsAt('o."next_look_at"', lookMs)}
         ELSE o."next_look_at" END,
       "is_told" = o."is_told" OR coalesce(${lookMs} = 0, false),
       "updated_at" = greatest(o."updated_at", clock_timestamp())
     FROM jsonb_to_recordset($1::jsonb) AS v("id" bigint, "status" text, "height" bigint, "endedHeight" bigint,
       "sent" boolean, "isChanged" boolean, "sendMs" float, "lookMs" float, "forkHeight" bigint)
     WHERE o."id" = v."id"`,
    [JSON.stringify(changes)],
  );
}

/**
 * Payments one transaction takes back: with all versions each can have, 500 rows. So it holds its rows only for some
 * hundredths of a second, and a version queued meanwhile adds none to what it may write.
 */
export const ROLL_BACK_PAYMENTS = 20;

/** A payment that waits for its roll-back: nothing above this height is valid. */
type Waiting = EvmNonce & { forkHeight: number };
const WAITING = `r."from", r."nonce"::text AS "nonce", r."fork_height"::float AS "forkHeight"`;

/**
 * Every column of a payment that holds the height of a block. `decided`: the block a version is in or ended by, taken
 * back with its state (`reorganised`). `noted`: a block that only made it due or is being waited for. What an address
 * counted for its payments stands beside them in `evm_address`, `chain_nonce` with `chain_nonce_height`.
 */
export const PAYMENT_BLOCK_COLUMNS = {
  decided: ['height', 'ended_height'],
  noted: ['nonce_height', 'named_height', 'ahead_height'],
} as const;

const isAnyAbove = (columns: readonly string[]): string =>
  columns.map((column) => `o."${column}" > $2::bigint`).join(' OR ');

/**
 * Marks every payment the blocks above the last valid one said something of ({@link PAYMENT_BLOCK_COLUMNS}), and every
 * live one of an address whose nonce was counted there: right before the head of the reorg is stored, and in the
 * transaction that stores it for what the old head brought meanwhile (`EvmStore.saveHead`). From the commit on everybody
 * goes by what is left of it (`VERSIONS_NOW`), and the accounts are told: one short row a payment, however many versions it
 * has, and none for one that is marked already. {@link takeBackPart} writes the versions afterwards. Before the nonces of the addresses
 * go, as it finds payments by them.
 */
export async function markRollBack(tx: Queryable, network: EvmNetworkId, forkHeight: number): Promise<void> {
  await tx.query(
    `INSERT INTO "evm_payment_roll_back" AS r ("network_id", "from", "nonce", "fork_height")
     SELECT $1::text, gone."from", gone."nonce", $2::bigint FROM (
       SELECT o."from", o."nonce" FROM "evm_outgoing_transaction" o
       WHERE o."network_id" = $1 AND o."status" <> 'rejected' AND (${isAnyAbove(PAYMENT_BLOCK_COLUMNS.decided)})
       UNION
       SELECT o."from", o."nonce" FROM "evm_outgoing_transaction" o
       WHERE o."network_id" = $1 AND o."status" IN (${LIVE_STATES_SQL}) AND (${isAnyAbove(PAYMENT_BLOCK_COLUMNS.noted)})
       UNION
       SELECT o."from", o."nonce" FROM "evm_address" e
       JOIN "evm_outgoing_transaction" o ON o."network_id" = e."network_id" AND o."from" = e."address"
       WHERE e."network_id" = $1 AND e."chain_nonce_height" > $2::bigint AND o."status" IN (${LIVE_STATES_SQL})
     ) gone ORDER BY gone."from", gone."nonce"
     ON CONFLICT ("network_id", "from", "nonce") DO UPDATE SET "fork_height" = EXCLUDED."fork_height"
       WHERE r."fork_height" > EXCLUDED."fork_height"`,
    [network, forkHeight],
  );
}

/**
 * Takes back the next payments that wait for it, and answers how many; fewer than {@link ROLL_BACK_PAYMENTS} when none is
 * left. One somebody else takes back right now is left to them. A stop loses nothing: what is not written is still
 * marked.
 */
export async function takeBackPart(tx: Queryable, network: EvmNetworkId): Promise<number> {
  const waiting = await tx.query<Waiting>(
    `SELECT ${WAITING} FROM "evm_payment_roll_back" r WHERE r."network_id" = $1
     ORDER BY r."from", r."nonce" LIMIT ${ROLL_BACK_PAYMENTS} FOR UPDATE SKIP LOCKED`,
    [network],
  );
  await takeBack(tx, network, waiting);
  return waiting.length;
}

/**
 * The one place that writes what a reorg left of payments, whose marks are locked: every version a gone block had decided
 * is open again, also the ones another version or another transaction had replaced, and every note of such a block goes.
 * Every live version has news and is looked for at once, but one that no node can have yet; the same news above the fork,
 * also at the same height, make it due again. It only opens: no payment ends here and nothing reserved is released, so it
 * needs no proof.
 */
async function takeBack(tx: Queryable, network: EvmNetworkId, waiting: readonly Waiting[]): Promise<void> {
  if (waiting.length === 0) {
    return;
  }
  const byNonce = await versionsByNonce(tx, network, waiting, true);
  const changes = waiting.flatMap(({ forkHeight, ...nonce }) => {
    const before = byNonce.get(keyOf(nonce)) ?? [];
    const versions = afterEvent(before, { type: 'reorganised', forkHeight });
    const isOpened = versions.some((version, at) => version !== before[at]);
    return versions.flatMap((version, at): EvmWrite[] => {
      const isLive = version.status === 'queued' || version.status === 'broadcast';
      const due: EvmDue = !isOpened ? {} : version.status === 'queued' ? { sendMs: 0 } : { lookMs: 0 };
      return isLive ? [{ ...version, ...due, isChanged: version !== before[at], forkHeight }] : [];
    });
  });
  await writeVersions(tx, changes);
  await tx.query(`DELETE FROM "evm_payment_roll_back" WHERE ${OF_NONCES}`, [network, json(waiting)]);
}
