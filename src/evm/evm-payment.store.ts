import { Inject, Injectable } from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';
import { PREPARE_RETENTION_MS, PREPARE_TTL_MS } from '../bitcoin/bitcoin-limits';
import { HANDOVER_ACCEPTED_SETTLE_SQL, HANDOVER_SETTLE_SQL } from '../bitcoin/bitcoin-send.store';
import { LockDeadline } from '../common/lock-deadline';
import { walletError } from '../common/wallet-error';
import type { Queryable } from '../database/read-snapshot';
import {
  OpenCryptoPayKey,
  handoverPays,
  lockOpenCryptoPay,
  sparkSendPays,
} from '../open-crypto-pay/open-crypto-pay-guard';
import {
  ConfirmationRunner,
  UsableConfirmation,
  useTransactionConfirmation,
} from '../passkey/transaction-confirmation-use';
import type { EvmPaymentRefusal } from './evm-api.types';
import type { EvmPrice } from './evm-fees';
import type { Hex } from './evm-hex';
import { EVM_NETWORKS, EvmNetworkId } from './evm-networks';
import { BALANCE_UNREAD, EvmBalanceRow, EvmOpenRow, OPEN_VERSIONS_JSON, fundsOf } from './evm-open-versions';
import {
  ESTIMATE_SECONDS,
  EVM_OUTGOING_CHANNEL,
  EVM_PAYMENT_LOCK_SQL,
  EVM_PREPARE_CHANNEL,
  EvmFunds,
  paymentLockKey,
} from './evm-payment';
import { nativeAssetOf } from './evm-payment-answer';
import {
  ENDED_IN_BLOCK_SQL,
  EvmHandoverFacts,
  EvmOutgoingState,
  EvmPaymentKind,
  EvmVersion,
  LIVE_STATES_SQL,
} from './evm-payment-states';

/**
 * How long the transaction of a payment waits for all its locks together. One under the lock takes a few milliseconds,
 * so one that waits longer is not served sooner by waiting on, and no request comes near the 500 ms of its endpoint with
 * it: a request has one such transaction.
 */
export const EVM_LOCK_TIMEOUT_MS = 100;

/** A payment as it is stored, with its versions. Amounts are decimal strings. */
export type EvmPaymentRow = {
  id: string;
  from: Hex;
  kind: EvmPaymentKind;
  replacesId: string | null;
  nonce: string;
  version: number;
  action: string;
  params: unknown;
  type: 'eip1559' | 'legacy';
  maxFee: string;
  priorityFee: string | null;
  state: 'estimating' | 'prepared' | 'refused';
  refusal: EvmPaymentRefusal | null;
  result: unknown;
  callTo: Hex | null;
  callValue: string | null;
  callData: Hex | null;
  gasLimit: string | null;
  l1Fee: string | null;
  signingHash: Hex | null;
  expiresAt: Date;
  submitted: boolean;
  /** It can still be submitted. */
  live: boolean;
  /** Its estimate did not come in time. */
  overdue: boolean;
  status: EvmOutgoingState | null;
  hash: Hex | null;
  confirmations: number;
  /** The versions of its payment that were signed and not rejected, oldest first. */
  versions: (EvmVersion & { maxFee: string; priorityFee: string | null; raw: Hex | null })[];
  /**
   * For a payment that was not sent itself: the versions of the one that sent the very same transaction under another
   * `prepareId`, whichever signature it has; empty when there is none. Together they can only be paid once.
   */
  same: EvmVersion[];
  /** The OpenCryptoPay payment it pays (README.md, "OpenCryptoPay"); null or absent for every other payment. */
  openCryptoPayId?: string | null;
  /**
   * What the answer names as `openCryptoPayId`: the OpenCryptoPay payment this payment pays, or whose payment this
   * version takes back (the cancellation of it); null or absent for every other payment.
   */
  openCryptoPayOf?: string | null;
  /** Set for the payment the provider of that link broadcasts: until when it may be handed over. */
  handoverUntil?: Date | null;
  /**
   * Of a payment, or a version of one, that was signed for the provider of an OpenCryptoPay link: whether it may be taken
   * back by now ({@link evmRecoverableAtSql}). Null or absent for every other payment.
   */
  handover?: EvmHandoverFacts | null;
};

