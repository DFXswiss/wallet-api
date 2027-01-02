import type { Hex } from '../../evm/evm-hex';
import { EVM_NETWORKS, EvmNetworkId } from '../../evm/evm-networks';
import {
  BALANCE_UNREAD,
  EvmBalanceRow,
  EvmOpenRow,
  OPEN_VERSIONS_JSON,
  fundsOf,
  fundsText,
} from '../../evm/evm-open-versions';
import { ESTIMATE_SECONDS, EVM_PAYMENT_LOCK_SQL, EvmEstimate, EvmFunds, paymentLockKey } from '../../evm/evm-payment';
import { nativeAssetOf } from '../../evm/evm-payment-answer';
import {
  EvmFollowedVersion,
  EvmPaymentKind,
  EvmSendStart,
  LIVE_STATES_SQL,
  afterEvent,
  nextStep,
  sendEvent,
  settled,
  waitMs,
} from '../../evm/evm-payment-states';
import type { Queryable, SyncDatabase } from '../database';
import type { EvmProvenBlock } from './evm-ancestry';
import { lockHead } from './evm-ledger-store';
import { EvmChange, EvmNonce, changeVersions, readVersions } from './evm-payment-versions';
import type { EvmBlock, EvmBroadcastAnswer } from './evm-provider';
import { REQUEST_START_MS, REQUEST_TIMEOUT_MS } from './evm-rpc-client';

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
  /** How often its bytes were about to be handed to a node. */
  sends: number;
  height: string | null;
  ageMs: number;
  /** The block its address is read up to; null before the first time. */
  syncedHeight: string | null;
  /** The nonce the chain counts for the address, as it was read last. */
  addressNonce: string | null;
};

/** The answer of a node to a start. `nextMs`: when a payment a node can have is looked for. */
export type EvmSendOutcome = { answer: EvmBroadcastAnswer; nextMs: number };

/** One version, with what all versions of its payment share. */
export type EvmVersionOf = EvmNonce & { id: string };

/** How long a payment that was replaced is still looked for: a receipt of ours always wins. */
const REPLACED_HOURS = 24;

/**
 * How long a start without an answer can still be on its way to a node: the longest it may take to begin, the longest
 * its request may take, and as much again as it may take to begin for what is still travelling then.
 */
export const SENDING_MS = REQUEST_START_MS + REQUEST_TIMEOUT_MS + REQUEST_START_MS;

