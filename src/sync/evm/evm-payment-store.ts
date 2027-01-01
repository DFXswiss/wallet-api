import type { EvmActionCall } from '../../evm/actions/evm-action';
import type { Hex } from '../../evm/evm-hex';
import type { EvmNetworkId } from '../../evm/evm-networks';
import { EvmOpenRow, OPEN_VERSIONS, openVersionOf } from '../../evm/evm-open-versions';
import { ESTIMATE_SECONDS, EvmEstimate, EvmOpenVersion, EvmPaymentKind } from '../../evm/evm-payment';
import type { SyncDatabase } from '../database';
import { lockHead } from './evm-ledger-store';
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

/** What becomes of a payment that was sent, or not. `nextMs`: when it is looked at again. */
export type EvmSendOutcome =
  | { status: 'broadcast'; nextMs: number; error: string | null }
  | { status: 'rejected'; error: string }
  | { status: 'queued'; nextMs: number; error: string; isAttempt: boolean };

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

/** The payments as the sync service reads and follows them (docs/evm-foundation.md, sections 6 and 9). */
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

  /** What the address holds, what its other open payments take, and the contracts of the registry. */
  async funds(
    network: EvmNetworkId,
    address: Hex,
    nonce: string,
  ): Promise<{ balances: Map<string, bigint>; open: EvmOpenVersion[]; contracts: Map<string, Hex | null> }> {
    const assets = await this.db.query<{ id: string; contract: Hex | null; amount: string | null }>(
      `SELECT w."id", lower(w."contract_address") AS "contract", b."amount"::text AS "amount" FROM "wallet_asset" w
       LEFT JOIN "evm_balance" b ON b."network_id" = $1 AND b."address" = $2 AND b."asset_id" = w."id"
       WHERE w."network_id" = $1`,
      [network, address],
    );
    const open = await this.db.query<EvmOpenRow>(OPEN_VERSIONS, [network, address, nonce]);
    return {
      balances: new Map(assets.map(({ id, amount }) => [id, BigInt(amount ?? 0)])),
      open: open.map(openVersionOf),
      contracts: new Map(assets.map(({ id, contract }) => [id, contract])),
    };
  }

  /** Stores an estimate, unless the payment has ended or got one meanwhile. */
  async saveEstimate(id: string, estimate: EvmEstimate): Promise<void> {
    const done: { call: EvmActionCall; result: unknown; signingHash: Hex } | null =
      estimate.refusal === null ? estimate : null;
    await this.db.query(
      `UPDATE "evm_prepared_payment" SET "state" = $2, "refusal" = $3::jsonb, "gas_limit" = $4, "l1_fee" = $5,
         "call_to" = $6, "call_value" = $7, "call_data" = $8, "result" = $9::jsonb, "signing_hash" = $10
       WHERE "id" = $1 AND "state" = 'estimating' AND "expires_at" > clock_timestamp()`,
      [
        id,
        done === null ? 'refused' : 'prepared',
        estimate.refusal === null ? null : JSON.stringify(estimate.refusal),
        estimate.gasLimit?.toString() ?? null,
        estimate.l1Fee?.toString() ?? null,
        done?.call.to ?? null,
        done?.call.value.toString() ?? null,
        done?.call.data ?? null,
        done === null ? null : JSON.stringify(done.result),
        done?.signingHash ?? null,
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

  /** Stores how an attempt went. A block that was found meanwhile stays. */
  async saveSent(id: string, outcome: EvmSendOutcome): Promise<void> {
    if (outcome.status === 'rejected') {
      await this.db.query(
        `UPDATE "evm_outgoing_transaction" SET "status" = 'rejected', "last_error" = $2, "next_attempt_at" = NULL,
           "ended_at" = clock_timestamp(), ${UPDATED} WHERE "id" = $1 AND "status" = 'queued'`,
        [id, outcome.error],
      );
      return;
    }
    const { status, nextMs, error } = outcome;
    const undo = outcome.status === 'queued' && !outcome.isAttempt ? 1 : 0;
    await this.db.query(
      `UPDATE "evm_outgoing_transaction" SET "status" = $2, "last_error" = $3, "attempts" = "attempts" - $5::integer,
         "broadcast_at" = CASE WHEN $2 = 'broadcast' THEN coalesce("broadcast_at", clock_timestamp()) END,
         "next_attempt_at" = ${inMs('$4')}, ${UPDATED}
       WHERE "id" = $1 AND "status" IN ('queued', 'broadcast')`,
      [id, status, error, nextMs, undo],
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
      const rows = await tx.query(
        `UPDATE "evm_outgoing_transaction" o SET ${FOUND('t."height"')}
         FROM "evm_transaction" t
         WHERE o."network_id" = $1 AND o."next_attempt_at" IS NOT NULL AND o."height" IS NULL
           AND t."network_id" = o."network_id" AND t."hash" = o."hash" AND t."height" IS NOT NULL
         RETURNING o."id"`,
        [network],
      );
      return rows.length;
    });
  }

  /** Stores the block a receipt named. */
  async saveHeight(network: EvmNetworkId, head: EvmBlock, id: string, height: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      if (await lockHead(tx, network, head)) {
        await tx.query(`UPDATE "evm_outgoing_transaction" o SET ${FOUND('$2::bigint')} WHERE o."id" = $1`, [
          id,
          height,
        ]);
      }
    });
  }

  /** The payments in a block of this height or below, whose outcome is decided now. */
  confirmable(network: EvmNetworkId, height: number, limit: number): Promise<EvmOutgoing[]> {
    return this.db.query<EvmOutgoing>(
      `${OUTGOING} WHERE o."network_id" = $1 AND o."status" = 'broadcast' AND o."height" <= $2
       ORDER BY o."height", o."id" LIMIT $3`,
      [network, height, limit],
    );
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
       WHERE "id" = $1 AND "status" IN ('broadcast', 'replaced')`,
      [id, nextMs],
    );
  }

  /**
   * Ends a payment at a block of confirmed depth, and with it every other version of its nonce. The others are not looked
   * for anymore: the nonce is used for good. False when a reorg took the head meanwhile.
   */
  end(network: EvmNetworkId, head: EvmBlock, payment: EvmOutgoing, status: 'confirmed' | 'reverted'): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, network, head))) {
        return false;
      }
      await tx.query(
        `UPDATE "evm_outgoing_transaction" SET "status" = CASE WHEN "id" = $4 THEN $5 ELSE 'replaced' END,
           "ended_at" = coalesce("ended_at", clock_timestamp()), "next_attempt_at" = NULL, ${UPDATED}
         WHERE "network_id" = $1 AND "from" = $2 AND "nonce" = $3 AND "status" IN ('queued', 'broadcast', 'replaced')`,
        [network, payment.from, payment.nonce, payment.id, status],
      );
      return true;
    });
  }

  /** All versions of a nonce that a node can have. */
  versionsOf(network: EvmNetworkId, { from, nonce }: EvmOutgoing): Promise<Pick<EvmOutgoing, 'id' | 'hash'>[]> {
    return this.db.query<Pick<EvmOutgoing, 'id' | 'hash'>>(
      `SELECT "id"::text AS "id", "hash" FROM "evm_outgoing_transaction"
       WHERE "network_id" = $1 AND "from" = $2 AND "nonce" = $3 AND "status" <> 'rejected' ORDER BY "version"`,
      [network, from, nonce],
    );
  }

  /** Another transaction used the nonce of these payments: they are replaced, and looked for another day. */
  replace(network: EvmNetworkId, head: EvmBlock, { from, nonce }: EvmOutgoing, nextMs: number): Promise<void> {
    return this.db.transaction(async (tx) => {
      if (await lockHead(tx, network, head)) {
        await tx.query(
          `UPDATE "evm_outgoing_transaction" SET "status" = 'replaced', "ended_at" = clock_timestamp(),
             "next_attempt_at" = ${inMs('$4')}, ${UPDATED}
           WHERE "network_id" = $1 AND "from" = $2 AND "nonce" = $3 AND "status" IN ('queued', 'broadcast')
             AND "height" IS NULL`,
          [network, from, nonce, nextMs],
        );
      }
    });
  }

  /** How many wait for a node and for a block, the age of the oldest queued one, and when the next one is due. */
  async pending(
    network: EvmNetworkId,
  ): Promise<{ queued: number; broadcast: number; oldestSeconds: number; nextMs: number | null }> {
    const [row] = await this.db.query<{ queued: number; broadcast: number; oldestSeconds: number; nextMs: number | null }>(
      `SELECT count(*) FILTER (WHERE "status" = 'queued')::integer AS "queued",
         count(*) FILTER (WHERE "status" = 'broadcast')::integer AS "broadcast",
         coalesce(extract(epoch FROM now() - min("created_at") FILTER (WHERE "status" = 'queued')), 0)::float
           AS "oldestSeconds",
         (extract(epoch FROM min("next_attempt_at") FILTER (WHERE "height" IS NULL) - clock_timestamp()) * 1000)::float
           AS "nextMs"
       FROM "evm_outgoing_transaction" WHERE "network_id" = $1 AND "next_attempt_at" IS NOT NULL`,
      [network],
    );
    return row;
  }
}

/** A payment in a block is sent, whatever was known of it before; its end is decided at the confirmed depth. */
const FOUND = (height: string) => `"status" = 'broadcast', "height" = ${height}, "ended_at" = NULL,
  "broadcast_at" = coalesce(o."broadcast_at", clock_timestamp()),
  "updated_at" = greatest(o."updated_at", clock_timestamp())`;
