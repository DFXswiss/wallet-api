import type { EvmOpenVersion } from './evm-payment';
import { ENDED_IN_BLOCK_SQL, LIVE_STATES_SQL } from './evm-payment-states';

export type EvmOpenRow = { nonce: string; action: string; result: unknown; value: string; feeCeiling: string };

/**
 * The versions of an address whose cost its stored balances do not show: queued, sent, or in a block after the one the
 * balances were read at. The last holds for an ended one too: a payment is followed by its receipt, so it can be
 * confirmed while the read of its address fails and the stored balance still has what it took. `$1` is the network, `$2`
 * the address, `$3` a nonce to leave out (null for none), that of a payment being replaced. wallet-api and the sync
 * service read them for the same check of the funds. The states are those of `evm-payment-states.ts`.
 */
export const OPEN_VERSIONS = `SELECT o."nonce"::text AS "nonce", o."action", o."result",
    o."call_value"::text AS "value", o."fee_ceiling"::text AS "feeCeiling"
  FROM "evm_outgoing_transaction" o
  LEFT JOIN "evm_address" e ON e."network_id" = o."network_id" AND e."address" = o."from"
  WHERE o."network_id" = $1 AND o."from" = $2 AND o."nonce" IS DISTINCT FROM $3::bigint
    AND ((o."status" IN (${LIVE_STATES_SQL}) AND o."height" IS NULL)
      OR (o."status" IN (${LIVE_STATES_SQL}, ${ENDED_IN_BLOCK_SQL})
        AND o."height" > coalesce(e."synced_height", 0)))`;

/**
 * {@link OPEN_VERSIONS} as one value of a larger statement. Balances and versions have to come from one statement, which
 * sees one moment: read one after the other, a payment that gets into its block in between is in neither of them.
 */
export const OPEN_VERSIONS_JSON = `coalesce((SELECT jsonb_agg(to_jsonb(v)) FROM (${OPEN_VERSIONS}) v), '[]'::jsonb)`;

export const openVersionOf = (row: EvmOpenRow): EvmOpenVersion => ({
  ...row,
  nonce: BigInt(row.nonce),
  value: BigInt(row.value),
  feeCeiling: BigInt(row.feeCeiling),
});
