import type { Hex } from '../../evm/evm-hex';
import type { EvmNetworkId } from '../../evm/evm-networks';
import { EvmOpenRow, OPEN_VERSIONS_JSON, openVersionOf } from '../../evm/evm-open-versions';
import { ESTIMATE_SECONDS, EvmEstimate, EvmOpenVersion } from '../../evm/evm-payment';
import {
  EvmFollowedVersion,
  EvmPaymentKind,
  afterEvent,
  nextStep,
  sendEvent,
  settled,
} from '../../evm/evm-payment-states';
import type { Queryable, SyncDatabase } from '../database';
import { lockHead } from './evm-ledger-store';
import { EvmChange, EvmNonce, changeVersions, readVersions } from './evm-payment-versions';
import type { EvmBlock } from './evm-provider';

/** A payment that waits for its estimate. Amounts are decimal strings. */
export type EvmEstimating = {
  id: string;
  from: Hex;
  nonce: string;
  kind: EvmPaymentKind;
  action: string;
  params: unknown;
  maxFee: string;
  priorityFee: string | null;
  replacedCall: { to: Hex; value: string; data: Hex } | null;
  replacedResult: unknown;
  ageMs: number;
};

/** A signed payment the broadcaster has to do something with. */
export type EvmOutgoing = {
  id: string;
  hash: Hex;
  raw: Hex;
  from: Hex;
  nonce: string;
  kind: EvmPaymentKind;
  action: string;
  result: unknown;
  callTo: Hex;
  callValue: string;
  callData: Hex;
  status: 'queued' | 'broadcast' | 'replaced';
  attempts: number;
  height: string | null;
  ageMs: number;
  /** The block its address is read up to; null before the first time. */
  syncedHeight: string | null;
  /** The nonce the chain counts for the address, as it was read last. */
  addressNonce: string | null;
};

/** The answer to an attempt. `nextMs`: when the payment is looked at again, null for never. */
export type EvmSendOutcome = { event: ReturnType<typeof sendEvent>; nextMs: number | null; error: string | null };

/** One version, with what all versions of its payment share. */
export type EvmVersionOf = EvmNonce & { id: string };
export type EvmBlockRef = Pick<EvmBlock, 'height' | 'hash'>;

/** How long a payment that was replaced is still looked for: a receipt of ours always wins. */
const REPLACED_HOURS = 24;

const OUTGOING = `SELECT o."id"::text AS "id", o."hash", o."raw", o."from", o."nonce"::text AS "nonce", p."kind",
    o."action", o."result", o."call_to" AS "callTo", o."call_value"::text AS "callValue", p."call_data" AS "callData",
    o."status", o."attempts", o."height"::text AS "height",
    (extract(epoch FROM clock_timestamp() - o."created_at") * 1000)::float AS "ageMs",
    e."synced_height"::text AS "syncedHeight", e."nonce"::text AS "addressNonce"
  FROM "evm_outgoing_transaction" o JOIN "evm_prepared_payment" p ON p."id" = o."prepare_id"
  LEFT JOIN "evm_address" e ON e."network_id" = o."network_id" AND e."address" = o."from"`;
const DUE = `o."next_attempt_at" <= clock_timestamp()`;
const UPDATED = `"updated_at" = greatest("updated_at", clock_timestamp())`;
const inMs = (param: string) => `clock_timestamp() + ${param}::float * interval '1 millisecond'`;

/**
 * The payments as the sync service reads and follows them (docs/evm-foundation.md, sections 6 and 9). What becomes of a
 * version is decided in `src/evm/evm-payment-states.ts` alone.
 */
export class EvmPaymentSyncStore {
  constructor(private readonly db: Pick<SyncDatabase, 'query' | 'transaction'>) {}

  /** The payments that wait for an estimate anybody still waits for, oldest first. */
  estimating(network: EvmNetworkId, limit: number): Promise<EvmEstimating[]> {
    return this.db.query<EvmEstimating>(
      `SELECT p."id", p."from", p."nonce"::text AS "nonce", p."kind", p."action", p."params",
         p."max_fee"::text AS "maxFee", p."priority_fee"::text AS "priorityFee", r."result" AS "replacedResult",
         CASE WHEN r."id" IS NOT NULL THEN
           jsonb_build_object('to', r."call_to", 'value', r."call_value"::text, 'data', r."call_data") END AS "replacedCall",
         (extract(epoch FROM clock_timestamp() - p."created_at") * 1000)::float AS "ageMs"
       FROM "evm_prepared_payment" p LEFT JOIN "evm_prepared_payment" r ON r."id" = p."replaces_id"
       WHERE p."state" = 'estimating' AND p."network_id" = $1 AND p."expires_at" > clock_timestamp()
         AND p."created_at" > clock_timestamp() - make_interval(secs => ${ESTIMATE_SECONDS})
       ORDER BY p."created_at" LIMIT $2`,
      [network, limit],
    );
  }

