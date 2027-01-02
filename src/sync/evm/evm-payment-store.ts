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
import { lockHead } from './evm-ledger-store';
import type { EvmProvenPassed, EvmProvenTransaction, EvmSignedVersion } from './evm-payment-proof';
import { EvmChange, EvmNonce, changeVersions, newsAt, readVersions } from './evm-payment-versions';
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
  status: 'queued' | 'broadcast';
  attempts: number;
  /** How often its bytes were about to be handed to a node. */
  sends: number;
  height: string | null;
  ageMs: number;
  /** News made it due, and no look has answered them yet ({@link EvmPaymentSyncStore.saveUnseen}). */
  isTold: boolean;
  /** The nonce the chain counts for the address, as it was read last, whatever used the ones before. */
  addressNonce: string | null;
  /** The history of an address names its transaction in a block. Where to look, and no proof that it is there. */
  isNamed: boolean;
  /** When it is looked for the next time, as the database writes it; null for one that only waits for a node. */
  lookAt: string | null;
  /** The provider of an OpenCryptoPay link broadcasts it (`handover_until`): this service hands it to no node. */
  isHandover?: boolean;
};

/** The answer of a node to a start. `nextMs`: when, at the latest, a payment a node can have is looked for. */
export type EvmSendOutcome = { answer: EvmBroadcastAnswer; nextMs: number };

/** One version, with what all versions of its payment share. */
export type EvmVersionOf = EvmNonce & { id: string };

/**
 * How long a start without an answer can still be on its way to a node: the longest it may take to begin, the longest
 * its request may take, and as much again as it may take to begin for what is still travelling then.
 */
export const SENDING_MS = REQUEST_START_MS + REQUEST_TIMEOUT_MS + REQUEST_START_MS;

/**
 * The nonce the chain counts for an address, and the block it was read at; null until it is read, at the start and after
 * a reorg, which {@link EvmPaymentSyncStore.unreadNonces} has done with the next head. Never the explained `nonce` in its
 * place: after a reorg that can still count a transaction of the lost blocks.
 */
const CHAIN_NONCE = `e."chain_nonce"`;
const CHAIN_NONCE_HEIGHT = `e."chain_nonce_height"`;

const OUTGOING = `SELECT o."id"::text AS "id", o."hash", o."raw", o."from", o."nonce"::text AS "nonce", p."kind",
    o."action", o."result", o."call_to" AS "callTo", o."call_value"::text AS "callValue", p."call_data" AS "callData",
    o."status", o."attempts", o."sends", o."height"::text AS "height",
    (extract(epoch FROM clock_timestamp() - o."created_at") * 1000)::float AS "ageMs",
    o."is_told" AS "isTold", ${CHAIN_NONCE}::text AS "addressNonce",
    EXISTS (SELECT 1 FROM "evm_transaction" t WHERE t."network_id" = o."network_id" AND t."hash" = o."hash"
      AND t."height" IS NOT NULL) AS "isNamed",o."next_look_at"::text AS "lookAt",
    o."handover_until" IS NOT NULL AS "isHandover"
  FROM "evm_outgoing_transaction" o JOIN "evm_prepared_payment" p ON p."id" = o."prepare_id"
  LEFT JOIN "evm_address" e ON e."network_id" = o."network_id" AND e."address" = o."from"`;
/** Whether anybody still waits for the estimate of a payment: later, wallet-api has answered that it did not come. */
const IS_AWAITED = `"expires_at" > clock_timestamp()
  AND "created_at" > clock_timestamp() - make_interval(secs => ${ESTIMATE_SECONDS})`;
const UPDATED = `"updated_at" = greatest("updated_at", clock_timestamp())`;
/**
 * SQL: the row is none the provider of an OpenCryptoPay link broadcasts. The one condition of everything that hands the
 * bytes of a payment to a node: the take, the note of a start, the second send of a lost one, and the wake-up for them.
 */
export const HANDOVER_EXCLUDED = `"handover_until" IS NULL`;
/** The `last_error` of an OpenCryptoPay payment that was never handed to its provider before the quote ran out. */
export const EVM_HANDOVER_EXPIRED_ERROR = 'not handed over before the quote ran out';
/** Payments one run ends because their quote ran out; the next run goes on with the rest. */
const EXPIRE_HANDOVERS = 100;
const inMs = (param: string) => `clock_timestamp() + ${param}::float * interval '1 millisecond'`;