/**
 * SQL: from when on the payment of the outbox row `alias`, which the provider of an OpenCryptoPay link broadcasts, may be
 * taken back with a cancellation at its nonce; null while it may not be. It was handed over, no block has it and the
 * chain does not count its nonce as used as far as the chain sync knows, and no other version of it stands. The times
 * are those of a Bitcoin payment (`recoverableAtSql`): an hour after the last hand-over while its outcome is not known,
 * 14 days once the provider took it. One that was never handed over needs none: it ends `rejected` and reserves nothing.
 *
 * One the provider took and never published has an earlier time: the provider answers the hash also where its own
 * broadcast failed without a definite refusal, and this service never sends the transaction. So an acceptance no node
 * confirms is an outcome nobody knows, with the time of one: an hour from when the follower first found the
 * transaction at no node, with its nonce not counted, and has found it so at every look since (`handover_unseen_since`,
 * `EvmPaymentSyncStore.noteHandoverLook`). The Bitcoin payment has no such time because the coins of one payment hold
 * no other payment back; here every later payment of the address waits behind the nonce. Taking it back can never pay
 * twice: the cancellation has the same nonce, so at most one of the two is ever in a block.
 */
export const evmRecoverableAtSql = (alias: string) => `CASE
  WHEN ${alias}."handover_sent_at" IS NOT NULL AND ${alias}."status" IN (${LIVE_STATES_SQL})
    AND ${alias}."height" IS NULL AND ${alias}."nonce_height" IS NULL
    AND NOT EXISTS (SELECT 1 FROM "evm_outgoing_transaction" rv
      WHERE rv."network_id" = ${alias}."network_id" AND rv."from" = ${alias}."from" AND rv."nonce" = ${alias}."nonce"
        AND rv."id" <> ${alias}."id" AND rv."status" <> 'rejected')
  THEN CASE ${alias}."status"
    WHEN 'queued' THEN ${alias}."handover_sent_at" + ${HANDOVER_SETTLE_SQL}
    ELSE least(${alias}."handover_sent_at" + ${HANDOVER_ACCEPTED_SETTLE_SQL},
      ${alias}."handover_unseen_since" + ${HANDOVER_SETTLE_SQL}) END END`;

/** Everything a prepare checks, read in one statement. */
export type EvmSpendContext = {
  address: Hex | null;
  headAgeSeconds: number | null;
  feeAgeSeconds: number | null;
  /** Null before the address was read. */
  chainNonce: string | null;
  isListed: boolean;
};

