/**
 * The SQL of the Spark endpoints (docs/spark-spike.md, step S1). Every statement reads or writes only the Spark tables
 * of migrations 1798200000000-SparkWallet and 1798360000000-SparkIdentityProof and the account's stored Spark address;
 * nothing here reaches Spark, Breez or the SSP. Writes name only the columns the `wallet_api` role may write.
 */
import { SPARK_OPEN_INVOICE_PREDICATE } from '../migrations/1798200000000-SparkWallet';
import { SPARK_OPEN_IDENTITY_INDEX } from '../migrations/1798360000000-SparkIdentityProof';
import type { SparkIdentityPurpose } from './spark-identity-proof';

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

export type PaymentRow = {
  id: string;
  direction: string;
  method: string;
  status: string;
  amountSats: number;
  feeSats: number;
  paidAt: Date;
  details: unknown;
};

export type ReceiveRow = {
  id: string;
  method: string;
  amountSats: number | null;
  description: string | null;
  status: string;
  paymentRequest: string | null;
  errorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SendRow = {
  id: string;
  destination: string;
  amountSats: number | null;
  status: string;
  package: unknown;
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
const RECEIVE_COLUMNS = `"id", "method", "amount_sats", "description", "status", "payment_request", "error_code",
  "created_at", "updated_at"`;
const SEND_COLUMNS = `"id", "destination", "amount_sats", "status", "package", "amount_sat", "fee_sat", "target",
  "payment_id", "error_code", "created_at", "prepared_at", "signed_at", "published_at", "expires_at", "updated_at"`;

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

function toReceive(row: any): ReceiveRow {
  return {
    id: row.id,
    method: row.method,
    amountSats: sats(row.amount_sats),
    description: row.description,
    status: row.status,
    paymentRequest: row.payment_request,
    errorCode: row.error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toSend(row: any): SendRow {
  return {
    id: row.id,
    destination: row.destination,
    amountSats: sats(row.amount_sats),
    status: row.status,
    package: row.package,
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
      `SELECT "status", "error_code", "balance_sats", "synced_at", "updated_at"
       FROM "spark_wallet_state" WHERE "wallet_account_id" = $1`,
      [accountId],
    );
    return row
      ? {
          status: row.status,
          errorCode: row.error_code,
          balanceSats: sats(row.balance_sats),
          syncedAt: row.synced_at,
          updatedAt: row.updated_at,
        }
      : undefined;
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

  async payments(accountId: string, offset: number, limit: number): Promise<PaymentRow[]> {
    const rows = await this.db.query(
      `SELECT "id", "direction", "method", "status", "amount_sats", "fee_sats", "paid_at", "details"
       FROM "spark_payment" WHERE "wallet_account_id" = $1
       ORDER BY "paid_at" DESC, "id" OFFSET $2 LIMIT $3`,
      [accountId, offset, limit],
    );
    return rows.map((row) => ({
      id: row.id,
      direction: row.direction,
      method: row.method,
      status: row.status,
      amountSats: sats(row.amount_sats) as number,
      feeSats: sats(row.fee_sats) as number,
      paidAt: row.paid_at,
      details: row.details,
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
    request: { method: string; amountSats: number | null; description: string | null },
    maxOpen: number,
  ): Promise<ReceiveRow | undefined> {
    const [row] = await this.underRequestLock(accountId, (tx) =>
      tx.query(
        `WITH created AS (
           INSERT INTO "spark_receive_request" ("wallet_account_id", "method", "amount_sats", "description")
           SELECT $1::uuid, $2::text, $3::bigint, $4::text
           WHERE (SELECT count(*) FROM "spark_receive_request"
                  WHERE "wallet_account_id" = $1 AND "status" = 'requested') < $5
           RETURNING ${RECEIVE_COLUMNS}
         )
         SELECT created.*, pg_notify($6, created."id"::text) IS NULL AS "notified" FROM created`,
        [accountId, request.method, request.amountSats, request.description, maxOpen, SPARK_CHANNELS.receive],
      ),
    );
    return row ? toReceive(row) : undefined;
  }

  async receive(accountId: string, id: string): Promise<ReceiveRow | undefined> {
    const [row] = await this.db.query(
      `SELECT ${RECEIVE_COLUMNS} FROM "spark_receive_request" WHERE "id" = $1 AND "wallet_account_id" = $2`,
      [id, accountId],
    );
    return row ? toReceive(row) : undefined;
  }

  /**
   * Inserts a send request unless the account already has `maxOpen` open ones or, for an invoice, a send to the same
   * invoice that is open or whose outcome is not known yet (the unique index of the migration decides that, also for
   * two requests at the same time); undefined when refused.
   */
  async createSend(
    accountId: string,
    request: { destination: string; amountSats: number | null },
    maxOpen: number,
  ): Promise<SendRow | undefined> {
    const [row] = await this.underRequestLock(accountId, (tx) =>
      tx.query(
        `WITH created AS (
           INSERT INTO "spark_send_request" ("wallet_account_id", "destination", "amount_sats")
           SELECT $1::uuid, $2::text, $3::bigint
           WHERE (SELECT count(*) FROM "spark_send_request"
                  WHERE "wallet_account_id" = $1 AND "status" IN ('requested', 'prepared', 'signed', 'publishing')) < $4
           ON CONFLICT ("wallet_account_id", "destination") WHERE ${SPARK_OPEN_INVOICE_PREDICATE} DO NOTHING
           RETURNING ${SEND_COLUMNS}
         )
         SELECT created.*, pg_notify($5, created."id"::text) IS NULL AS "notified" FROM created`,
        [accountId, request.destination, request.amountSats, maxOpen, SPARK_CHANNELS.send],
      ),
    );
    return row ? toSend(row) : undefined;
  }

  /** True when the account has a send to the invoice `destination` that is open or whose outcome is not known yet. */
  async hasUnsettledSendTo(accountId: string, destination: string): Promise<boolean> {
    const rows = await this.db.query(
      `SELECT 1 FROM "spark_send_request"
       WHERE "wallet_account_id" = $1 AND "destination" = $2 AND ${SPARK_OPEN_INVOICE_PREDICATE} LIMIT 1`,
      [accountId, destination],
    );
    return rows.length > 0;
  }

  async send(accountId: string, id: string): Promise<SendRow | undefined> {
    const [row] = await this.db.query(
      `SELECT ${SEND_COLUMNS} FROM "spark_send_request" WHERE "id" = $1 AND "wallet_account_id" = $2`,
      [id, accountId],
    );
    return row ? toSend(row) : undefined;
  }

  /**
   * Stores the device's signature of a prepared, unexpired package and notifies the sync service. Returns false when
   * the send is not prepared (or has expired).
   */
  async signSend(accountId: string, id: string, signature: unknown): Promise<boolean> {
    const rows = await this.db.query(
      `WITH signed AS (
         UPDATE "spark_send_request" SET
           "status" = 'signed', "signature" = $3::jsonb, "signed_at" = now(), "updated_at" = now()
         WHERE "id" = $1 AND "wallet_account_id" = $2 AND "status" = 'prepared'
           AND ("expires_at" IS NULL OR "expires_at" > now())
         RETURNING "id"
       )
       SELECT pg_notify($4, "id"::text) FROM signed`,
      [id, accountId, JSON.stringify(signature), SPARK_CHANNELS.send],
    );
    return rows.length > 0;
  }

  /**
   * Closes a prepared send the device will not sign (the user declined, or the package did not match what the user
   * confirmed) with the device's code, and notifies the sync service. Returns false when the send is not prepared.
   */
  async refuseSend(accountId: string, id: string, code: string): Promise<boolean> {
    const rows = await this.db.query(
      `WITH refused AS (
         UPDATE "spark_send_request" SET "status" = 'refused', "error_code" = $3, "updated_at" = now()
         WHERE "id" = $1 AND "wallet_account_id" = $2 AND "status" = 'prepared'
         RETURNING "id"
       )
       SELECT pg_notify($4, "id"::text) FROM refused`,
      [id, accountId, code, SPARK_CHANNELS.send],
    );
    return rows.length > 0;
  }
}