  /** What the address holds and what its other open payments take, both of one moment, and the contracts of the registry. */
  async funds(
    network: EvmNetworkId,
    address: Hex,
    nonce: string,
  ): Promise<{ balances: Map<string, bigint>; open: EvmOpenVersion[]; contracts: Map<string, Hex | null> }> {
    type Asset = { id: string; contract: Hex | null; amount: string | null };
    const [{ assets, open }] = await this.db.query<{ assets: Asset[]; open: EvmOpenRow[] }>(
      `SELECT coalesce((
         SELECT jsonb_agg(jsonb_build_object('id', w."id", 'contract', lower(w."contract_address"),
           'amount', b."amount"::text))
         FROM "wallet_asset" w
         LEFT JOIN "evm_balance" b ON b."network_id" = $1 AND b."address" = $2 AND b."asset_id" = w."id"
         WHERE w."network_id" = $1
       ), '[]'::jsonb) AS "assets", ${OPEN_VERSIONS_JSON} AS "open"`,
      [network, address, nonce],
    );
    return {
      balances: new Map(assets.map(({ id, amount }) => [id, BigInt(amount ?? 0)])),
      open: open.map(openVersionOf),
      contracts: new Map(assets.map(({ id, contract }) => [id, contract])),
    };
  }

  /** Stores an estimate, unless the payment has ended or got one meanwhile. */
  async saveEstimate(id: string, estimate: EvmEstimate): Promise<void> {
    const { refusal, gasLimit, l1Fee, call, result, signingHash } = estimate;
    await this.db.query(
      `UPDATE "evm_prepared_payment" SET "state" = $2, "refusal" = $3::jsonb, "gas_limit" = $4, "l1_fee" = $5,
         "call_to" = $6, "call_value" = $7, "call_data" = $8, "result" = $9::jsonb, "signing_hash" = $10
       WHERE "id" = $1 AND "state" = 'estimating' AND "expires_at" > clock_timestamp()`,
      [
        id,
        refusal === null ? 'prepared' : 'refused',
        refusal === null ? null : JSON.stringify(refusal),
        gasLimit?.toString() ?? null,
        l1Fee?.toString() ?? null,
        call?.to ?? null,
        call?.value.toString() ?? null,
        call?.data ?? null,
        refusal === null ? JSON.stringify(result) : null,
        signingHash ?? null,
      ],
    );
  }

  /**
   * Takes the next payment that is due to be sent and notes the attempt before it is made; the attempts it answers are
   * those before. `backoffMs` is the pause after the first attempt; it doubles up to `maxBackoffMs`.
   */
  async takeQueued(network: EvmNetworkId, backoffMs: number, maxBackoffMs: number): Promise<EvmOutgoing | null> {
    const [taken] = await this.db.query<{ id: string }>(
      `UPDATE "evm_outgoing_transaction" SET "attempts" = "attempts" + 1, ${UPDATED},
         "next_attempt_at" = ${inMs('least($2::float * 2 ^ least("attempts", 30), $3::float)')}
       WHERE "id" = (
         SELECT "id" FROM "evm_outgoing_transaction" o WHERE o."network_id" = $1 AND o."status" = 'queued' AND ${DUE}
         ORDER BY o."next_attempt_at", o."id" LIMIT 1
       ) RETURNING "id"::text AS "id"`,
      [network, backoffMs, maxBackoffMs],
    );
    if (!taken) {
      return null;
    }
    const [row] = await this.db.query<EvmOutgoing>(`${OUTGOING} WHERE o."id" = $1`, [taken.id]);
    return { ...row, attempts: row.attempts - 1 };
  }

  /** What the broadcaster may do with a version by now, seen with every other version of its payment. */
  async nextStep(network: EvmNetworkId, payment: EvmOutgoing): Promise<ReturnType<typeof nextStep>> {
    const [versions = []] = await readVersions(this.db, network, [payment], false);
    return nextStep(versions, payment.id);
  }

  /** Ends the versions of a payment another version of which has ended in a block. */
  async settle(network: EvmNetworkId, payment: EvmOutgoing): Promise<void> {
    await this.db.transaction((tx) =>
      changeVersions(tx, network, [payment], (versions) => ({
        versions: settled(versions),
        nextMs: NEVER_WHEN_CHANGED,
      })),
    );
  }