const PAYMENT = (raws: boolean) => `SELECT p."id", p."from", p."kind", p."replaces_id" AS "replacesId",
    p."nonce"::text AS "nonce", p."version", p."action", p."params", p."type", p."max_fee"::text AS "maxFee",
    p."priority_fee"::text AS "priorityFee", p."state", p."refusal", p."result", p."call_to" AS "callTo",
    p."call_value"::text AS "callValue", p."call_data" AS "callData", p."gas_limit"::text AS "gasLimit",
    p."l1_fee"::text AS "l1Fee", p."signing_hash" AS "signingHash", p."expires_at" AS "expiresAt",
    p."submitted_at" IS NOT NULL AS "submitted", p."expires_at" > clock_timestamp() AS "live",
    p."state" = 'estimating' AND p."created_at" < clock_timestamp() - make_interval(secs => ${ESTIMATE_SECONDS})
      AS "overdue",
    o."status", o."hash",
    CASE WHEN o."height" IS NULL THEN 0
      ELSE greatest(coalesce(h."height", 0) - o."height" + 1, 1)::integer END AS "confirmations",
    coalesce((
      SELECT jsonb_agg(jsonb_build_object('version', x."version", 'kind', q."kind", 'status', x."status",
        'height', x."height", 'nonceUsed', x."nonce_height" IS NOT NULL, 'maxFee', q."max_fee"::text, 'priorityFee', q."priority_fee"::text, 'raw', ${
          raws ? `CASE WHEN p."kind" <> 'payment' AND p."state" = 'prepared' THEN x."raw" END` : 'NULL'
        }) ORDER BY x."version")
      FROM "evm_prepared_payment" q JOIN "evm_outgoing_transaction" x ON x."prepare_id" = q."id"
      WHERE (q."id" = coalesce(p."replaces_id", p."id") OR q."replaces_id" = coalesce(p."replaces_id", p."id"))
        AND x."status" <> 'rejected'
    ), '[]'::jsonb) AS "versions",
    CASE WHEN coalesce(o."status", 'rejected') = 'rejected' AND p."signing_hash" IS NOT NULL THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object('version', x."version", 'kind', q."kind", 'status', x."status",
        'height', x."height", 'nonceUsed', x."nonce_height" IS NOT NULL) ORDER BY x."version")
      FROM "evm_outgoing_transaction" x JOIN "evm_prepared_payment" q ON q."id" = x."prepare_id"
      WHERE x."network_id" = p."network_id" AND x."from" = p."from" AND x."nonce" = p."nonce"
        AND x."status" <> 'rejected' AND EXISTS (
          SELECT 1 FROM "evm_outgoing_transaction" y JOIN "evm_prepared_payment" s ON s."id" = y."prepare_id"
          WHERE y."network_id" = p."network_id" AND y."from" = p."from" AND y."nonce" = p."nonce"
            AND y."status" <> 'rejected' AND s."id" <> p."id" AND s."signing_hash" = p."signing_hash"
        )
    ), '[]'::jsonb) ELSE '[]'::jsonb END AS "same",
    p."open_crypto_pay_id" AS "openCryptoPayId", p."handover_until" AS "handoverUntil",
    coalesce(p."open_crypto_pay_id", (SELECT r."open_crypto_pay_id" FROM "evm_prepared_payment" r
      WHERE r."id" = p."replaces_id")) AS "openCryptoPayOf",
    (SELECT jsonb_build_object('recoverable', coalesce(${evmRecoverableAtSql('f')} <= clock_timestamp(), false))
     FROM "evm_outgoing_transaction" f
     WHERE f."prepare_id" = coalesce(p."replaces_id", p."id") AND f."handover_until" IS NOT NULL) AS "handover"
  FROM "evm_prepared_payment" p
  LEFT JOIN "evm_outgoing_transaction" o ON o."prepare_id" = p."id"
  LEFT JOIN "evm_chain_head" h ON h."network_id" = p."network_id"`;

/** Anything that runs a query: the pool, or the transaction of a payment. */
type Runner = Pick<DataSource, 'query'>;

/** The payments of the EVM networks, as the routes read and write them. */
@Injectable()
export class EvmPaymentStore {
  constructor(@Inject(DataSource) private readonly db: Pick<DataSource, 'query' | 'transaction'>) {}

  /** A payment of the account; null for one that is not its own, or of another network. */
  payment(accountId: string, network: EvmNetworkId, prepareId: string): Promise<EvmPaymentRow | null> {
    return paymentOf(this.db, accountId, network, prepareId);
  }

  /**
   * The signed payments of the account: first those that are `queued` or `broadcast`, then those that ended in the last 7
   * days, each newest first, at most 50.
   */
  outgoing(accountId: string, network: EvmNetworkId, db: Queryable = this.db): Promise<EvmPaymentRow[]> {
    return db.query(
      `${PAYMENT(false)} WHERE o."wallet_account_id" = $1 AND o."network_id" = $2
         AND (o."ended_at" IS NULL OR o."ended_at" > now() - interval '7 days')
       ORDER BY o."ended_at" IS NOT NULL, o."created_at" DESC, o."id" DESC LIMIT 50`,
      [accountId, network],
    );
  }

  async context(accountId: string, network: EvmNetworkId, assetId: string | null): Promise<EvmSpendContext> {
    const [row]: EvmSpendContext[] = await this.db.query(
      `SELECT a."address", extract(epoch FROM now() - h."synced_at")::float AS "headAgeSeconds",
         extract(epoch FROM now() - f."synced_at")::float AS "feeAgeSeconds",
         CASE WHEN e."synced_at" IS NOT NULL THEN e."nonce"::text END AS "chainNonce",
         EXISTS (SELECT 1 FROM "wallet_asset" w WHERE w."id" = $3 AND w."network_id" = $2 AND w."send") AS "isListed"
       FROM (SELECT 1) one
       LEFT JOIN "evm_account_address" a ON a."wallet_account_id" = $1
       LEFT JOIN "evm_chain_head" h ON h."network_id" = $2
       LEFT JOIN "evm_fee" f ON f."network_id" = $2
       LEFT JOIN "evm_address" e ON e."network_id" = $2 AND e."address" = a."address"`,
      [accountId, network, assetId],
    );
    return row;
  }

