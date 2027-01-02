import type { EvmFunds, EvmOpenVersion } from './evm-payment';
import { ENDED_IN_BLOCK_SQL, LIVE_STATES_SQL, VERSIONS_NOW } from './evm-payment-states';

// What both services read for the check of the funds of an address (docs/evm-foundation.md, section 9, "What can be
// spent"). `$1` is the network, `$2` the address, `$3` a nonce to leave out (null for none), that of a payment being
// replaced, and `$4` the native asset of the network.

export type EvmOpenRow = { nonce: string; action: string; result: unknown; value: string; feeCeiling: string };
/** A stored balance, or an asset of the registry without one (`amount` null). */
export type EvmBalanceRow = { id: string; amount: string | null; unread: boolean };

/**
 * The versions of an address whose cost its stored balances do not show: queued, sent, or in a block after the one the
 * balances were read at, which the row of the native coin names: every read writes it. The height the address is known up
 * to says nothing of it: it also moves without a read. The last holds for an ended version too: a payment is followed by
 * its receipt, so it can be confirmed while the read of its address fails and the stored balance still has what it took.
 * The states are those of `evm-payment-states.ts`.
 */
const OPEN_VERSIONS = `SELECT o."nonce"::text AS "nonce", o."action", o."result",
    o."call_value"::text AS "value", o."fee_ceiling"::text AS "feeCeiling"
  FROM ${VERSIONS_NOW} o
  LEFT JOIN "evm_balance" n ON n."network_id" = o."network_id" AND n."address" = o."from" AND n."asset_id" = $4
  WHERE o."network_id" = $1 AND o."from" = $2 AND o."nonce" IS DISTINCT FROM $3::bigint
    AND ((o."status" IN (${LIVE_STATES_SQL}) AND o."height" IS NULL)
      OR (o."status" IN (${LIVE_STATES_SQL}, ${ENDED_IN_BLOCK_SQL})
        AND o."height" > coalesce(n."height", 0)))`;

/**
 * The open versions as one value of a larger statement. Balances and versions have to come from one statement, which
 * sees one moment: read one after the other, a payment that gets into its block in between is in neither of them.
 */
export const OPEN_VERSIONS_JSON = `coalesce((SELECT jsonb_agg(to_jsonb(v)) FROM (${OPEN_VERSIONS}) v), '[]'::jsonb)`;

/**
 * Whether the balance row `b` is no evidence of what the address holds: its asset did not answer at the last read, so
 * what is stored is older than the open versions are counted from, or a reorg took the block of that read back (then the
 * address is known only up to a block below it).
 */
export const BALANCE_UNREAD = `(b."asset_id" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "evm_balance" n
    JOIN "evm_address" e ON e."network_id" = n."network_id" AND e."address" = n."address"
    WHERE n."network_id" = $1 AND n."address" = $2 AND n."asset_id" = $4
      AND n."height" = b."height" AND n."height" <= e."synced_height"
  ))`;

const openVersionOf = (row: EvmOpenRow): EvmOpenVersion => ({
  ...row,
  nonce: BigInt(row.nonce),
  value: BigInt(row.value),
  feeCeiling: BigInt(row.feeCeiling),
});

/** The funds of these rows. Without a row of the native coin the address was never read. */
export const fundsOf = (
  { assets, open }: { assets: readonly EvmBalanceRow[]; open: readonly EvmOpenRow[] },
  nativeAssetId: string,
): EvmFunds => {
  const unread = new Set(assets.filter((row) => row.unread).map(({ id }) => id));
  if (!assets.some(({ id, amount }) => id === nativeAssetId && amount !== null)) {
    unread.add(nativeAssetId);
  }
  return {
    nativeAssetId,
    balances: new Map(assets.map(({ id, amount }) => [id, BigInt(amount ?? 0)])),
    unread,
    open: open.map(openVersionOf),
  };
};

/** The same text for the same funds, so a decision made after a wait can see whether they are still the same. */
export const fundsText = ({ balances, unread, open }: EvmFunds): string =>
  JSON.stringify(
    [[...balances].sort(), [...unread].sort(), open.map((version) => text(version)).sort()],
    (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
  );

const text = ({ nonce, action, result, value, feeCeiling }: EvmOpenVersion): string =>
  [nonce, action, JSON.stringify(result), value, feeCeiling].join('/');
