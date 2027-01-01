/**
 * The SQL of the Spark endpoints (docs/spark-spike.md, step S1). Every statement reads or writes only the Spark tables
 * of migrations 1798200000000-SparkWallet, 1798360000000-SparkIdentityProof, 1799380000000-SparkSendRenew,
 * 1799410000000-SparkSendLookup, 1799440000000-SparkSendConfirmation, 1799573400000-SparkLiveEvents (the refreshes),
 * 1799512000000-DfxSwap and 1799556360000-OpenCryptoPaySend, the account's stored Spark address and its LNURL lookups
 * (`lnurl_lookup`), reads the current price the sync service keeps (`price_quote`) and the asset registry
 * (`wallet_asset`), and uses up the passkey
 * challenge of a confirmation (`confirmSendWith`, `useTransactionConfirmation`); nothing here reaches Spark, Breez or
 * the SSP. Writes name only the columns the `wallet_api` role may write.
 */
import { walletError } from '../common/wallet-error';
import { SPARK_OPEN_INVOICE_PREDICATE } from '../migrations/1798200000000-SparkWallet';
import { SPARK_OPEN_IDENTITY_INDEX } from '../migrations/1798360000000-SparkIdentityProof';
import { PRICE_ASSET } from '../prices/price-periods';
import { LnurlLookupRow, toLookup } from '../lnurl/lnurl-lookup.store';
import type { ScanToPayOffer } from '../lnurl/lnurl-offer';
import {
  handoverPays,
  lockOpenCryptoPay,
  lookupPaymentKey,
  sparkSendPays,
} from '../open-crypto-pay/open-crypto-pay-guard';
import { PaymentSwap, storedSwap } from '../swap/payment-swap';
import type { SparkIdentityPurpose } from './spark-identity-proof';
import type { BalanceQuote } from './spark-balance-fiat';
import {
  RefreshRow,
  SPARK_REFRESH_LIMIT,
  SPARK_REFRESH_TIMEOUT_CODE,
  SPARK_REFRESH_TIMEOUT_SECONDS,
  SPARK_REFRESH_WINDOW_SECONDS,
} from './spark-refresh';

/** True for the error of a session on an identity that another account's open session holds already. */
export function isOpenIdentityConflict(error: unknown): boolean {
  const failure = error as { code?: unknown; constraint?: unknown } | null;
  return failure?.code === '23505' && failure.constraint === SPARK_OPEN_IDENTITY_INDEX;
}

/** Anything that runs SQL: the TypeORM DataSource in the service, a recording fake in the tests. */
export interface SparkDb {
  query(sql: string, params?: unknown[]): Promise<any[]>;
  /** Runs `work` in one transaction (TypeORM's `DataSource.transaction`). */
  transaction<T>(work: (tx: Pick<SparkDb, 'query'>) => Promise<T>): Promise<T>;
}

/**
 * Class key of the advisory lock that serializes the open-request cap of one account (`createReceive`, `createSend`);
 * the second key is the account. One key for both kinds: they are rare, and a send never waits long for a receive.
 */
export const SPARK_REQUEST_ADVISORY_LOCK = 481201020;

/** Postgres notification channels the sync service listens on (it also polls, so a lost notification only delays). */
export const SPARK_CHANNELS = {
  session: 'spark_session',
  signAnswer: 'spark_sign_answer',
  receive: 'spark_receive',
  send: 'spark_send',
  refresh: 'spark_refresh',
} as const;

export type SessionRow = {
  identityPublicKey: string;
  startedAt: Date;
  lastSeenAt: Date;
  endedAt: Date | null;
};

export type WalletStateRow = {
  status: string;
  errorCode: string | null;
  balanceSats: number | null;
  /** The transfers that wait at the operators and are not claimed yet, or null when none is known. */
  incoming: { count: number; amountSats: number } | null;
  syncedAt: Date | null;
  updatedAt: Date;
};

export type SignRequestRow = {
  id: string;
  job: string;
  jobRef: string | null;
  signer: string;
  method: string;
  request: unknown;
  createdAt: Date;
  expiresAt: Date;
};

export type SignRequestStatusRow = { status: string; expired: boolean };

/**
 * The code of a refusal for size: the device's answer or signature was not stored because it was too large (413
 * `SparkAnswerTooLarge`). The device refuses the sign request, or closes the send, with it instead of sending the
 * same bytes again; either way the send ends `failed` with this error code.
 */
export const SPARK_ANSWER_TOO_LARGE_CODE = 'answer-too-large';

/** The payment methods of the SDK that the payment list answers; a payment of another method is not listed. */
export const LISTED_PAYMENT_METHODS = ['lightning', 'spark'] as const;

/**
 * A payment of the list, as stored by the sync service. `direction` and `status` are closed sets of the table (its
 * CHECK constraints), `method` is one of `LISTED_PAYMENT_METHODS` (the query lists no other).
 */
export type PaymentRow = {
  id: string;
  direction: 'send' | 'receive';
  method: (typeof LISTED_PAYMENT_METHODS)[number];
  status: 'pending' | 'completed' | 'failed';
  amountSats: number;
  feeSats: number;
  paidAt: Date;
  /** The BOLT11 invoice the SDK reports with a Lightning payment, or null. */
  invoice: string | null;
  /** The description the SDK reports with a Lightning payment, or null. */
  description: string | null;
  /** The destination of the account's send that made this payment (`spark_send_request.payment_id`), or null. */
  sendDestination: string | null;
};