  /** Whether a payment of the account on the network is queued whose outcome nobody knows yet ({@link unresolvedOf}). */
  async unresolved(accountId: string, network: EvmNetworkId, db: Queryable = this.db): Promise<boolean> {
    return (await unresolvedOf(db, accountId, network)) !== null;
  }

  /**
   * One transaction under the lock of the address on the network, which every prepare, submit and release of it holds,
   * also those of another account with the same address, and the sync service while it decides to send. 503
   * `SpendLockBusy` when its locks are not free within {@link EVM_LOCK_TIMEOUT_MS} together: nothing is written then,
   * and the client tries again.
   */
  async underLock<T>(
    network: EvmNetworkId,
    address: Hex,
    work: (payments: EvmPaymentTransaction) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.db.transaction(async (tx) => {
        const runner = new LockDeadline(tx, EVM_LOCK_TIMEOUT_MS).runner();
        await runner.query(EVM_PAYMENT_LOCK_SQL, [paymentLockKey(network, address)]);
        return work(new EvmPaymentTransaction(runner, network, address));
      });
    } catch (error) {
      if (error instanceof QueryFailedError && (error.driverError as { code?: string }).code === '55P03') {
        throw walletError(503, 'SpendLockBusy');
      }
      throw error;
    }
  }
}

async function paymentOf(
  db: Runner,
  accountId: string,
  network: EvmNetworkId,
  prepareId: string,
): Promise<EvmPaymentRow | null> {
  const rows: EvmPaymentRow[] = await db.query(
    `${PAYMENT(true)} WHERE p."id" = $1 AND p."wallet_account_id" = $2 AND p."network_id" = $3`,
    [prepareId, accountId, network],
  );
  return rows[0] ?? null;
}

/**
 * A queued payment of the account on the network whose outcome nobody knows yet, so the account starts no other one: no
 * version of it is in a block. One statement over all payments of the account, for the answer of the account and for
 * every prepare and submit alike.
 *
 * The payment of an OpenCryptoPay link (`handover_until`) counts also once its provider took it (`broadcast`), until a
 * version of its nonce is in a block: this service never sends it, so it cannot fill the nonce itself when the provider
 * did not publish it, and a later payment would take the next nonce and wait behind that gap. Its cancellation is no
 * new payment and stays possible.
 */
async function unresolvedOf(db: Queryable, accountId: string, network: EvmNetworkId): Promise<string | null> {
  const rows: { prepare_id: string }[] = await db.query(
    `SELECT o."prepare_id" FROM "evm_outgoing_transaction" o
     WHERE o."wallet_account_id" = $1 AND o."network_id" = $2
       AND (o."status" = 'queued' OR (o."status" = 'broadcast' AND o."handover_until" IS NOT NULL))
       AND NOT EXISTS (
       SELECT 1 FROM "evm_outgoing_transaction" m
       WHERE m."network_id" = o."network_id" AND m."from" = o."from" AND m."nonce" = o."nonce"
         AND m."status" <> 'rejected' AND (m."height" IS NOT NULL OR m."status" IN (${ENDED_IN_BLOCK_SQL}))
     ) LIMIT 1`,
    [accountId, network],
  );
  return rows[0]?.prepare_id ?? null;
}

export type EvmNewPayment = {
  kind: EvmPaymentKind;
  replacesId: string | null;
  nonce: string;
  version: number;
  action: string;
  params: unknown;
  type: 'eip1559' | 'legacy';
  price: EvmPrice;
  /**
   * For the payment of an OpenCryptoPay link, which its provider broadcasts: the payment it pays, and until when it may
   * be handed over. It cannot be signed after that time either.
   */
  handover?: { openCryptoPayId: string; until: Date };
};

/** What a payment writes, under the lock of its address. */
export class EvmPaymentTransaction {
  constructor(
    private readonly tx: Runner & ConfirmationRunner,
    private readonly network: EvmNetworkId,
    private readonly address: Hex,
  ) {}