  /** Stores the answer to an attempt. What was found out meanwhile stays. */
  async saveSent(network: EvmNetworkId, payment: EvmOutgoing, outcome: EvmSendOutcome): Promise<void> {
    const { event, nextMs, error } = outcome;
    await this.db.transaction(async (tx) => {
      await changeVersions(tx, network, [payment], (versions) => ({
        versions: afterEvent(versions, event),
        nextMs: (_version, isChanged) => (isChanged ? nextMs : undefined),
      }));
      await tx.query(`UPDATE "evm_outgoing_transaction" SET "last_error" = $2, ${UPDATED} WHERE "id" = $1`, [
        payment.id,
        error,
      ]);
    });
  }

  /** No definite answer, or no attempt at all (`isAttempt` false): the version stays queued. */
  async saveUnsent(id: string, outcome: { nextMs: number; error: string | null; isAttempt: boolean }): Promise<void> {
    await this.db.query(
      `UPDATE "evm_outgoing_transaction" SET "last_error" = $2, "attempts" = "attempts" - $4::integer,
         "next_attempt_at" = ${inMs('$3')}, ${UPDATED}
       WHERE "id" = $1 AND "status" = 'queued'`,
      [id, outcome.error, outcome.nextMs, outcome.isAttempt ? 0 : 1],
    );
  }