const OUTGOING = `SELECT o."id"::text AS "id", o."hash", o."raw", o."from", o."nonce"::text AS "nonce", p."kind",
    o."action", o."result", o."call_to" AS "callTo", o."call_value"::text AS "callValue", p."call_data" AS "callData",
    o."status", o."attempts", o."sends", o."height"::text AS "height",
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
    db: Queryable = this.db,
  ): Promise<EvmFunds & { contracts: Map<string, Hex | null> }> {
    type Asset = EvmBalanceRow & { contract: Hex | null };
    const nativeAssetId = nativeAssetOf(EVM_NETWORKS[network]);
    const [row] = await db.query<{ assets: Asset[]; open: EvmOpenRow[] }>(
      `SELECT coalesce((
         SELECT jsonb_agg(jsonb_build_object('id', w."id", 'contract', lower(w."contract_address"),
           'amount', b."amount"::text, 'unread', ${BALANCE_UNREAD}))
         FROM "wallet_asset" w
         LEFT JOIN "evm_balance" b ON b."network_id" = $1 AND b."address" = $2 AND b."asset_id" = w."id"
         WHERE w."network_id" = $1
       ), '[]'::jsonb) AS "assets", ${OPEN_VERSIONS_JSON} AS "open"`,
      [network, address, nonce, nativeAssetId],
    );
    return {
      ...fundsOf(row, nativeAssetId),
      contracts: new Map(row.assets.map(({ id, contract }) => [id, contract])),
    };
  }

  /**
   * Stores an estimate, unless the payment has ended or got one meanwhile. The provider was asked in between, so the
   * funds it was made with are read again under the lock of the address: false, and nothing stored, when they are not the
   * same anymore, as after another payment of the address was queued.
   */
  saveEstimate(
    network: EvmNetworkId,
    { id, from, nonce }: Pick<EvmEstimating, 'id' | 'from' | 'nonce'>,
    estimate: EvmEstimate,
    funds: EvmFunds,
  ): Promise<boolean> {
    return this.underLock(network, from, async (tx) => {
      if (fundsText(await this.funds(network, from, nonce, tx)) !== fundsText(funds)) {
        return false;
      }
      const { refusal, gasLimit, l1Fee, call, result, signingHash } = estimate;
      await tx.query(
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
      return true;
    });
  }

  /** One transaction under the lock every prepare and submit of the address holds, so neither runs at the same time. */
  private underLock<T>(network: EvmNetworkId, address: Hex, work: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.query(EVM_PAYMENT_LOCK_SQL, [paymentLockKey(network, address)]);
      return work(tx);
    });
  }

  /**
   * Takes the next payment that is due to be sent and notes the attempt before it is made; the attempts it answers are
   * those before. `backoffMs` is the pause after the first attempt; it doubles up to `maxBackoffMs`. One somebody writes
   * at this moment is left for the next run: what is written can be its end.
   */
  async takeQueued(network: EvmNetworkId, backoffMs: number, maxBackoffMs: number): Promise<EvmOutgoing | null> {
    const [taken] = await this.db.query<{ id: string }>(
      `UPDATE "evm_outgoing_transaction" SET "attempts" = "attempts" + 1, ${UPDATED},
         "next_attempt_at" = ${inMs('least($2::float * 2 ^ least("attempts", 30), $3::float)')}
       WHERE "id" = (
         SELECT "id" FROM "evm_outgoing_transaction" o WHERE o."network_id" = $1 AND o."status" = 'queued' AND ${DUE}
         ORDER BY o."next_attempt_at", o."id" LIMIT 1 FOR UPDATE SKIP LOCKED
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

  /**
   * The last look before a version is handed to a node, after every wait: {@link nextStep} under the lock a submit queues
   * a speed-up or a cancellation with, and the note that it starts now, both in one transaction. Either the other
   * version comes first and this one is not sent anymore (null), or it comes after the note and is sent only once this
   * start has ended or its time is over ({@link SENDING_MS}), so it always arrives after what it replaces.
   */
  startSend(network: EvmNetworkId, payment: EvmOutgoing): Promise<EvmSendStart | null> {
    return this.underLock(network, payment.from, async (tx) => {
      const [versions = []] = await readVersions(tx, network, [payment], true);
      if (nextStep(versions, payment.id) !== 'send') {
        return null;
      }
      const { sends, sendingMs } = versions.find(({ id }) => id === payment.id);
      await tx.query(
        `UPDATE "evm_outgoing_transaction" SET "sends" = $2, "sending_until" = ${inMs('$3')}, ${UPDATED} WHERE "id" = $1`,
        [payment.id, sends + 1, SENDING_MS],
      );
      return { number: sends + 1, isAlone: sendingMs === 0 };
    });
  }

  /**
   * The start is over: a node answered it, or nothing went out (`isSent` false), and then it does not count. What waits
   * for it is due at once. One without any answer is not ended: its time has to pass. `error` is why the node refused it.
   */
  async endSend(
    network: EvmNetworkId,
    payment: EvmOutgoing,
    start: EvmSendStart,
    isSent: boolean,
    error: string | null = null,
  ): Promise<void> {
    await this.db.transaction((tx) => this.endSendIn(tx, network, payment, start, { isSent, error }));
  }

  private async endSendIn(
    tx: Queryable,
    network: EvmNetworkId,
    payment: EvmOutgoing,
    start: EvmSendStart,
    { isSent, error }: { isSent: boolean; error: string | null },
  ): Promise<void> {
    await changeVersions(tx, network, [payment], (versions) => {
      const own = versions.find(({ id }) => id === payment.id);
      return {
        versions,
        nextMs: ({ status, version }) =>
          own !== undefined && status === 'queued' && version > own.version ? 0 : undefined,
      };
    });
    // Only by the latest start: what a later one noted stays. One that never went out says nothing of the payment.
    await tx.query(
      `UPDATE "evm_outgoing_transaction" SET "last_error" = CASE WHEN $4::boolean THEN $3::text ELSE "last_error" END,
         "sends" = "sends" - CASE WHEN $4::boolean THEN 0 ELSE 1 END,
         "sending_until" = CASE WHEN $5::boolean THEN NULL ELSE "sending_until" END, ${UPDATED}
       WHERE "id" = $1 AND "sends" = $2`,
      [payment.id, start.number, error, isSent, start.isAlone],
    );
  }

  /**
   * A queued version that may not be sent now made no attempt. It is due once the other version is not on its way to a
   * node anymore, or after `followMs` while another one is in a block: its end, or a reorg, decides about this one. Which
   * of them holds is read with the versions locked, so a reorg that came meanwhile leaves it due at once.
   */
  async wait(network: EvmNetworkId, payment: EvmOutgoing, followMs: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      await changeVersions(tx, network, [payment], (versions) => {
        const step = nextStep(versions, payment.id);
        const pause = step === 'wait' ? waitMs(versions, payment.id) : step === 'follow' ? followMs : 0;
        return {
          versions,
          nextMs: ({ id, status }) => (id === payment.id && status === 'queued' ? pause : undefined),
        };
      });
      await tx.query(
        `UPDATE "evm_outgoing_transaction" SET "attempts" = greatest("attempts" - 1, 0), ${UPDATED}
         WHERE "id" = $1 AND "status" = 'queued'`,
        [payment.id],
      );
    });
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

  /**
   * Stores the answer to a start, and says what it meant: that is decided here, by the starts there are at this moment
   * ({@link sendEvent}). What was found out meanwhile stays.
   */
  saveSent(
    network: EvmNetworkId,
    payment: EvmOutgoing,
    start: EvmSendStart,
    { answer, nextMs }: EvmSendOutcome,
  ): Promise<'sent' | 'refused'> {
    return this.db.transaction(async (tx) => {
      let meaning: 'sent' | 'refused' = 'sent';
      await changeVersions(tx, network, [payment], (versions) => {
        const event = sendEvent(versions, payment.id, start, answer);
        meaning = event.type;
        return {
          versions: afterEvent(versions, event),
          nextMs: (_version, isChanged) => (isChanged ? (event.type === 'refused' ? null : nextMs) : undefined),
        };
      });
      const error = typeof answer === 'string' ? null : answer.refused;
      await this.endSendIn(tx, network, payment, start, { isSent: true, error });
      return meaning;
    });
  }

  /**
   * A node shows a queued version as waiting, whose starts had no answer: it is sent, and looked for again after
   * `nextMs`. Its latest start stays noted: what of it is still on its way can arrive later. False when it is not queued
   * anymore.
   */
  async saveSeen(network: EvmNetworkId, payment: EvmVersionOf, nextMs: number): Promise<boolean> {
    const changed = await this.db.transaction((tx) =>
      changeVersions(tx, network, [payment], (versions) => ({
        versions: afterEvent(versions, { type: 'seen', id: payment.id }),
        nextMs: (_version, isChanged) => (isChanged ? nextMs : undefined),
      })),
    );
    return changed > 0;
  }

  /**
   * No definite answer to a start, or no start at all (null), which is no attempt: the version stays queued. Nothing is
   * written once a later start was made: its answer decides.
   */
  async saveUnsent(
    payment: Pick<EvmOutgoing, 'id' | 'sends'>,
    start: EvmSendStart | null,
    outcome: { nextMs: number; error: string | null },
  ): Promise<void> {
    await this.db.query(
      `UPDATE "evm_outgoing_transaction" SET "last_error" = $2, "attempts" = greatest("attempts" - $4::integer, 0),
         "next_attempt_at" = ${inMs('$3')}, ${UPDATED}
       WHERE "id" = $1 AND "status" = 'queued' AND "sends" = $5`,
      [payment.id, outcome.error, outcome.nextMs, start === null ? 1 : 0, start?.number ?? payment.sends],
    );
  }

  /**
   * Takes over the block of each payment the address data names in one: whoever read the sender of a block found it. Also
   * of one whose answer never came, and of one that was given up as replaced. Nothing is asked of the provider. Answers
   * how many; none when a reorg took the head meanwhile. Also follows the nonces ({@link followNonces}).
   *
   * The address data can be ahead of this head. The lock on the head only keeps what is at its height or below, so nothing
   * above it is taken over: a reorg could take that back before the payment is written. The next head covers it.
   */
  followBlocks(network: EvmNetworkId, head: EvmBlock, confirmedHeight: number): Promise<number> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, network, head))) {
        return 0;
      }
      const found = await tx.query<EvmNonce & { id: string; height: string }>(
        `SELECT o."id"::text AS "id", o."from", o."nonce"::text AS "nonce", t."height"::text AS "height"
         FROM "evm_outgoing_transaction" o
         JOIN "evm_transaction" t ON t."network_id" = o."network_id" AND t."hash" = o."hash" AND t."height" <= $2
         WHERE o."network_id" = $1 AND o."next_attempt_at" IS NOT NULL AND o."height" IS NULL`,
        [network, head.height],
      );
      const used = await usedNonces(tx, network, head.height, confirmedHeight);
      if (found.length + used.length > 0) {
        // All of them at once and by their ids, the one order every writer of versions locks them in.
        await readVersions(tx, network, [...found, ...used], true);
      }
      if (used.length > 0) {
        await followNonces(tx, network, head.height, confirmedHeight, used);
      }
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
  saveHeight(network: EvmNetworkId, head: EvmBlock, payment: EvmVersionOf, block: EvmProvenBlock): Promise<boolean> {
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
         ORDER BY o."next_attempt_at", o."id" LIMIT 1 FOR UPDATE SKIP LOCKED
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

  /**
   * The payment is in no block: it is looked for again. Only while it has the state it was looked for in: one a reorg
   * opened again meanwhile stays due at once.
   */
  async saveUnseen({ id, status }: Pick<EvmOutgoing, 'id' | 'status'>, nextMs: number): Promise<void> {
    await this.db.query(
      `UPDATE "evm_outgoing_transaction" SET ${UPDATED},
         "next_attempt_at" = CASE WHEN "ended_at" IS NULL OR "ended_at" > now() - interval '${REPLACED_HOURS} hours'
           THEN ${inMs('$2')} END
       WHERE "id" = $1 AND "status" = $3 AND "height" IS NULL`,
      [id, nextMs, status],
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
    block: EvmProvenBlock,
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
  ): Promise<Pick<EvmOutgoing, 'id' | 'hash' | 'from' | 'nonce' | 'callTo'>[]> {
    return this.db.query(
      `SELECT "id"::text AS "id", "hash", "from", "nonce"::text AS "nonce", "call_to" AS "callTo"
       FROM "evm_outgoing_transaction"
       WHERE "network_id" = $1 AND "from" = $2 AND "nonce" = $3 AND "status" <> 'rejected' ORDER BY "version"`,
      [network, from, nonce],
    );
  }

  /**
   * Another transaction had used the nonce of these payments at this block of confirmed depth: they are replaced, and
   * looked for another day. Answers how many were; none when one of them got a block meanwhile, and then those in no
   * block are looked for again after `againMs`. False when the block is not one of the chain the head belongs to.
   */
  replace(
    network: EvmNetworkId,
    head: EvmBlock,
    payment: EvmNonce,
    { nextMs, againMs }: { nextMs: number; againMs: number },
    block: EvmProvenBlock,
  ): Promise<number | false> {
    return this.db.transaction(async (tx) => {
      if (!(await lockBlock(tx, network, head, block))) {
        return false;
      }
      let replaced = 0;
      await changeVersions(tx, network, [payment], (before) => {
        const versions = afterEvent(before, { type: 'overtaken', height: block.height });
        replaced = versions.filter((version, at) => version !== before[at]).length;
        return {
          versions,
          nextMs: ({ status, height }, isChanged) =>
            isChanged ? nextMs : status === 'broadcast' && height === null ? againMs : undefined,
        };
      });
      return replaced;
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
 * {@link lockHead}, for a block the parent hashes of this very head lead to (`EvmAncestry`). That never changes, so the
 * block holds as long as the head does. A block proven below another head decides nothing, and that some checkpoint has
 * its hash is no proof.
 */
async function lockBlock(
  tx: Queryable,
  network: EvmNetworkId,
  head: EvmBlock,
  block: EvmProvenBlock,
): Promise<boolean> {
  return block.provenBelow === head.hash && lockHead(tx, network, head);
}

/** Of a payment whose nonce the chain counts as used, or whose note of that is to go: {@link followNonces}. */
const NONCE_NEWS = `o."network_id" = $1 AND o."status" IN (${LIVE_STATES_SQL}) AND o."height" IS NULL
  AND o."next_attempt_at" IS NOT NULL
  AND e."network_id" = o."network_id" AND e."address" = o."from" AND e."nonce_height" <= $2::bigint
  AND CASE WHEN e."nonce" > o."nonce" THEN o."nonce_height" IS NULL OR o."nonce_height" <= $3::bigint
    ELSE o."nonce_height" IS NOT NULL END`;

/** The payments {@link followNonces} has something to note of; nothing is locked yet. */
const usedNonces = (
  tx: Queryable,
  network: EvmNetworkId,
  headHeight: number,
  confirmedHeight: number,
): Promise<EvmVersionOf[]> =>
  tx.query<EvmVersionOf>(
    `SELECT o."id"::text AS "id", o."from", o."nonce"::text AS "nonce"
     FROM "evm_outgoing_transaction" o, "evm_address" e WHERE ${NONCE_NEWS}`,
    [network, headHeight, confirmedHeight],
  );

/**
 * Notes of each queued or sent payment in no block the height at which the chain first counted its nonce as used
 * (`evm_address.nonce_height` with the nonce read there), and makes it due the moment that height has the confirmed
 * depth, which is when another transaction can have replaced it for good. So the head that decides it also starts the
 * check, for a queued one after its next attempt. One whose check decides nothing is due again when the head of now has
 * that depth. A reorg that takes the nonce back takes the note with it once the address is read again. What was read
 * above the head waits for the next one, as in `followBlocks`, which has locked the versions.
 */
async function followNonces(
  tx: Queryable,
  network: EvmNetworkId,
  headHeight: number,
  confirmedHeight: number,
  versions: readonly EvmVersionOf[],
): Promise<void> {
  const used = `e."nonce" > o."nonce"`;
  const at = `coalesce(o."nonce_height", e."nonce_height")`;
  await tx.query(
    `UPDATE "evm_outgoing_transaction" o SET
       "nonce_height" = CASE WHEN ${used} THEN CASE WHEN ${at} <= $3::bigint THEN $2::bigint ELSE ${at} END END,
       "next_attempt_at" = CASE WHEN ${used} AND ${at} <= $3::bigint
         THEN least(o."next_attempt_at", clock_timestamp()) ELSE o."next_attempt_at" END,
       "updated_at" = greatest(o."updated_at", clock_timestamp())
     FROM "evm_address" e WHERE ${NONCE_NEWS} AND o."id" = ANY($4::bigint[])`,
    [network, headHeight, confirmedHeight, versions.map(({ id }) => id)],
  );
}