  payment(accountId: string, prepareId: string): Promise<EvmPaymentRow | null> {
    return paymentOf(this.tx, accountId, this.network, prepareId);
  }

  /** The one of {@link unresolvedOf}. */
  unresolved(accountId: string): Promise<string | null> {
    return unresolvedOf(this.tx, accountId, this.network);
  }

  /**
   * The balances of the address as they were read last and the open payments of it, both of one moment; without the
   * payments of `exceptNonce`, which a version of that nonce takes the place of.
   */
  async funds(exceptNonce: string | null = null): Promise<EvmFunds> {
    const nativeAssetId = nativeAssetOf(EVM_NETWORKS[this.network]);
    const [row]: { assets: EvmBalanceRow[]; open: EvmOpenRow[] }[] = await this.tx.query(
      `SELECT coalesce((
         SELECT jsonb_agg(jsonb_build_object('id', b."asset_id", 'amount', b."amount"::text, 'unread', ${BALANCE_UNREAD}))
         FROM "evm_balance" b WHERE b."network_id" = $1 AND b."address" = $2
       ), '[]'::jsonb) AS "assets", ${OPEN_VERSIONS_JSON} AS "open"`,
      [this.network, this.address, exceptNonce, nativeAssetId],
    );
    return fundsOf(row, nativeAssetId);
  }

  /**
   * The lowest nonce the address has not used: from the one the chain counts on, also where nothing explains yet what used
   * the ones before, or the one after the last payment that ended on the chain when the address was not read since, the
   * first without a version that is queued or sent. The states are those of `evm-payment-states.ts`.
   */
  async freeNonce(): Promise<string> {
    const [row]: { nonce: string }[] = await this.tx.query(
      `WITH first AS (
         SELECT greatest(
           (SELECT greatest("nonce", "chain_nonce") FROM "evm_address" WHERE "network_id" = $1 AND "address" = $2),
           (SELECT max("nonce") + 1 FROM "evm_outgoing_transaction" WHERE "network_id" = $1 AND "from" = $2
              AND "status" IN (${ENDED_IN_BLOCK_SQL}, 'replaced'))
         ) AS "nonce"
       ), live AS (
         SELECT DISTINCT "nonce" FROM "evm_outgoing_transaction"
         WHERE "network_id" = $1 AND "from" = $2 AND "status" IN (${LIVE_STATES_SQL})
       )
       SELECT min(candidate."nonce")::text AS "nonce" FROM (
         SELECT "nonce" FROM first UNION ALL SELECT live."nonce" + 1 FROM live, first WHERE live."nonce" >= first."nonce"
       ) candidate WHERE NOT EXISTS (SELECT 1 FROM live WHERE live."nonce" = candidate."nonce")`,
      [this.network, this.address],
    );
    return row.nonce;
  }

  /** Ends the payments of the account on the network that were not submitted. */
  async release(accountId: string): Promise<void> {
    await this.tx.query(
      `UPDATE "evm_prepared_payment" SET "expires_at" = clock_timestamp()
       WHERE "wallet_account_id" = $1 AND "network_id" = $2 AND "submitted_at" IS NULL
         AND "expires_at" > clock_timestamp()`,
      [accountId, this.network],
    );
  }

  /** Ends one payment that was not submitted. */
  async end(prepareId: string): Promise<void> {
    await this.tx.query(
      `UPDATE "evm_prepared_payment" SET "expires_at" = least("expires_at", clock_timestamp()) WHERE "id" = $1`,
      [prepareId],
    );
  }