/**
 * The payments as the sync service reads and follows them (docs/evm-foundation.md, sections 6 and 9). What becomes of a
 * version is decided in `src/evm/evm-payment-states.ts` alone.
 */
export class EvmPaymentSyncStore {
  constructor(private readonly db: Pick<SyncDatabase, 'query' | 'transaction'>) {}

  /**
   * The payments that wait for an estimate anybody still waits for, oldest first, and never one of `held`. Those of
   * `tried` come after all others, in their order.
   */
  estimating(
    network: EvmNetworkId,
    limit: number,
    held: readonly string[] = [],
    tried: readonly string[] = [],
  ): Promise<EvmEstimating[]> {
    return this.db.query<EvmEstimating>(
      `SELECT p."id", p."from", p."nonce"::text AS "nonce", p."kind", p."action", p."params",
         p."max_fee"::text AS "maxFee", p."priority_fee"::text AS "priorityFee", r."result" AS "replacedResult",
         CASE WHEN r."id" IS NOT NULL THEN
           jsonb_build_object('to', r."call_to", 'value', r."call_value"::text, 'data', r."call_data") END AS "replacedCall",
         (extract(epoch FROM clock_timestamp() - p."created_at") * 1000)::float AS "ageMs"
       FROM "evm_prepared_payment" p LEFT JOIN "evm_prepared_payment" r ON r."id" = p."replaces_id"
       WHERE p."state" = 'estimating' AND p."network_id" = $1 AND p."expires_at" > clock_timestamp()
         AND p."created_at" > clock_timestamp() - make_interval(secs => ${ESTIMATE_SECONDS})
         AND NOT (p."id" = ANY($3::uuid[]))
       ORDER BY array_position($4::uuid[], p."id") NULLS FIRST, p."created_at" LIMIT $2`,
      [network, limit, held, tried],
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
   * Stores an estimate, unless the payment has ended, got one meanwhile, or is not waited for anymore. The provider was
   * asked in between, so the funds it was made with are read again under the lock of the address: false, and nothing
   * stored, when they are not the same anymore, as after another payment of the address was queued.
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
         WHERE "id" = $1 AND "state" = 'estimating' AND ${IS_AWAITED}`,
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
   * at this moment is left for the next run: what is written can be its end. One that was lost ({@link sendAgain}) is
   * taken once, and is no attempt: whoever follows it asks again when it stays lost. Never one of `busy`.
   *
   * Never the payment of an OpenCryptoPay link (`handover_until`, migration 1799583000000-OpenCryptoPayEvm): its provider
   * broadcasts it, and this service hands it to no node, whatever made it due: a restart, a retry, or the roll-back of a
   * reorganization, which makes every queued version due again ({@link HANDOVER_EXCLUDED}).
   */
  async takeQueued(
    network: EvmNetworkId,
    backoffMs: number,
    maxBackoffMs: number,
    busy: readonly string[] = [],
  ): Promise<EvmOutgoing | null> {
    const [taken] = await this.db.query<{ id: string; attempts: number }>(
      `UPDATE "evm_outgoing_transaction" SET "attempts" = "attempts" + CASE WHEN "status" = 'queued' THEN 1 ELSE 0 END,
         "next_attempt_at" = CASE WHEN "status" = 'queued'
           THEN ${inMs('least($2::float * 2 ^ least("attempts", 30), $3::float)')} END, ${UPDATED}
       WHERE "id" = (
         SELECT "id" FROM "evm_outgoing_transaction" o
         WHERE o."network_id" = $1 AND o."status" IN (${LIVE_STATES_SQL}) AND o."next_attempt_at" <= clock_timestamp()
           AND o.${HANDOVER_EXCLUDED} AND NOT (o."id" = ANY($4::bigint[]))
         ORDER BY o."next_attempt_at", o."id" LIMIT 1 FOR UPDATE SKIP LOCKED
       ) RETURNING "id"::text AS "id", "attempts" - CASE WHEN "status" = 'queued' THEN 1 ELSE 0 END AS "attempts"`,
      [network, backoffMs, maxBackoffMs, busy],
    );
    if (!taken) {
      return null;
    }
    const [row] = await this.db.query<EvmOutgoing>(`${OUTGOING} WHERE o."id" = $1`, [taken.id]);
    return { ...row, attempts: taken.attempts };
  }

  /**
   * No node knows a sent payment anymore: its bytes are due to be handed out again. Not one that got a block meanwhile,
   * and never one its provider broadcasts ({@link HANDOVER_EXCLUDED}).
   */
  async sendAgain({ id }: Pick<EvmOutgoing, 'id'>): Promise<void> {
    await this.db.query(
      `UPDATE "evm_outgoing_transaction" SET "next_attempt_at" = clock_timestamp(), ${UPDATED}
       WHERE "id" = $1 AND "status" = 'broadcast' AND "height" IS NULL AND ${HANDOVER_EXCLUDED}`,
      [id],
    );
  }

  /**
   * Ends the payments of an OpenCryptoPay link that were never handed to the provider before their quote ran out
   * (`handover_until`): nobody has the transaction, so it is refused and what it reserves is free. One that was handed
   * over stays, whatever the provider answered: the chain or the cancellation of the user ends it. Here and not in the
   * hand-over job, so it ends also while the feature is off. Answers how many ended.
   */
  expireHandovers(network: EvmNetworkId): Promise<number> {
    return this.db.transaction(async (tx) => {
      // Locked against the hand-over job, which records a hand-over in the row before its request.
      const rows = await tx.query<EvmVersionOf>(
        `SELECT "id"::text AS "id", "from", "nonce"::text AS "nonce" FROM "evm_outgoing_transaction"
         WHERE "network_id" = $1 AND "status" = 'queued' AND "handover_until" <= clock_timestamp()
           AND "handover_sent_at" IS NULL
         ORDER BY "id" LIMIT ${EXPIRE_HANDOVERS} FOR UPDATE SKIP LOCKED`,
        [network],
      );
      if (rows.length === 0) {
        return 0;
      }
      const ids = rows.map(({ id }) => id);
      const ended = await changeVersions(tx, network, rows, (versions) => ({
        versions: ids.reduce((now, id) => afterEvent(now, { type: 'refused', id }), versions),
        due: KEPT,
      }));
      await tx.query(
        `UPDATE "evm_outgoing_transaction" SET "last_error" = $2, "handover_attempt_at" = NULL, ${UPDATED}
         WHERE "id" = ANY($1::bigint[]) AND "status" = 'rejected'`,
        [ids, EVM_HANDOVER_EXPIRED_ERROR],
      );
      return ended;
    });
  }

  /**
   * Notes what a look found of a payment its provider broadcasts, once the provider accepted it and while no block has
   * it: `isUnseen` when no node shows it and the chain does not count its nonce, and then since when that is so
   * (`handover_unseen_since`, the first such look); any other look ends that. The provider answers an acceptance also
   * where its own broadcast failed without a definite refusal, and this service never sends such a payment itself
   * ({@link sendAgain}), so this note is all that tells a payment nobody published from one that waits for its block:
   * from it the user may take the nonce back earlier (`evmRecoverableAtSql`). A block takes the note away
   * (`changeVersions`). Nothing is written while the note says the same already.
   */
  async noteHandoverLook({ id }: Pick<EvmOutgoing, 'id'>, isUnseen: boolean): Promise<void> {
    await this.db.query(
      `UPDATE "evm_outgoing_transaction" SET "handover_unseen_since" = CASE WHEN $2::boolean THEN clock_timestamp() END,
         ${UPDATED}
       WHERE "id" = $1 AND "handover_until" IS NOT NULL AND "status" = 'broadcast' AND "height" IS NULL
         AND ("handover_unseen_since" IS NULL) = $2::boolean`,
      [id, isUnseen],
    );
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
      // The last guard of all: a payment its provider broadcasts notes no start, and without a start nothing goes out.
      const noted = await tx.query(
        `UPDATE "evm_outgoing_transaction" SET "sends" = $2, "sending_until" = ${inMs('$3')}, ${UPDATED}
         WHERE "id" = $1 AND ${HANDOVER_EXCLUDED} RETURNING "id"`,
        [payment.id, sends + 1, SENDING_MS],
      );
      return noted.length === 0 ? null : { number: sends + 1, isAlone: sendingMs === 0 };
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
        due: ({ status, version }) =>
          own !== undefined && status === 'queued' && version > own.version ? { sendMs: 0 } : undefined,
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
          due: ({ id, status }) => (id === payment.id && status === 'queued' ? { sendMs: pause } : undefined),
        };
      });
      await tx.query(
        `UPDATE "evm_outgoing_transaction" SET "attempts" = greatest("attempts" - 1, 0), ${UPDATED}
         WHERE "id" = $1 AND "status" = 'queued'`,
        [payment.id],
      );
    });
  }

  /**
   * Ends the versions of a payment another version of which has ended in a block. The proof is that end, which
   * {@link end} stored with its own; it is read with all versions locked, so no reorg takes it back meanwhile. Answers how
   * many changed.
   */
  settle(network: EvmNetworkId, payment: EvmOutgoing): Promise<number> {
    return this.db.transaction((tx) =>
      changeVersions(tx, network, [payment], (versions) => ({ versions: settled(versions), due: KEPT })),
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
          due: lookWhenChanged(nextMs),
        };
      });
      const error = typeof answer === 'string' ? null : answer.refused;
      await this.endSendIn(tx, network, payment, start, { isSent: true, error });
      return meaning;
    });
  }

  /**
   * A node shows a queued version as waiting, whose starts had no answer: it is sent. Its latest start stays noted: what
   * of it is still on its way can arrive later. The look that found it says when the next one is ({@link saveUnseen}).
   * False when it is not queued anymore.
   */
  async saveSeen(network: EvmNetworkId, payment: EvmVersionOf): Promise<boolean> {
    const changed = await this.db.transaction((tx) =>
      changeVersions(tx, network, [payment], (versions) => ({
        versions: afterEvent(versions, { type: 'seen', id: payment.id }),
        due: KEPT,
      })),
    );
    return changed > 0;
  }

  /**
   * No definite answer to a start, or no start at all (null), which is no attempt: the version stays as it is. Nothing is
   * written once a later start was made: its answer decides. With `lookMs` it is looked for after that time: a node can
   * have what it did not answer.
   */
  async saveUnsent(
    payment: Pick<EvmOutgoing, 'id' | 'sends'>,
    start: EvmSendStart | null,
    outcome: { nextMs: number; error: string | null; lookMs?: number },
  ): Promise<void> {
    await this.db.query(
      `UPDATE "evm_outgoing_transaction" SET "last_error" = $2,
         "attempts" = greatest("attempts" - CASE WHEN "status" = 'queued' THEN $4::integer ELSE 0 END, 0),
         "next_attempt_at" = CASE WHEN "status" = 'queued' THEN ${inMs('$3')} END,
         "next_look_at" = CASE WHEN $6::float IS NULL THEN "next_look_at" ELSE ${newsAt('"next_look_at"', '$6::float')} END,
         "is_told" = "is_told" OR $6::float IS NOT NULL, ${UPDATED}
       WHERE "id" = $1 AND "status" IN (${LIVE_STATES_SQL}) AND "sends" = $5`,
      [
        payment.id,
        outcome.error,
        outcome.nextMs,
        start === null ? 1 : 0,
        start?.number ?? payment.sends,
        outcome.lookMs ?? null,
      ],
    );
  }

  /**
   * Makes due at once what there is news of, whenever it was to be looked for: a payment whose transaction the address
   * data names, one a node named a block for that the head has reached by now, and one whose nonce the chain counts
   * ({@link followNonces}). All of it says where to look and decides nothing: the block of a payment is stored by
   * {@link saveHeight} alone, with its proof. Each block makes it due once, so a node that has no receipt yet is not
   * asked without a pause. Nothing is asked of the provider. Nothing is written when a reorg took the head meanwhile, and
   * nothing of what the address data has above it: the next head covers that.
   */
  async followBlocks(network: EvmNetworkId, head: EvmBlock, confirmedHeight: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, network, head))) {
        return;
      }
      const named = await tx.query<EvmVersionOf>(
        `SELECT o."id"::text AS "id", o."from", o."nonce"::text AS "nonce"
         FROM "evm_outgoing_transaction" o LEFT JOIN "evm_transaction" t
           ON t."network_id" = o."network_id" AND t."hash" = o."hash" AND t."height" <= $2
         WHERE o."network_id" = $1 AND o."status" IN (${LIVE_STATES_SQL}) AND o."height" IS NULL
           AND (t."height" <> coalesce(o."named_height", -1) OR o."ahead_height" <= $2)`,
        [network, head.height],
      );
      const used = await usedNonces(tx, network, head.height, confirmedHeight);
      if (named.length + used.length > 0) {
        // All of them at once and by their ids, the one order every writer of versions locks them in.
        await readVersions(tx, network, [...named, ...used], true);
      }
      if (used.length > 0) {
        await followNonces(tx, network, head.height, confirmedHeight, used);
      }
      if (named.length > 0) {
        await tx.query(
          `UPDATE "evm_outgoing_transaction" o SET "next_look_at" = ${newsAt('o."next_look_at"', '0')},
             "named_height" = coalesce((
               SELECT t."height" FROM "evm_transaction" t
               WHERE t."network_id" = o."network_id" AND t."hash" = o."hash" AND t."height" <= $2
             ), o."named_height"),
             "ahead_height" = CASE WHEN o."ahead_height" > $2 THEN o."ahead_height" END, "is_told" = true,
             "updated_at" = greatest(o."updated_at", clock_timestamp())
           WHERE o."id" = ANY($1::bigint[]) AND o."status" IN (${LIVE_STATES_SQL}) AND o."height" IS NULL`,
          [named.map(({ id }) => id), head.height],
        );
      }
    });
  }

  /**
   * The addresses whose nonce a payment waits for, which was not read at this height yet: those with a live payment in no
   * block, until the chain counts its nonce. Those read the longest time ago come first. None of `without`.
   */
  async unreadNonces(network: EvmNetworkId, height: number, limit: number, without: readonly Hex[]): Promise<Hex[]> {
    const rows = await this.db.query<{ address: Hex }>(
      `SELECT e."address" FROM "evm_address" e
       WHERE e."network_id" = $1 AND coalesce(e."chain_nonce_height", -1) < $2 AND NOT (e."address" = ANY($4::text[]))
         AND EXISTS (
           SELECT 1 FROM "evm_outgoing_transaction" o
           WHERE o."network_id" = e."network_id" AND o."from" = e."address" AND o."status" IN (${LIVE_STATES_SQL})
             AND o."height" IS NULL AND (o."nonce_height" IS NULL OR e."chain_nonce" IS NULL)
         )
       ORDER BY e."chain_nonce_height" NULLS FIRST, e."address" LIMIT $3`,
      [network, height, limit, without],
    );
    return rows.map(({ address }) => address);
  }

  /**
   * Stores what the chain counts for an address at this head, for {@link followBlocks}. Nothing when a reorg took the head
   * meanwhile, or when it was read at a higher one: then that stays.
   */
  async saveNonce(network: EvmNetworkId, head: EvmBlock, address: Hex, nonce: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      if (await lockHead(tx, network, head)) {
        await tx.query(
          `UPDATE "evm_address" SET "chain_nonce" = $3, "chain_nonce_height" = $4
           WHERE "network_id" = $1 AND "address" = $2 AND coalesce("chain_nonce_height", -1) < $4`,
          [network, address, nonce, head.height],
        );
      }
    });
  }

  /**
   * Stores the block a version is in. Answers how many changed, none when that block is stored already. False when its
   * proof does not hold, or not anymore ({@link lockProof}).
   */
  saveHeight(
    network: EvmNetworkId,
    head: EvmBlock,
    payment: EvmVersionOf & { hash: Hex },
    transaction: EvmProvenTransaction,
  ): Promise<number | false> {
    return this.db.transaction(async (tx) => {
      if (!(await lockProof(tx, network, head, payment, transaction, 'ours'))) {
        return false;
      }
      const { height } = transaction.block;
      return changeVersions(tx, network, [payment], (versions) => ({
        versions: afterEvent(versions, { type: 'mined', id: payment.id, height }),
        due: lookWhenChanged(0),
      }));
    });
  }

  /**
   * Takes the payments that are due to be looked for or, in a block of this height or below, to be decided, and notes
   * that before it is done: those that waited longest come first, so none that fails keeps the others back. Each is due
   * again after `pauseMs`, whatever becomes of this look. Never one of `busy`.
   *
   * None when a reorg took the head meanwhile: what it made due is for a look at the new chain, which would wait for the
   * end of `pauseMs` else. A reorg that comes later waits for this, and then makes them due again by itself.
   */
  takeDue(
    network: EvmNetworkId,
    head: EvmBlock,
    confirmedHeight: number,
    pauseMs: number,
    limit: number,
    busy: readonly string[] = [],
  ): Promise<EvmOutgoing[]> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, network, head))) {
        return [];
      }
      const taken = await tx.query<{ id: string }>(
        `WITH due AS MATERIALIZED (
           SELECT o."id" FROM "evm_outgoing_transaction" o
           WHERE o."network_id" = $1 AND o."status" IN (${LIVE_STATES_SQL}) AND o."next_look_at" <= clock_timestamp()
             AND (o."height" IS NULL OR o."height" <= $2) AND NOT (o."id" = ANY($5::bigint[]))
           ORDER BY o."next_look_at", o."id" LIMIT $4 FOR UPDATE SKIP LOCKED
         )
         UPDATE "evm_outgoing_transaction" o SET "next_look_at" = ${inMs('$3')},
           "updated_at" = greatest(o."updated_at", clock_timestamp())
         FROM due WHERE o."id" = due."id" RETURNING o."id"::text AS "id"`,
        [network, confirmedHeight, pauseMs, limit, busy],
      );
      // In the same transaction, so the time of the look that is read is the one that was just written.
      return taken.length === 0
        ? []
        : tx.query<EvmOutgoing>(`${OUTGOING} WHERE o."id" = ANY($1::bigint[]) ORDER BY o."id"`, [
            taken.map(({ id }) => id),
          ]);
    });
  }

  /**
   * A look found nothing to store: the payment is looked for again after this time, or as soon as the head has reached
   * `aheadHeight`, the block a node named for it. Only while its block and its time are those the look was taken with:
   * news that came meanwhile, as of a used nonce or a reorg, made it due for a look of its own ({@link newsAt}). `isTold`:
   * the news it was looked for by are not answered, so what a later look finds is still brought by them.
   */
  async saveUnseen(
    { id, lookAt, height, isTold }: Pick<EvmOutgoing, 'id' | 'lookAt' | 'height' | 'isTold'>,
    nextMs: number,
    aheadHeight: number | null = null,
  ): Promise<void> {
    await this.db.query(
      `UPDATE "evm_outgoing_transaction" SET "next_look_at" = ${inMs('$2')}, "ahead_height" = $4::bigint,
         "is_told" = $6::boolean, ${UPDATED}
       WHERE "id" = $1 AND "status" IN (${LIVE_STATES_SQL}) AND "height" IS NOT DISTINCT FROM $5::bigint
         AND "next_look_at" = $3::timestamptz`,
      [id, nextMs, lookAt, aheadHeight, height, isTold],
    );
  }

  /**
   * Ends a payment at its block of confirmed depth, and with it every other version of its nonce. None is looked for
   * anymore: the nonce is used for good. False when its proof does not hold, or not anymore ({@link lockProof}).
   */
  end(
    network: EvmNetworkId,
    head: EvmBlock,
    payment: EvmVersionOf & { hash: Hex },
    status: 'confirmed' | 'reverted',
    transaction: EvmProvenTransaction,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockProof(tx, network, head, payment, transaction, 'ours'))) {
        return false;
      }
      const { height } = transaction.block;
      await changeVersions(tx, network, [payment], (versions) => ({
        versions: afterEvent(versions, { type: 'ended', id: payment.id, height, status }),
        due: KEPT,
      }));
      return true;
    });
  }

  /** All versions of a nonce that a node can have. */
  versionsOf(network: EvmNetworkId, { from, nonce }: EvmNonce, db: Queryable = this.db): Promise<EvmSignedVersion[]> {
    return db.query(
      `SELECT "id"::text AS "id", "hash", "from", "nonce"::text AS "nonce", "call_to" AS "callTo"
       FROM "evm_outgoing_transaction"
       WHERE "network_id" = $1 AND "from" = $2 AND "nonce" = $3 AND "status" <> 'rejected' ORDER BY "version"`,
      [network, from, nonce],
    );
  }

  /**
   * This transaction, which is none of the versions, used their nonce in a block of confirmed depth, or the nonce passed in
   * such a block without any of them: they are replaced. Answers how many were; none when one of them got a block
   * meanwhile. False when its proof does not hold, or not anymore ({@link lockProof}). Under the lock of the address, so
   * no version is queued between the look at all of them and their end.
   */
  replace(
    network: EvmNetworkId,
    head: EvmBlock,
    payment: EvmNonce,
    proof: EvmProvenTransaction | EvmProvenPassed,
  ): Promise<number | false> {
    return this.underLock(network, payment.from, async (tx) => {
      if (!(await lockProof(tx, network, head, payment, proof, 'other'))) {
        return false;
      }
      const { height } = proof.block;
      return changeVersions(tx, network, [payment], (versions) => ({
        versions: afterEvent(versions, { type: 'overtaken', height }),
        due: KEPT,
      }));
    });
  }

  /**
   * What waits for a node: how many, the age of the oldest queued one, and when the next one not in `busy` is due. None
   * of them is a payment its provider broadcasts ({@link HANDOVER_EXCLUDED}).
   *
   * `expiryMs`: when the quote of the next such payment that is still `queued` runs out, which is when
   * {@link expireHandovers} may have to end it; null when there is none. A wake-up for it sends nothing: it is no part of
   * `nextMs`, and no take sees the row. One that was handed over counts only until that moment: afterwards the expiry
   * leaves it for good.
   */
  async pendingSends(
    network: EvmNetworkId,
    busy: readonly string[] = [],
  ): Promise<{ queued: number; oldestSeconds: number; nextMs: number | null; expiryMs: number | null }> {
    const [row] = await this.db.query<{
      queued: number;
      oldestSeconds: number;
      nextMs: number | null;
      expiryMs: number | null;
    }>(
      `SELECT count(*) FILTER (WHERE "status" = 'queued')::integer AS "queued",
         coalesce(extract(epoch FROM now() - min("created_at") FILTER (WHERE "status" = 'queued')), 0)::float
           AS "oldestSeconds",
         (extract(epoch FROM min("next_attempt_at") FILTER (WHERE NOT ("id" = ANY($2::bigint[]))) - clock_timestamp())
           * 1000)::float AS "nextMs",
         (SELECT (extract(epoch FROM min(h."handover_until") - clock_timestamp()) * 1000)::float
          FROM "evm_outgoing_transaction" h
          WHERE h."network_id" = $1 AND h."handover_until" IS NOT NULL AND h."status" = 'queued'
            AND (h."handover_sent_at" IS NULL OR h."handover_until" > clock_timestamp())) AS "expiryMs"
       FROM "evm_outgoing_transaction"
       WHERE "network_id" = $1 AND "next_attempt_at" IS NOT NULL AND ${HANDOVER_EXCLUDED}`,
      [network, busy],
    );
    return row;
  }

  /**
   * What is followed: how many were sent, and when the next one not in `busy` is due. One in a block waits for a head
   * until that block has the confirmed depth, which `confirmedHeight` has.
   */
  async pendingLooks(
    network: EvmNetworkId,
    confirmedHeight: number,
    busy: readonly string[] = [],
  ): Promise<{ broadcast: number; nextMs: number | null }> {
    const [row] = await this.db.query<{ broadcast: number; nextMs: number | null }>(
      `SELECT count(*) FILTER (WHERE "status" = 'broadcast')::integer AS "broadcast",
         (extract(epoch FROM min("next_look_at") FILTER (WHERE ("height" IS NULL OR "height" <= $2::bigint)
           AND NOT ("id" = ANY($3::bigint[]))) - clock_timestamp()) * 1000)::float AS "nextMs"
       FROM "evm_outgoing_transaction" WHERE "network_id" = $1 AND "next_look_at" IS NOT NULL`,
      [network, confirmedHeight, busy],
    );
    return row;
  }
}

/** What changed is looked for after this time at the latest; one that got a block is due as soon as that has the confirmed depth. */
const lookWhenChanged =
  (lookMs: number): EvmChange['due'] =>
  (_version, isChanged) =>
    isChanged ? { lookMs } : undefined;
/** No time of its own: what ended is due for nothing, and only a reorg can bring news of it. */
const KEPT: EvmChange['due'] = () => undefined;

/**
 * The one guard of every write that stores a block of a payment, ends it, or releases what it reserves
 * (docs/evm-foundation.md, section 9, "What ends a payment"). The evidence is a transaction in a block the parent hashes
 * of this very head lead to (`EvmPaymentProof`), and the head has to be stored still; it is locked with that. The
 * parents never change, so the block holds as long as the head does. `ours`: it is this very version. `other`: it is none
 * of the versions of this nonce, or, where no transaction used it, every version there is now was looked for in the block
 * in which it passed (`EvmProvenPassed`). A block proven below another head decides nothing, and neither do a height, a
 * row of the history, a used nonce or a missing receipt, which are no such proof.
 */
async function lockProof(
  tx: Queryable,
  network: EvmNetworkId,
  head: EvmBlock,
  payment: EvmNonce & { hash?: Hex },
  proof: EvmProvenTransaction | EvmProvenPassed,
  whose: 'ours' | 'other',
): Promise<boolean> {
  const winner = 'hash' in proof ? proof.hash : null;
  if (proof.block.provenBelow !== head.hash || (whose === 'ours' && winner !== payment.hash)) {
    return false;
  }
  if (!(await lockHead(tx, network, head))) {
    return false;
  }
  if (whose === 'ours') {
    return true;
  }
  // A version the proof contradicts: the winner itself, or one that was not looked for in the block.
  const against = await tx.query(
    `SELECT 1 FROM "evm_outgoing_transaction"
     WHERE "network_id" = $1 AND "from" = $2 AND "nonce" = $3 AND "status" <> 'rejected'
       AND ("hash" = ANY($4::text[])) = $5::boolean LIMIT 1`,
    [network, payment.from, payment.nonce, 'hash' in proof ? [proof.hash] : proof.absent, winner !== null],
  );
  return against.length === 0;
}

/**
 * Of a payment whose nonce the chain counts as used, also where nothing explains by what, or whose note of that is to go:
 * {@link followNonces}. Not noted for
 * one whose own transaction, or that of another version of it, the history names: it is looked for there.
 */
const NONCE_NEWS = `o."network_id" = $1 AND o."status" IN (${LIVE_STATES_SQL}) AND o."height" IS NULL
  AND e."network_id" = o."network_id" AND e."address" = o."from" AND ${CHAIN_NONCE_HEIGHT} <= $2::bigint
  AND CASE WHEN ${CHAIN_NONCE} > o."nonce" THEN o."nonce_height" <= $3::bigint OR (o."nonce_height" IS NULL AND NOT EXISTS (
      SELECT 1 FROM "evm_outgoing_transaction" s
      JOIN "evm_transaction" t ON t."network_id" = s."network_id" AND t."hash" = s."hash" AND t."height" <= $2::bigint
      WHERE s."network_id" = o."network_id" AND s."from" = o."from" AND s."nonce" = o."nonce"
    )) ELSE o."nonce_height" IS NOT NULL END`;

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
 * (`evm_address.chain_nonce_height` with the nonce read there): from then on the customer is told that it is being
 * checked. It is due at once, as it can be in that block itself, also where no read of the address names it. It is due
 * again the moment that height has the confirmed depth, which is when another transaction can have replaced it for
 * good, so the head that can decide it also starts the search for that transaction. The note itself decides nothing. One
 * whose search finds nothing is due again once the head of now has that depth, and after each pause before. A reorg
 * takes the note back with the block it names (`rollBackPayments`), so the nonce read after it is news again. What was
 * read above the head waits for the next one, as in `followBlocks`, which has locked the versions.
 */
async function followNonces(
  tx: Queryable,
  network: EvmNetworkId,
  headHeight: number,
  confirmedHeight: number,
  versions: readonly EvmVersionOf[],
): Promise<void> {
  const used = `${CHAIN_NONCE} > o."nonce"`;
  const at = `coalesce(o."nonce_height", ${CHAIN_NONCE_HEIGHT})`;
  await tx.query(
    `UPDATE "evm_outgoing_transaction" o SET
       "nonce_height" = CASE WHEN ${used} THEN CASE WHEN ${at} <= $3::bigint THEN $2::bigint ELSE ${at} END END,
       "next_look_at" = CASE WHEN ${used} THEN ${newsAt('o."next_look_at"', '0')} ELSE o."next_look_at" END,
       "is_told" = o."is_told" OR coalesce(${used}, false),
       "updated_at" = greatest(o."updated_at", clock_timestamp())
     FROM "evm_address" e WHERE ${NONCE_NEWS} AND o."id" = ANY($4::bigint[])`,
    [network, headHeight, confirmedHeight, versions.map(({ id }) => id)],
  );
}