export type ReceiveRow = {
  id: string;
  method: string;
  amountSats: number | null;
  description: string | null;
  /**
   * For an invoice asked for in fiat (migration 1799420000000-SparkReceiveFiat): the amount the user entered and the
   * price it was converted with, once, into `amountSats`; null for one asked for in sats or without an amount.
   */
  fiat: SendFiat | null;
  status: string;
  paymentRequest: string | null;
  errorCode: string | null;
  /** The time of the completed payment of the request's invoice, as the sync service stored it; null without one. */
  paidAt: Date | null;
  /** The id of that payment in `spark_payment`; null without one. */
  paymentId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The fiat amount of a send and the price it was converted with (`price_quote`), as the endpoints store them. */
export type SendFiat = { amount: string; currency: string; price: number; priceTime: Date };

export type SendQuoteRow = { price: number; sourceTime: Date; syncedAt: Date; simulated: boolean };

/** The lookup a send of a scanned LNURL-pay or OpenCryptoPay link was made from, with its offer as it was then. */
export type SendLnurl = { lookupId: string; offer: ScanToPayOffer };

/** As a new send stores it: with the OpenCryptoPay payment its lookup was made for, which the send pays. */
export type NewSendLnurl = SendLnurl & { openCryptoPayId?: string };

export type NewSend = {
  destination: string;
  amountSats: number | null;
  clientRequestId: string | null;
  fiat: SendFiat | null;
  /** For a send of a lookup (migration 1799410000000-SparkSendLookup); absent or null otherwise. */
  lnurl?: NewSendLnurl | null;
  /** For the deposit of a swap through DFX (migration 1799512000000-DfxSwap); absent or null otherwise. */
  dfxSwap?: PaymentSwap | null;
};

export type SendRow = {
  id: string;
  destination: string;
  amountSats: number | null;
  /** The request id of the device, or null for a send without one. */
  clientRequestId: string | null;
  /** Set when the amount was entered in fiat: `amountSats` is its conversion at `price`. */
  fiat: SendFiat | null;
  /** Set for a send of a lookup: its id and its offer, whose invoice is `destination`. */
  lnurl: SendLnurl | null;
  /** The swap through DFX whose deposit the send pays (README.md, "Swap"), or null. Not the leaf swap (`swapSats`). */
  dfxSwap: PaymentSwap | null;
  status: string;
  package: unknown;
  /** With `package`: the sign context of the leaves it gives away, as the sync service stored it; else null. */
  signContext: unknown;
  /** Set while the send is prepared without a package: the value of the leaves a swap gives away first. */
  swapSats: number | null;
  /** When the device said the user confirmed the send with its swap, or null. */
  confirmedAt: Date | null;
  /**
   * The passkey confirmation of the send (feature `transactionPasskeyConfirmation`, migration
   * 1799440000000-SparkSendConfirmation): when wallet-api took it and the amount and fee it was bound to; all null
   * without one.
   */
  passkeyConfirmation: { at: Date; amountSat: number; feeSat: number } | null;
  amountSat: number | null;
  feeSat: number | null;
  target: unknown;
  paymentId: string | null;
  errorCode: string | null;
  createdAt: Date;
  preparedAt: Date | null;
  signedAt: Date | null;
  publishedAt: Date | null;
  expiresAt: Date | null;
  updatedAt: Date;
};

/** Postgres `bigint` arrives as a string; sats always fit a safe integer (21e14 < 2^53). */
function sats(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

const SIGN_REQUEST_COLUMNS = `"id", "job", "job_ref", "signer", "method", "request", "created_at", "expires_at"`;
const RECEIVE_COLUMNS = `"id", "method", "amount_sats", "description", "fiat_amount", "fiat_currency", "fiat_price",
  "fiat_price_time", "status", "payment_request", "error_code", "created_at", "updated_at"`;
const SEND_COLUMNS = `"id", "destination", "amount_sats", "client_request_id", "fiat_amount", "fiat_currency",
  "fiat_price", "fiat_price_time", "status", "package", "sign_context", "swap_sats", "confirmed_at",
  "passkey_confirmed_at", "confirmed_amount_sat", "confirmed_fee_sat", "amount_sat",
  "fee_sat", "target", "lnurl_lookup_id", "lnurl_offer", "swap",
  "payment_id", "error_code", "created_at", "prepared_at", "signed_at", "published_at", "expires_at", "updated_at"`;
/** The sends that count against the open cap of an account. */
const OPEN_SEND_STATUSES = `('requested', 'prepared', 'signed', 'publishing')`;
/** The sends that are not final: the open ones, and those whose publish has no certain outcome yet. */
const UNFINISHED_SEND_STATUSES = `('requested', 'prepared', 'signed', 'publishing', 'unknown')`;

const REFRESH_COLUMNS = `"id", "status", "requested_at", "finished_at", "error_code",
  "requested_at" + interval '${SPARK_REFRESH_TIMEOUT_SECONDS} seconds' <= clock_timestamp() AS "overdue"`;

function toRefresh(row: any): RefreshRow {
  return {
    id: row.id,
    status: row.status,
    requestedAt: row.requested_at,
    finishedAt: row.finished_at,
    errorCode: row.error_code,
    overdue: row.overdue,
  };
}

function toSignRequest(row: any): SignRequestRow {
  return {
    id: row.id,
    job: row.job,
    jobRef: row.job_ref,
    signer: row.signer,
    method: row.method,
    request: row.request,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/** The four fiat columns of a send or a receive request: all four are set or none (the checks of the migrations). */
function toFiat(row: any): SendFiat | null {
  return row.fiat_amount === null
    ? null
    : {
        amount: row.fiat_amount,
        currency: row.fiat_currency,
        price: Number(row.fiat_price),
        priceTime: row.fiat_price_time,
      };
}

function toReceive(row: any): ReceiveRow {
  return {
    id: row.id,
    method: row.method,
    amountSats: sats(row.amount_sats),
    description: row.description,
    fiat: toFiat(row),
    status: row.status,
    paymentRequest: row.payment_request,
    errorCode: row.error_code,
    // A request that was just inserted has no payment columns.
    paidAt: row.paid_at ?? null,
    paymentId: row.paid_payment_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toSend(row: any): SendRow {
  return {
    id: row.id,
    destination: row.destination,
    amountSats: sats(row.amount_sats),
    clientRequestId: row.client_request_id,
    fiat: toFiat(row),
    // Both lookup columns are set or none (the check of migration 1799410000000-SparkSendLookup).
    lnurl: row.lnurl_lookup_id === null ? null : { lookupId: row.lnurl_lookup_id, offer: row.lnurl_offer },
    dfxSwap: storedSwap(row.swap),
    status: row.status,
    package: row.package,
    signContext: row.sign_context,
    swapSats: sats(row.swap_sats),
    confirmedAt: row.confirmed_at,
    // All three are set or none (the check of migration 1799440000000-SparkSendConfirmation).
    passkeyConfirmation:
      row.passkey_confirmed_at === null || row.passkey_confirmed_at === undefined
        ? null
        : {
            at: row.passkey_confirmed_at,
            amountSat: sats(row.confirmed_amount_sat) as number,
            feeSat: sats(row.confirmed_fee_sat) as number,
          },
    amountSat: sats(row.amount_sat),
    feeSat: sats(row.fee_sat),
    target: row.target,
    paymentId: row.payment_id,
    errorCode: row.error_code,
    createdAt: row.created_at,
    preparedAt: row.prepared_at,
    signedAt: row.signed_at,
    publishedAt: row.published_at,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  };
}

export class SparkStore {
  constructor(private readonly db: SparkDb) {}

  /** The identity key of the account's stored Spark address, or undefined when it has none. */
  async storedSparkAddress(accountId: string): Promise<string | undefined> {
    const [row] = await this.db.query(
      `SELECT "address" FROM "passkey_address" WHERE "wallet_account_id" = $1 AND "chain" = 'spark'`,
      [accountId],
    );
    return row?.address;
  }

  /** Stores the account's challenge for `purpose`, replacing the one before; answers when it expires. */
  async issueIdentityChallenge(
    accountId: string,
    purpose: SparkIdentityPurpose,
    identityPublicKey: string,
    challenge: string,
    lifetimeSeconds: number,
  ): Promise<{ expiresAt: Date }> {
    const [row] = await this.db.query(
      `WITH issued AS (
         INSERT INTO "spark_identity_challenge"
           ("wallet_account_id", "purpose", "identity_public_key", "challenge", "expires_at")
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
         ON CONFLICT ("wallet_account_id", "purpose") DO UPDATE SET
           "identity_public_key" = EXCLUDED."identity_public_key",
           "challenge" = EXCLUDED."challenge",
           "created_at" = now(),
           "expires_at" = EXCLUDED."expires_at"
         RETURNING "expires_at"
       )
       SELECT "expires_at" FROM issued`,
      [accountId, purpose, identityPublicKey, challenge, lifetimeSeconds],
    );
    return { expiresAt: row.expires_at };
  }

  /**
   * Takes (deletes) the account's challenge for `purpose` with the value `challenge`, and answers whether it was issued
   * for `identityPublicKey` and has not expired. A challenge is taken by the first proof that names it, whether that
   * proof holds or not.
   */
  async takeIdentityChallenge(
    accountId: string,
    purpose: SparkIdentityPurpose,
    identityPublicKey: string,
    challenge: string,
  ): Promise<boolean> {
    const [row] = await this.db.query(
      `WITH taken AS (
         DELETE FROM "spark_identity_challenge"
         WHERE "wallet_account_id" = $1 AND "purpose" = $2 AND "challenge" = $3
         RETURNING "identity_public_key", "expires_at"
       )
       SELECT ("identity_public_key" = $4 AND "expires_at" > now()) AS "valid" FROM taken`,
      [accountId, purpose, challenge, identityPublicKey],
    );
    return row?.valid === true;
  }

  /**
   * Ends the sessions of other accounts on `identityPublicKey` that are no longer live (not seen within `liveSeconds`),
   * so a device that left without ending its session does not keep the identity from a new one; notifies the sync
   * service for each.
   */
  async endStaleSessions(accountId: string, identityPublicKey: string, liveSeconds: number): Promise<void> {
    await this.db.query(
      `WITH ended AS (
         UPDATE "spark_session" SET "ended_at" = now()
         WHERE "identity_public_key" = $1 AND "wallet_account_id" <> $2 AND "ended_at" IS NULL
           AND "last_seen_at" <= now() - make_interval(secs => $3)
         RETURNING "wallet_account_id"
       )
       SELECT pg_notify($4, "wallet_account_id"::text) FROM ended`,
      [identityPublicKey, accountId, liveSeconds, SPARK_CHANNELS.session],
    );
  }

  /**
   * Starts or renews the device session; a new identity or an ended session starts afresh. Throws a unique violation of
   * `SPARK_OPEN_IDENTITY_INDEX` (see `isOpenIdentityConflict`) when another account holds a session on the identity.
   */
  async upsertSession(accountId: string, identityPublicKey: string): Promise<SessionRow> {
    const [row] = await this.db.query(
      `WITH upserted AS (
         INSERT INTO "spark_session" ("wallet_account_id", "identity_public_key")
         VALUES ($1, $2)
         ON CONFLICT ("wallet_account_id") DO UPDATE SET
           "identity_public_key" = EXCLUDED."identity_public_key",
           "started_at" = CASE
             WHEN "spark_session"."ended_at" IS NOT NULL
               OR "spark_session"."identity_public_key" <> EXCLUDED."identity_public_key"
             THEN now() ELSE "spark_session"."started_at" END,
           "last_seen_at" = now(),
           "ended_at" = NULL
         RETURNING "wallet_account_id", "identity_public_key", "started_at", "last_seen_at", "ended_at"
       )
       SELECT upserted.*, pg_notify($3, upserted."wallet_account_id"::text) IS NULL AS "notified" FROM upserted`,
      [accountId, identityPublicKey, SPARK_CHANNELS.session],
    );
    return {
      identityPublicKey: row.identity_public_key,
      startedAt: row.started_at,
      lastSeenAt: row.last_seen_at,
      endedAt: row.ended_at,
    };
  }

  /**
   * Marks a live session as seen now; false when there is none. Every write here runs inside `WITH … SELECT`: for a
   * bare `UPDATE … RETURNING`, TypeORM answers `[rows, affected]` instead of the rows.
   */
  async touchSession(accountId: string): Promise<boolean> {
    const rows = await this.db.query(
      `WITH touched AS (
         UPDATE "spark_session" SET "last_seen_at" = now()
         WHERE "wallet_account_id" = $1 AND "ended_at" IS NULL
         RETURNING "wallet_account_id"
       )
       SELECT "wallet_account_id" FROM touched`,
      [accountId],
    );
    return rows.length > 0;
  }

  async endSession(accountId: string): Promise<void> {
    await this.db.query(
      `WITH ended AS (
         UPDATE "spark_session" SET "ended_at" = now()
         WHERE "wallet_account_id" = $1 AND "ended_at" IS NULL
         RETURNING "wallet_account_id"
       )
       SELECT pg_notify($2, "wallet_account_id"::text) FROM ended`,
      [accountId, SPARK_CHANNELS.session],
    );
  }

  async session(accountId: string): Promise<SessionRow | undefined> {
    const [row] = await this.db.query(
      `SELECT "identity_public_key", "started_at", "last_seen_at", "ended_at"
       FROM "spark_session" WHERE "wallet_account_id" = $1`,
      [accountId],
    );
    return row
      ? {
          identityPublicKey: row.identity_public_key,
          startedAt: row.started_at,
          lastSeenAt: row.last_seen_at,
          endedAt: row.ended_at,
        }
      : undefined;
  }

  async walletState(accountId: string): Promise<WalletStateRow | undefined> {
    const [row] = await this.db.query(
      `SELECT "status", "error_code", "balance_sats", "incoming_count", "incoming_sats", "synced_at", "updated_at"
       FROM "spark_wallet_state" WHERE "wallet_account_id" = $1`,
      [accountId],
    );
    return row
      ? {
          status: row.status,
          errorCode: row.error_code,
          balanceSats: sats(row.balance_sats),
          // Both columns are set or none (the check of migration 1799573400000-SparkLiveEvents).
          incoming: row.incoming_count
            ? { count: row.incoming_count, amountSats: sats(row.incoming_sats) as number }
            : null,
          syncedAt: row.synced_at,
          updatedAt: row.updated_at,
        }
      : undefined;
  }

  /**
   * The account's newest refresh, or undefined when it never started one. One that still says `running` after its time is
   * about to be answered as timed out, for good, so it is read again under its lock: an end the sync service wrote in
   * time but had not committed counts, and after this read the sync service writes none any more (it reads the clock under
   * the same lock, `SparkSyncStore.endRefresh`).
   */
  async latestRefresh(accountId: string): Promise<RefreshRow | undefined> {
    const [row] = await this.db.query(
      `SELECT ${REFRESH_COLUMNS} FROM "spark_refresh" WHERE "wallet_account_id" = $1
       ORDER BY "requested_at" DESC LIMIT 1`,
      [accountId],
    );
    if (row?.status === 'running' && row.overdue) {
      const [final] = await this.db.query(`SELECT ${REFRESH_COLUMNS} FROM "spark_refresh" WHERE "id" = $1 FOR SHARE`, [
        row.id,
      ]);
      return final && toRefresh(final);
    }
    return row ? toRefresh(row) : undefined;
  }

  /**
   * Starts a refresh of the account and notifies the sync service, or joins the one that runs. Under the account's
   * request lock, so two requests at once start one refresh, and the refreshes of the window are counted in the
   * database: every process sees the same limit and a restart forgets nothing. A refresh past its time is ended first
   * (`timeout`), so it holds up no new one. Answers the seconds until the next start is allowed at the limit.
   */
  async startRefresh(accountId: string): Promise<{ row: RefreshRow; joined: boolean } | { retryAfter: number }> {
    return this.underRequestLock(accountId, async (tx) => {
      await tx.query(
        `WITH ended AS (
           UPDATE "spark_refresh" SET "status" = 'failed', "error_code" = $2,
             "finished_at" = "requested_at" + make_interval(secs => $3)
           WHERE "wallet_account_id" = $1 AND "status" = 'running'
             AND "requested_at" + make_interval(secs => $3) <= clock_timestamp()
           RETURNING "id"
         )
         SELECT "id" FROM ended`,
        [accountId, SPARK_REFRESH_TIMEOUT_CODE, SPARK_REFRESH_TIMEOUT_SECONDS],
      );
      const [running] = await tx.query(
        `SELECT ${REFRESH_COLUMNS} FROM "spark_refresh" WHERE "wallet_account_id" = $1 AND "status" = 'running'
         FOR SHARE`,
        [accountId],
      );
      if (running) {
        return { row: toRefresh(running), joined: true };
      }
      // The start that leaves the window first makes room for the next one.
      const [full] = await tx.query(
        `SELECT ceil(extract(epoch FROM "requested_at" + make_interval(secs => $2) - now()))::integer AS "retry_after"
         FROM "spark_refresh"
         WHERE "wallet_account_id" = $1 AND "requested_at" > now() - make_interval(secs => $2)
         ORDER BY "requested_at" DESC OFFSET $3 LIMIT 1`,
        [accountId, SPARK_REFRESH_WINDOW_SECONDS, SPARK_REFRESH_LIMIT - 1],
      );
      if (full) {
        return { retryAfter: Math.max(1, full.retry_after) };
      }
      const [row] = await tx.query(
        `WITH created AS (
           INSERT INTO "spark_refresh" ("wallet_account_id") VALUES ($1::uuid) RETURNING ${REFRESH_COLUMNS}
         )
         SELECT created.*, pg_notify($2, $1::uuid::text) IS NULL AS "notified" FROM created`,
        [accountId, SPARK_CHANNELS.refresh],
      );
      return { row: toRefresh(row), joined: false };
    });
  }

  /** The current prices of one bitcoin as the sync service keeps them (`price_quote`), one per currency it has. */
  async priceQuotes(): Promise<BalanceQuote[]> {
    const rows = await this.db.query(
      `SELECT "currency", "price", "source_time", "synced_at" FROM "price_quote" WHERE "asset" = $1 ORDER BY "currency"`,
      [PRICE_ASSET],
    );
    return rows.map((row) => ({
      currency: row.currency,
      price: Number(row.price),
      sourceTime: new Date(row.source_time),
      syncedAt: new Date(row.synced_at),
    }));
  }

  /** The pending, unexpired sign requests of the account, oldest first. */
  async pendingSignRequests(accountId: string, limit: number): Promise<SignRequestRow[]> {
    const rows = await this.db.query(
      `SELECT ${SIGN_REQUEST_COLUMNS} FROM "spark_sign_request"
       WHERE "wallet_account_id" = $1 AND "status" = 'pending' AND "expires_at" > now()
       ORDER BY "created_at", "id" LIMIT $2`,
      [accountId, limit],
    );
    return rows.map(toSignRequest);
  }

  /**
   * Closes a pending, unexpired sign request of the account with an answer or a refusal and notifies the sync service.
   * Returns false when no such request was open.
   */
  async closeSignRequest(
    accountId: string,
    id: string,
    close: { answer: unknown } | { refusalCode: string },
  ): Promise<boolean> {
    const answered = 'answer' in close;
    const rows = await this.db.query(
      `WITH closed AS (
         UPDATE "spark_sign_request" SET
           "status" = $3, "answer" = $4::jsonb, "refusal_code" = $5, "answered_at" = now()
         WHERE "id" = $1 AND "wallet_account_id" = $2 AND "status" = 'pending' AND "expires_at" > now()
         RETURNING "id"
       )
       SELECT pg_notify($6, "id"::text) FROM closed`,
      [
        id,
        accountId,
        answered ? 'answered' : 'refused',
        answered ? JSON.stringify(close.answer) : null,
        answered ? null : close.refusalCode,
        SPARK_CHANNELS.signAnswer,
      ],
    );
    return rows.length > 0;
  }

  /** Status of a sign request of the account (for the error of a failed close), or undefined. */
  async signRequestStatus(accountId: string, id: string): Promise<SignRequestStatusRow | undefined> {
    const [row] = await this.db.query(
      `SELECT "status", "expires_at" <= now() AS "expired" FROM "spark_sign_request"
       WHERE "id" = $1 AND "wallet_account_id" = $2`,
      [id, accountId],
    );
    return row ? { status: row.status, expired: row.expired === true } : undefined;
  }

  /**
   * The Lightning and Spark payments of the account, newest first; `offset` and `limit` count these payments only.
   * A payment of another method of the SDK (a token, an on-chain deposit or withdrawal) is not listed: its amount is
   * no amount in sats of this wallet's balance history, and this service starts none. With each payment the
   * destination of the account's send that made it, the newest when several name it.
   */
  async payments(accountId: string, offset: number, limit: number): Promise<PaymentRow[]> {
    const rows = await this.db.query(
      `SELECT p."id", p."direction", p."method", p."status", p."amount_sats", p."fee_sats", p."paid_at",
              p."details" ->> 'invoice' AS "invoice", p."details" ->> 'description' AS "description",
              (SELECT s."destination" FROM "spark_send_request" AS s
               WHERE s."wallet_account_id" = p."wallet_account_id" AND s."payment_id" = p."id"
               ORDER BY s."created_at" DESC, s."id" LIMIT 1) AS "send_destination"
       FROM "spark_payment" AS p
       WHERE p."wallet_account_id" = $1 AND p."method" = ANY($4::text[])
       ORDER BY p."paid_at" DESC, p."id" OFFSET $2 LIMIT $3`,
      [accountId, offset, limit, [...LISTED_PAYMENT_METHODS]],
    );
    return rows.map((row) => ({
      id: row.id,
      direction: row.direction,
      method: row.method,
      status: row.status,
      amountSats: sats(row.amount_sats) as number,
      feeSats: sats(row.fee_sats) as number,
      paidAt: row.paid_at,
      invoice: row.invoice ?? null,
      description: row.description ?? null,
      sendDestination: row.send_destination ?? null,
    }));
  }

  /**
   * Runs `insert` in one transaction under the account's request lock. The insert counts the open requests itself; the
   * lock makes that count see every request committed before, so requests that arrive at the same time cannot pass the
   * cap together (a single statement counts from its own snapshot, taken before it waits).
   */
  private underRequestLock<T>(accountId: string, insert: (tx: Pick<SparkDb, 'query'>) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))', [
        SPARK_REQUEST_ADVISORY_LOCK,
        accountId,
      ]);
      return insert(tx);
    });
  }

  /** Inserts a receive request unless the account already has `maxOpen` open ones; undefined when refused. */
  async createReceive(
    accountId: string,
    request: { method: string; amountSats: number | null; description: string | null; fiat: SendFiat | null },
    maxOpen: number,
  ): Promise<ReceiveRow | undefined> {
    const { fiat } = request;
    const [row] = await this.underRequestLock(accountId, (tx) =>
      tx.query(
        `WITH created AS (
           INSERT INTO "spark_receive_request" ("wallet_account_id", "method", "amount_sats", "description",
             "fiat_amount", "fiat_currency", "fiat_price", "fiat_price_time")
           SELECT $1::uuid, $2::text, $3::bigint, $4::text, $7::numeric, $8::text, $9::double precision,
             $10::timestamptz
           WHERE (SELECT count(*) FROM "spark_receive_request"
                  WHERE "wallet_account_id" = $1 AND "status" = 'requested') < $5
           RETURNING ${RECEIVE_COLUMNS}
         )
         SELECT created.*, pg_notify($6, created."id"::text) IS NULL AS "notified" FROM created`,
        [
          accountId,
          request.method,
          request.amountSats,
          request.description,
          maxOpen,
          SPARK_CHANNELS.receive,
          fiat?.amount ?? null,
          fiat?.currency ?? null,
          fiat?.price ?? null,
          fiat?.priceTime ?? null,
        ],
      ),
    );
    return row ? toReceive(row) : undefined;
  }

  /**
   * A receive request of the account, with the payment of its invoice when the sync service has stored one: the
   * earliest completed incoming payment of the account whose invoice (`details.invoice`, which the sync service keeps
   * of every Lightning payment) is the request's. Only a `bolt11` request is matched: a Spark address is not paid once.
   */
  async receive(accountId: string, id: string): Promise<ReceiveRow | undefined> {
    const [row] = await this.db.query(
      `SELECT request.*, payment."id" AS "paid_payment_id", payment."paid_at" AS "paid_at"
       FROM (SELECT ${RECEIVE_COLUMNS}, "wallet_account_id" FROM "spark_receive_request"
             WHERE "id" = $1 AND "wallet_account_id" = $2) AS request
       LEFT JOIN LATERAL (
         SELECT "id", "paid_at" FROM "spark_payment"
         WHERE "wallet_account_id" = request."wallet_account_id" AND "direction" = 'receive'
           AND "status" = 'completed' AND request."method" = 'bolt11'
           AND lower("details" ->> 'invoice') = lower(request."payment_request")
         ORDER BY "paid_at", "id" LIMIT 1
       ) AS payment ON true`,
      [id, accountId],
    );
    return row ? toReceive(row) : undefined;
  }

  /**
   * Inserts a send request and answers it with `created` true. A request id the account used before answers the send
   * of that id instead, with `created` false: the lock of the account makes the second of two requests with one id see
   * the first. Undefined when refused: the account already has `maxOpen` open sends or, for an invoice, a send to the
   * same invoice that is open or whose outcome is not known yet (the unique index of the migration decides that). Throws
   * 409 `OpenCryptoPayUnresolved` for an OpenCryptoPay offer the account pays with Bitcoin or another send already.
   */
  async createSend(
    accountId: string,
    request: NewSend,
    maxOpen: number,
  ): Promise<{ row: SendRow; created: boolean } | undefined> {
    return this.underRequestLock(accountId, async (tx) => {
      if (request.clientRequestId !== null) {
        const [existing] = await tx.query(
          `SELECT ${SEND_COLUMNS} FROM "spark_send_request" WHERE "wallet_account_id" = $1 AND "client_request_id" = $2`,
          [accountId, request.clientRequestId],
        );
        if (existing) {
          return { row: toSend(existing), created: false };
        }
      }
      await this.assertNotPaidByBitcoin(tx, accountId, request.lnurl?.offer);
      const [row] = await tx.query(
        `WITH created AS (
           INSERT INTO "spark_send_request" ("wallet_account_id", "destination", "amount_sats", "client_request_id",
             "fiat_amount", "fiat_currency", "fiat_price", "fiat_price_time", "lnurl_lookup_id", "lnurl_offer",
             "swap", "open_crypto_pay_id")
           SELECT $1::uuid, $2::text, $3::bigint, $6::uuid, $7::numeric, $8::text, $9::double precision, $10::timestamptz,
             $11::uuid, $12::jsonb, $13::jsonb, $14::uuid
           WHERE (SELECT count(*) FROM "spark_send_request"
                  WHERE "wallet_account_id" = $1 AND "status" IN ${OPEN_SEND_STATUSES}) < $4
           ON CONFLICT ("wallet_account_id", "destination") WHERE ${SPARK_OPEN_INVOICE_PREDICATE} DO NOTHING
           RETURNING ${SEND_COLUMNS}
         )
         SELECT created.*, pg_notify($5, created."id"::text) IS NULL AS "notified" FROM created`,
        [
          accountId,
          request.destination,
          request.amountSats,
          maxOpen,
          SPARK_CHANNELS.send,
          request.clientRequestId,
          request.fiat?.amount ?? null,
          request.fiat?.currency ?? null,
          request.fiat?.price ?? null,
          request.fiat?.priceTime ?? null,
          request.lnurl?.lookupId ?? null,
          request.lnurl ? JSON.stringify(request.lnurl.offer) : null,
          request.dfxSwap ? JSON.stringify(request.dfxSwap) : null,
          request.lnurl?.openCryptoPayId ?? null,
        ],
      );
      if (!row) {
        return undefined;
      }
      // After the insert, so a second send to the same invoice keeps its own answer; the throw takes the insert back.
      await this.assertNotPaidByAnotherSend(tx, accountId, request.lnurl?.offer, row.id);
      return { row: toSend(row), created: true };
    });
  }

  /** The LNURL lookup of the account (table `lnurl_lookup`), or undefined for an unknown id or another account's. */
  async lnurlLookup(accountId: string, id: string): Promise<LnurlLookupRow | undefined> {
    const [row] = await this.db.query(
      `SELECT "id", "kind", "target", "address", "amount_sats", "seen_amount_sats", "status", "error_code", "offer",
         "requested_at", "resolved_at", "open_crypto_pay_id"
       FROM "lnurl_lookup" WHERE "id" = $1 AND "wallet_account_id" = $2`,
      [id, accountId],
    );
    return row ? toLookup(row) : undefined;
  }

  /** The send of the account with the device's request id, or undefined. */
  async sendByClientRequest(accountId: string, clientRequestId: string): Promise<SendRow | undefined> {
    const [row] = await this.db.query(
      `SELECT ${SEND_COLUMNS} FROM "spark_send_request" WHERE "wallet_account_id" = $1 AND "client_request_id" = $2`,
      [accountId, clientRequestId],
    );
    return row ? toSend(row) : undefined;
  }

  /**
   * The id of the account's send to the invoice `destination` that is open or whose outcome is not known yet, or
   * undefined when it has none.
   */
  async unsettledSendTo(accountId: string, destination: string): Promise<string | undefined> {
    const [row] = await this.db.query(
      `SELECT "id" FROM "spark_send_request"
       WHERE "wallet_account_id" = $1 AND "destination" = $2 AND ${SPARK_OPEN_INVOICE_PREDICATE} LIMIT 1`,
      [accountId, destination],
    );
    return row?.id;
  }

  /** The current price of one bitcoin in `currency` as the sync service keeps it, or undefined when it has none. */
  async quote(currency: string): Promise<SendQuoteRow | undefined> {
    const [row] = await this.db.query(
      `SELECT "price", "source_time", "synced_at", "simulated" FROM "price_quote"
       WHERE "asset" = $1 AND "currency" = $2`,
      [PRICE_ASSET, currency],
    );
    return row
      ? {
          price: Number(row.price),
          sourceTime: new Date(row.source_time),
          syncedAt: new Date(row.synced_at),
          simulated: row.simulated,
        }
      : undefined;
  }

  /**
   * Sends a send back to be prepared again (`requested`) and notifies the sync service: one that is `prepared`
   * (whether its package has expired or not), or one the sync service set `expired`, in both cases only when the
   * device never signed it. The trigger of migration 1799380000000-SparkSendRenew clears the old package and restarts
   * the request timeout. An `expired` send is open again afterwards, so it is renewed only while the account has fewer
   * than `maxOpen` open sends and, for an invoice, no other send that is open or not settled; the lock of the account
   * makes both counts see every send committed before. Returns false when nothing was renewed.
   */
  async renewSend(accountId: string, id: string, maxOpen: number): Promise<boolean> {
    const rows = await this.underRequestLock(accountId, (tx) =>
      tx.query(
        `WITH renewed AS (
           UPDATE "spark_send_request" AS renewing SET "status" = 'requested', "updated_at" = now()
           WHERE renewing."id" = $1 AND renewing."wallet_account_id" = $2
             AND renewing."signed_at" IS NULL AND renewing."signature" IS NULL
             AND (renewing."status" = 'prepared' OR (renewing."status" = 'expired'
               AND (SELECT count(*) FROM "spark_send_request"
                    WHERE "wallet_account_id" = $2 AND "status" IN ${OPEN_SEND_STATUSES}) < $3
               AND NOT EXISTS (SELECT 1 FROM "spark_send_request"
                               WHERE "wallet_account_id" = $2 AND "id" <> $1
                                 AND "destination" = renewing."destination" AND ${SPARK_OPEN_INVOICE_PREDICATE})))
           RETURNING renewing."id"
         )
         SELECT pg_notify($4, "id"::text) FROM renewed`,
        [id, accountId, maxOpen, SPARK_CHANNELS.send],
      ),
    );
    return rows.length > 0;
  }

  /**
   * The sends of the account a device has to know about, newest first: those that are not final (`requested`,
   * `prepared`, `signed`, `publishing`, `unknown`), at most `limits.unfinished` of them, and, unless `unfinishedOnly`,
   * those that became final within the last `limits.finalSeconds`, at most `limits.final` of them (the ones that ended
   * last). A final send no longer changes, so `updated_at` is when it became final.
   */
  async listSends(
    accountId: string,
    unfinishedOnly: boolean,
    limits: { unfinished: number; final: number; finalSeconds: number },
  ): Promise<SendRow[]> {
    const rows = await this.db.query(
      `SELECT ${SEND_COLUMNS} FROM (
         (SELECT * FROM "spark_send_request"
          WHERE "wallet_account_id" = $1 AND "status" IN ${UNFINISHED_SEND_STATUSES}
          ORDER BY "created_at" DESC, "id" LIMIT $2)
         UNION ALL
         (SELECT * FROM "spark_send_request"
          WHERE "wallet_account_id" = $1 AND "status" NOT IN ${UNFINISHED_SEND_STATUSES}
            AND NOT $5::boolean AND "updated_at" > now() - make_interval(secs => $4)
          ORDER BY "updated_at" DESC, "id" LIMIT $3)
       ) AS listed
       ORDER BY "created_at" DESC, "id"`,
      [accountId, limits.unfinished, limits.final, limits.finalSeconds, unfinishedOnly],
    );
    return rows.map(toSend);
  }

  async send(accountId: string, id: string): Promise<SendRow | undefined> {
    const [row] = await this.db.query(
      `SELECT ${SEND_COLUMNS} FROM "spark_send_request" WHERE "id" = $1 AND "wallet_account_id" = $2`,
      [id, accountId],
    );
    return row ? toSend(row) : undefined;
  }

  /**
   * The status of the account's send and the version of its row, or undefined for an unknown id or another account's.
   * The version is `updated_at` in whole microseconds as text, so two writes within one millisecond still differ; every
   * write of a send sets `updated_at` anew. The read of a waiting `GET send/:id` (`SparkService.awaitSend`): one row by
   * its primary key, two small values, never the package.
   */
  async sendVersion(accountId: string, id: string): Promise<{ status: string; version: string } | undefined> {
    const [row] = await this.db.query(
      `SELECT "status", (extract(epoch FROM "updated_at") * 1000000)::bigint::text AS "version"
       FROM "spark_send_request" WHERE "id" = $1 AND "wallet_account_id" = $2`,
      [id, accountId],
    );
    return row ? { status: row.status, version: row.version } : undefined;
  }

  /**
   * {@link sendVersion} of many sends in one statement, by send id; a send that is unknown or not of the account named
   * with it is missing. The read of the comparison of all waiting `GET send/:id` of the process after a connect of their
   * listener (`SparkSendWatch.resync`): one primary-key lookup per send, two small values each, never the package.
   */
  async sendVersions(
    sends: readonly { accountId: string; id: string }[],
  ): Promise<Map<string, { status: string; version: string }>> {
    const rows: { id: string; status: string; version: string }[] = await this.db.query(
      `SELECT "r"."id", "r"."status", (extract(epoch FROM "r"."updated_at") * 1000000)::bigint::text AS "version"
       FROM unnest($1::uuid[], $2::uuid[]) AS "w"("id", "wallet_account_id")
       JOIN "spark_send_request" AS "r" ON "r"."id" = "w"."id" AND "r"."wallet_account_id" = "w"."wallet_account_id"`,
      [sends.map((send) => send.id), sends.map((send) => send.accountId)],
    );
    return new Map(rows.map((row) => [row.id, { status: row.status, version: row.version }]));
  }

  /**
   * Stores the device's signature of a prepared, unexpired package and notifies the sync service. Returns false when
   * the send is not prepared (or has expired), or is prepared without a package (it waits for its leaf swap).
   *
   * The signature of an OpenCryptoPay payment (`offer`) is stored under the lock its Bitcoin payment takes as well, and
   * only while neither a Bitcoin payment nor another Spark send of it stands (409 `OpenCryptoPayUnresolved`): from the
   * signature on the send pays, and another lookup of the same payment may hold another invoice.
   */
  async signSend(
    accountId: string,
    id: string,
    signature: unknown,
    confirmed = false,
    offer?: ScanToPayOffer,
  ): Promise<boolean> {
    if (!offer || !lookupPaymentKey(offer)) {
      return this.storeSignature(this.db, accountId, id, signature, confirmed);
    }
    return this.db.transaction(async (tx) => {
      await this.assertNotPaidByBitcoin(tx, accountId, offer);
      await this.assertNotPaidByAnotherSend(tx, accountId, offer, id);
      return this.storeSignature(tx, accountId, id, signature, confirmed);
    });
  }

  private async assertNotPaidByBitcoin(
    tx: Pick<SparkDb, 'query'>,
    accountId: string,
    offer: ScanToPayOffer | undefined,
  ): Promise<void> {
    const key = offer ? lookupPaymentKey(offer) : null;
    if (!key) {
      return;
    }
    await lockOpenCryptoPay(tx, accountId);
    if (await handoverPays(tx, accountId, key)) {
      throw walletError(409, 'OpenCryptoPayUnresolved');
    }
  }

  /**
   * Refuses the send `id` while another send of the same payment stands. Only after {@link assertNotPaidByBitcoin}, which
   * takes the lock.
   */
  private async assertNotPaidByAnotherSend(
    tx: Pick<SparkDb, 'query'>,
    accountId: string,
    offer: ScanToPayOffer | undefined,
    id: string,
  ): Promise<void> {
    const key = offer ? lookupPaymentKey(offer) : null;
    if (key && (await sparkSendPays(tx, accountId, key, id))) {
      throw walletError(409, 'OpenCryptoPayUnresolved');
    }
  }

  private async storeSignature(
    db: Pick<SparkDb, 'query'>,
    accountId: string,
    id: string,
    signature: unknown,
    confirmed: boolean,
  ): Promise<boolean> {
    // With `confirmed` (feature `transactionPasskeyConfirmation` on): only a package whose amount and fee are exactly
    // those of the send's passkey confirmation, checked in this statement, so a package prepared anew in between is not
    // signed under an older confirmation.
    const rows = await db.query(
      `WITH signed AS (
         UPDATE "spark_send_request" SET
           "status" = 'signed', "signature" = $3::jsonb, "signed_at" = now(), "updated_at" = now()
         WHERE "id" = $1 AND "wallet_account_id" = $2 AND "status" = 'prepared' AND "package" IS NOT NULL
           AND ("expires_at" IS NULL OR "expires_at" > now())
           AND (NOT $5::boolean OR ("passkey_confirmed_at" IS NOT NULL
             AND "confirmed_amount_sat" = "amount_sat" AND "confirmed_fee_sat" = "fee_sat"))
         RETURNING "id"
       )
       SELECT pg_notify($4, "id"::text) FROM signed`,
      [id, accountId, JSON.stringify(signature), SPARK_CHANNELS.send, confirmed],
    );
    return rows.length > 0;
  }

  /**
   * Stores that the user confirmed a prepared send that waits for a leaf swap (no package yet, `swap_sats` set), and
   * notifies the sync service, which then carries out that one swap. Once per prepared send: returns false when the
   * send is confirmed already, is not prepared, has a package, or has expired.
   */
  async confirmSend(accountId: string, id: string): Promise<boolean> {
    const rows = await this.db.query(
      `WITH confirmed AS (
         UPDATE "spark_send_request" SET "confirmed_at" = now(), "updated_at" = now()
         WHERE "id" = $1 AND "wallet_account_id" = $2 AND "status" = 'prepared' AND "package" IS NULL
           AND "swap_sats" IS NOT NULL AND "confirmed_at" IS NULL AND "expires_at" > now()
         RETURNING "id"
       )
       SELECT pg_notify($3, "id"::text) FROM confirmed`,
      [id, accountId, SPARK_CHANNELS.send],
    );
    return rows.length > 0;
  }

  /**
   * Stores the passkey confirmation of a prepared send (feature `transactionPasskeyConfirmation`) in one transaction:
   * `use` uses the checked confirmation up (`useTransactionConfirmation`), then the send is marked confirmed with the
   * amount and fee of `target`, only while it is still prepared, unexpired, unconfirmed and has exactly the amount,
   * fee and swap the confirmation was bound to. A send that waits for its leaf swap is confirmed for the swap in the
   * same statement (`confirmed_at`), and the sync service is notified. Throws 400 `TransactionConfirmationInvalid`
   * when the send changed meanwhile, which rolls the use of the confirmation back.
   */
  async confirmSendWith(
    accountId: string,
    id: string,
    target: { amountSat: number; feeSat: number; swapSats: number | null },
    use: (tx: Pick<SparkDb, 'query'>) => Promise<void>,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await use(tx);
      const rows = await tx.query(
        `WITH confirmed AS (
           UPDATE "spark_send_request" SET
             "passkey_confirmed_at" = now(), "confirmed_amount_sat" = "amount_sat", "confirmed_fee_sat" = "fee_sat",
             "confirmed_at" = CASE WHEN "package" IS NULL AND "swap_sats" IS NOT NULL
               THEN coalesce("confirmed_at", now()) ELSE "confirmed_at" END,
             "updated_at" = now()
           WHERE "id" = $1 AND "wallet_account_id" = $2 AND "status" = 'prepared' AND "passkey_confirmed_at" IS NULL
             AND "amount_sat" = $3 AND "fee_sat" = $4 AND "swap_sats" IS NOT DISTINCT FROM $5::bigint
             AND ("expires_at" IS NULL OR "expires_at" > now())
           RETURNING "id"
         )
         SELECT pg_notify($6, "id"::text) FROM confirmed`,
        [id, accountId, target.amountSat, target.feeSat, target.swapSats, SPARK_CHANNELS.send],
      );
      if (rows.length === 0) {
        throw walletError(400, 'TransactionConfirmationInvalid');
      }
    });
  }

  /**
   * Closes a prepared send the device will not sign (the user declined, or the package did not match what the user
   * confirmed) with the device's code, and notifies the sync service. Returns false when the send is not prepared.
   * The send ends `refused`, with one exception: the code `answer-too-large` (`SPARK_ANSWER_TOO_LARGE_CODE`) ends it
   * `failed`. With it the device closes a send whose signature this service did not store because it was too large
   * (413 `SparkAnswerTooLarge`): nobody declined that payment, it could not be made, and a sign request the device
   * refuses with the same code ends its send the same way (the sync service, `failed` with `answer-too-large`).
   */
  async refuseSend(accountId: string, id: string, code: string): Promise<boolean> {
    const rows = await this.db.query(
      `WITH refused AS (
         UPDATE "spark_send_request"
         SET "status" = CASE WHEN $3 = $5 THEN 'failed' ELSE 'refused' END, "error_code" = $3, "updated_at" = now()
         WHERE "id" = $1 AND "wallet_account_id" = $2 AND "status" = 'prepared'
         RETURNING "id"
       )
       SELECT pg_notify($4, "id"::text) FROM refused`,
      [id, accountId, code, SPARK_CHANNELS.send, SPARK_ANSWER_TOO_LARGE_CODE],
    );
    return rows.length > 0;
  }
}