  /** Stores a payment and asks the sync service for its estimate. Also deletes some of those that ended a day ago. */
  async prepare(accountId: string, payment: EvmNewPayment): Promise<string> {
    await this.tx.query(
      `DELETE FROM "evm_prepared_payment" WHERE "id" IN (
         SELECT "id" FROM "evm_prepared_payment" WHERE "submitted_at" IS NULL
           AND "expires_at" < now() - make_interval(secs => ${PREPARE_RETENTION_MS / 1000})
         ORDER BY "expires_at" LIMIT 100 FOR UPDATE SKIP LOCKED
       )`,
    );
    const { kind, replacesId, nonce, version, action, params, type, price, handover } = payment;
    const [row]: { id: string }[] = await this.tx.query(
      `INSERT INTO "evm_prepared_payment" ("wallet_account_id", "network_id", "from", "kind", "replaces_id", "nonce",
         "version", "action", "params", "type", "max_fee", "priority_fee", "open_crypto_pay_id", "handover_until",
         "expires_at")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13::uuid, $14::timestamptz,
         least(clock_timestamp() + make_interval(secs => ${PREPARE_TTL_MS / 1000}), $14::timestamptz)) RETURNING "id"`,
      [
        accountId,
        this.network,
        this.address,
        kind,
        replacesId,
        nonce,
        version,
        action,
        JSON.stringify(params),
        type,
        price.maxFee.toString(),
        price.priorityFee?.toString() ?? null,
        handover?.openCryptoPayId ?? null,
        handover?.until ?? null,
      ],
    );
    await this.tx.query(`SELECT pg_notify('${EVM_PREPARE_CHANNEL}', $1)`, [this.network]);
    return row.id;
  }

  /** Whether another payment of the address took the nonce of this one, or this version of it, or the chain counts it. */
  async isNonceTaken({ kind, nonce, version }: Pick<EvmPaymentRow, 'kind' | 'nonce' | 'version'>): Promise<boolean> {
    const [row]: { taken: boolean }[] = await this.tx.query(
      `SELECT EXISTS (
         SELECT 1 FROM "evm_outgoing_transaction" WHERE "network_id" = $1 AND "from" = $2 AND "nonce" = $3::bigint
           AND "status" <> 'rejected' AND ($4::boolean OR "version" >= $5::integer)
       ) OR EXISTS (
         SELECT 1 FROM "evm_address"
         WHERE "network_id" = $1 AND "address" = $2 AND greatest("nonce", "chain_nonce") > $3::bigint
       ) AS "taken"`,
      [this.network, this.address, nonce, kind === 'payment', version],
    );
    return row.taken;
  }

  /**
   * Whether the OpenCryptoPay payment `key` is paid or may be: another payment handed to its provider, on Bitcoin or an
   * EVM network, or a Spark send of it, stands (`handoverPays`, `sparkSendPays`). Under the lock every way of paying
   * takes, so of two that run at the same time the second sees the first.
   */
  async openCryptoPayUnresolved(accountId: string, key: OpenCryptoPayKey): Promise<boolean> {
    await lockOpenCryptoPay(this.tx, accountId);
    return (await handoverPays(this.tx, accountId, key)) || (await sparkSendPays(this.tx, accountId, key));
  }

  /**
   * Uses up the confirmation, queues the signed payment and wakes whoever sends it, all in this transaction: the
   * broadcaster, or for the payment of an OpenCryptoPay link (`handover_until`) the hand-over job, which hands it to the
   * provider. Such a row is due for no node (`next_attempt_at` null), and the broadcaster never takes it, whatever its times say.
   */
  async queue(
    accountId: string,
    payment: EvmPaymentRow,
    signed: { hash: Hex; raw: Hex; feeCeiling: bigint },
    confirmation: UsableConfirmation | null,
  ): Promise<void> {
    await useTransactionConfirmation(this.tx, confirmation);
    await this.tx.query(`UPDATE "evm_prepared_payment" SET "submitted_at" = clock_timestamp() WHERE "id" = $1`, [
      payment.id,
    ]);
    await this.tx.query(
      `INSERT INTO "evm_outgoing_transaction" ("prepare_id", "wallet_account_id", "network_id", "from", "nonce",
         "version", "action", "result", "call_to", "call_value", "hash", "raw", "fee_ceiling", "open_crypto_pay_id",
         "handover_until", "next_attempt_at", "handover_attempt_at")
       SELECT "id", $2, "network_id", "from", "nonce", "version", "action", "result", "call_to", "call_value", $3, $4, $5,
         "open_crypto_pay_id", "handover_until", CASE WHEN "handover_until" IS NULL THEN clock_timestamp() END,
         CASE WHEN "handover_until" IS NOT NULL THEN clock_timestamp() END
       FROM "evm_prepared_payment" WHERE "id" = $1`,
      [payment.id, accountId, signed.hash, signed.raw, signed.feeCeiling.toString()],
    );
    await this.tx.query(`SELECT pg_notify('${EVM_OUTGOING_CHANNEL}', $1)`, [this.network]);
  }
}