  /**
   * Takes over the block of each payment the address data names in one: whoever read the sender of a block found it. Also
   * of one whose answer never came, and of one that was given up as replaced. Nothing is asked of the provider. Answers
   * how many; none when a reorg took the head meanwhile.
   */
  followBlocks(network: EvmNetworkId, head: EvmBlock): Promise<number> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, network, head))) {
        return 0;
      }
      const found = await tx.query<EvmNonce & { id: string; height: string }>(
        `SELECT o."id"::text AS "id", o."from", o."nonce"::text AS "nonce", t."height"::text AS "height"
         FROM "evm_outgoing_transaction" o
         JOIN "evm_transaction" t ON t."network_id" = o."network_id" AND t."hash" = o."hash" AND t."height" IS NOT NULL
         WHERE o."network_id" = $1 AND o."next_attempt_at" IS NOT NULL AND o."height" IS NULL`,
        [network],
      );
      if (found.length === 0) {
        return 0;
      }
      const heights = new Map(found.map(({ id, height }) => [id, Number(height)]));
      return changeVersions(tx, network, found, (versions) => ({
        versions: versions
          .filter(({ id }) => heights.has(id))
          .reduce<readonly EvmFollowedVersion[]>(
            (now, { id }) => afterEvent(now, { type: 'mined', id, height: heights.get(id) }),
            versions,
          ),
        nextMs: DUE_WHEN_CHANGED,
      }));
    });
  }

  /** Stores the block a receipt named. False when it is not, or not anymore, a block of the chain the head belongs to. */
  saveHeight(network: EvmNetworkId, head: EvmBlock, payment: EvmVersionOf, block: EvmBlockRef): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockBlock(tx, network, head, block))) {
        return false;
      }
      await changeVersions(tx, network, [payment], (versions) => ({
        versions: afterEvent(versions, { type: 'mined', id: payment.id, height: block.height }),
        nextMs: DUE_WHEN_CHANGED,
      }));
      return true;
    });
  }

  /**
   * Takes the next payment in a block of this height or below, whose outcome is decided now, and notes the attempt
   * before it is made: the one that was not tried for the longest time comes first, so none that fails keeps the others
   * back. It is due again after `pauseMs`.
   */
  async takeConfirmable(network: EvmNetworkId, height: number, pauseMs: number): Promise<EvmOutgoing | null> {
    const [taken] = await this.db.query<{ id: string }>(
      `UPDATE "evm_outgoing_transaction" SET "next_attempt_at" = ${inMs('$3')}, ${UPDATED}
       WHERE "id" = (
         SELECT "id" FROM "evm_outgoing_transaction" o
         WHERE o."network_id" = $1 AND o."status" = 'broadcast' AND o."height" <= $2 AND ${DUE}
         ORDER BY o."next_attempt_at", o."id" LIMIT 1
       ) RETURNING "id"::text AS "id"`,
      [network, height, pauseMs],
    );
    if (!taken) {
      return null;
    }
    const [row] = await this.db.query<EvmOutgoing>(`${OUTGOING} WHERE o."id" = $1`, [taken.id]);
    return row;
  }

  /** The sent payments in no block that are due to be looked for, and the replaced ones. */
  unseen(network: EvmNetworkId, limit: number): Promise<EvmOutgoing[]> {
    return this.db.query<EvmOutgoing>(
      `${OUTGOING} WHERE o."network_id" = $1 AND o."status" IN ('broadcast', 'replaced') AND o."height" IS NULL
         AND ${DUE} ORDER BY o."next_attempt_at", o."id" LIMIT $2`,
      [network, limit],
    );
  }

  /** The payment is in no block: it is looked for again. */
  async saveUnseen(id: string, nextMs: number): Promise<void> {
    await this.db.query(
      `UPDATE "evm_outgoing_transaction" SET ${UPDATED},
         "next_attempt_at" = CASE WHEN "ended_at" IS NULL OR "ended_at" > now() - interval '${REPLACED_HOURS} hours'
           THEN ${inMs('$2')} END
       WHERE "id" = $1 AND "status" IN ('broadcast', 'replaced') AND "height" IS NULL`,
      [id, nextMs],
    );
  }

  /**
   * Ends a payment at its block of confirmed depth, and with it every other version of its nonce. None is looked for
   * anymore: the nonce is used for good. False when the block is not one of the chain the head belongs to.
   */
  end(
    network: EvmNetworkId,
    head: EvmBlock,
    payment: EvmVersionOf,
    status: 'confirmed' | 'reverted',
    block: EvmBlockRef,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockBlock(tx, network, head, block))) {
        return false;
      }
      await changeVersions(tx, network, [payment], (versions) => ({
        versions: afterEvent(versions, { type: 'ended', id: payment.id, height: block.height, status }),
        nextMs: NEVER_WHEN_CHANGED,
      }));
      return true;
    });
  }

  /** All versions of a nonce that a node can have. */
  versionsOf(
    network: EvmNetworkId,
    { from, nonce }: EvmOutgoing,
  ): Promise<Pick<EvmOutgoing, 'id' | 'hash' | 'from' | 'nonce'>[]> {
    return this.db.query(
      `SELECT "id"::text AS "id", "hash", "from", "nonce"::text AS "nonce" FROM "evm_outgoing_transaction"
       WHERE "network_id" = $1 AND "from" = $2 AND "nonce" = $3 AND "status" <> 'rejected' ORDER BY "version"`,
      [network, from, nonce],
    );
  }

  /**
   * Another transaction had used the nonce of these payments at this block of confirmed depth: they are replaced, and
   * looked for another day. False when the block is not one of the chain the head belongs to.
   */
  replace(
    network: EvmNetworkId,
    head: EvmBlock,
    payment: EvmNonce,
    nextMs: number,
    block: EvmBlockRef,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockBlock(tx, network, head, block))) {
        return false;
      }
      await changeVersions(tx, network, [payment], (versions) => ({
        versions: afterEvent(versions, { type: 'overtaken', height: block.height }),
        nextMs: (_version, isChanged) => (isChanged ? nextMs : undefined),
      }));
      return true;
    });
  }

  /**
   * How many wait for a node and for a block, the age of the oldest queued one, and when the next one is due. One in a
   * block waits for a head until that block has the confirmed depth, which `confirmedHeight` has (null without a head).
   */
  async pending(
    network: EvmNetworkId,
    confirmedHeight: number | null,
  ): Promise<{ queued: number; broadcast: number; oldestSeconds: number; nextMs: number | null }> {
    const [row] = await this.db.query<{
      queued: number;
      broadcast: number;
      oldestSeconds: number;
      nextMs: number | null;
    }>(
      `SELECT count(*) FILTER (WHERE "status" = 'queued')::integer AS "queued",
         count(*) FILTER (WHERE "status" = 'broadcast')::integer AS "broadcast",
         coalesce(extract(epoch FROM now() - min("created_at") FILTER (WHERE "status" = 'queued')), 0)::float
           AS "oldestSeconds",
         (extract(epoch FROM min("next_attempt_at") FILTER (WHERE "height" IS NULL OR "height" <= $2::bigint)
           - clock_timestamp()) * 1000)::float AS "nextMs"
       FROM "evm_outgoing_transaction" WHERE "network_id" = $1 AND "next_attempt_at" IS NOT NULL`,
      [network, confirmedHeight],
    );
    return row;
  }
}

/** A version that got a block is due as soon as that has the confirmed depth. */
const DUE_WHEN_CHANGED: EvmChange['nextMs'] = (_version, isChanged) => (isChanged ? 0 : undefined);
/** Only a reorg can bring news of a version that ended with the nonce. */
const NEVER_WHEN_CHANGED: EvmChange['nextMs'] = (_version, isChanged) => (isChanged ? null : undefined);

/**
 * {@link lockHead}, and that no checkpoint of the head job names another block at this height: what a provider says of a
 * block that is not on the chain of the head is not stored.
 */
async function lockBlock(tx: Queryable, network: EvmNetworkId, head: EvmBlock, block: EvmBlockRef): Promise<boolean> {
  if (!(await lockHead(tx, network, head))) {
    return false;
  }
  const others = await tx.query(
    `SELECT 1 FROM "evm_block" WHERE "network_id" = $1 AND "height" = $2 AND "hash" <> $3`,
    [network, block.height, block.hash],
  );
  return others.length === 0;
}
