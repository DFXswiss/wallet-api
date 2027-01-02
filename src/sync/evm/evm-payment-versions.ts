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

/** What becomes of the versions of one nonce. */
export type EvmChange = {
  versions: readonly EvmFollowedVersion[];
  /** When a version is looked at again: in this many milliseconds, never (null), or as it was (undefined). */
  nextMs: (version: EvmFollowedVersion, isChanged: boolean) => number | null | undefined;
};

/** The versions of these nonces that were not rejected, per nonce. With `isLocked` nobody else changes them meanwhile. */
export async function readVersions(
  tx: Queryable,
  network: EvmNetworkId,
  nonces: readonly EvmNonce[],
  isLocked: boolean,
): Promise<EvmFollowedVersion[][]> {
  const rows = await tx.query<Row>(
    `SELECT "id"::text AS "id", "from", "nonce"::text AS "nonce", "version", "status", "height"::text AS "height",
       "ended_height"::text AS "endedHeight", "broadcast_at" IS NOT NULL AS "sent", "sends",
       greatest(0, coalesce(extract(epoch FROM "sending_until" - clock_timestamp()) * 1000, 0))::float AS "sendingMs"
     FROM "evm_outgoing_transaction"
     WHERE "network_id" = $1 AND "status" <> 'rejected' AND ("from", "nonce") IN (
       SELECT k."from", k."nonce" FROM jsonb_to_recordset($2::jsonb) AS k("from" text, "nonce" bigint)
     ) ORDER BY "id"${isLocked ? ' FOR UPDATE' : ''}`,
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
    const { versions, nextMs } = decide(before);
    return versions.flatMap((version, at) => {
      const isChanged = version !== before[at];
      const next = nextMs(version, isChanged);
      return isChanged || next !== undefined
        ? [{ ...version, keepsNext: next === undefined, nextMs: next ?? null }]
        : [];
    });
  });
  if (changes.length > 0) {
    await tx.query(
      `UPDATE "evm_outgoing_transaction" o SET "status" = v."status", "height" = v."height",
         "ended_height" = v."endedHeight",
         "broadcast_at" = CASE WHEN v."sent" THEN coalesce(o."broadcast_at", clock_timestamp()) END,
         "ended_at" = CASE WHEN v."status" NOT IN (${LIVE_STATES_SQL})
           THEN coalesce(o."ended_at", clock_timestamp()) END,
         "next_attempt_at" = CASE WHEN v."keepsNext" THEN o."next_attempt_at"
           ELSE clock_timestamp() + v."nextMs" * interval '1 millisecond' END,
         "updated_at" = greatest(o."updated_at", clock_timestamp())
       FROM jsonb_to_recordset($1::jsonb) AS v("id" bigint, "status" text, "height" bigint, "endedHeight" bigint,
         "sent" boolean, "keepsNext" boolean, "nextMs" float)
       WHERE o."id" = v."id"`,
      [JSON.stringify(changes)],
    );
  }
  return changes.length;
}

/** Payments one statement of a reorg takes back, so none of them takes long. */
export const ROLL_BACK_PAYMENTS = 2_000;

/**
 * Takes the payments back to the last block that is still valid: every version a block above it had decided, also the
 * ones another version or another transaction had replaced. All that are open again are due at once.
 */
export async function rollBackPayments(tx: Queryable, network: EvmNetworkId, forkHeight: number): Promise<void> {
  let rows: EvmNonce[];
  do {
    rows = await tx.query<EvmNonce>(
      `SELECT "from", "nonce"::text AS "nonce" FROM "evm_outgoing_transaction"
       WHERE "network_id" = $1 AND "status" <> 'rejected' AND ("height" > $2 OR "ended_height" > $2)
       ORDER BY "id" LIMIT ${ROLL_BACK_PAYMENTS}`,
      [network, forkHeight],
    );
    if (rows.length > 0) {
      await changeVersions(tx, network, rows, (versions) => ({
        versions: afterEvent(versions, { type: 'reorganised', forkHeight }),
        nextMs: ({ status }) => (status === 'queued' || status === 'broadcast' ? 0 : undefined),
      }));
    }
  } while (rows.length === ROLL_BACK_PAYMENTS);
}
