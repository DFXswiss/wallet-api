import type { Queryable } from '../database';

/**
 * The Spark tables as the sync service writes them (migration 1798200000000-SparkWallet): the wallet state and payments
 * from the SDK, and the result columns of receive and send requests. Writes name only the columns `wallet_sync` may
 * write.
 */

export type LiveSession = { accountId: string; identityPublicKey: string };

export type StoredPayment = {
  id: string;
  direction: 'send' | 'receive';
  method: string;
  status: 'pending' | 'completed' | 'failed';
  amountSats: number;
  feeSats: number;
  paidAt: Date;
  details: Record<string, unknown>;
};

export type ReceiveRequest = {
  id: string;
  accountId: string;
  method: 'bolt11' | 'sparkAddress';
  amountSats: number | null;
  description: string | null;
};

export type SendRequest = {
  id: string;
  accountId: string;
  destination: string;
  amountSats: number | null;
  status: 'requested' | 'signed';
  package: unknown;
  signature: unknown;
};

const sats = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/** Open requests read per run of `spark.requests`. */
export const SPARK_REQUEST_WINDOW = 100;
/** Open requests of one account read per run: the open cap of the endpoints (`SPARK_LIMITS.maxOpenRequests`). */
export const SPARK_REQUESTS_PER_ACCOUNT = 10;

/**
 * Reads the open requests of `open` (a SELECT with `created_at`, `id` and `wallet_account_id`) as a fair window: at
 * most SPARK_REQUESTS_PER_ACCOUNT per account, taken in turns (every account's oldest request first, then every
 * account's second, ...), at most SPARK_REQUEST_WINDOW in all. Accounts with many open requests therefore cannot keep
 * the request of another account out of the window until it expires.
 */
function fairWindow(open: string): string {
  return `SELECT * FROM (
      SELECT candidate.*, row_number() OVER (PARTITION BY "wallet_account_id" ORDER BY "created_at", "id") AS "turn"
      FROM (${open}) AS candidate
    ) AS ranked
    WHERE "turn" <= ${SPARK_REQUESTS_PER_ACCOUNT}
    ORDER BY "turn", "created_at", "id" LIMIT ${SPARK_REQUEST_WINDOW}`;
}

export class SparkSyncStore {
  constructor(private readonly db: Queryable) {}

  /** Sessions the device has not ended and has polled within `liveSeconds`. */
  async liveSessions(liveSeconds: number): Promise<LiveSession[]> {
    const rows = await this.db.query<{ wallet_account_id: string; identity_public_key: string }>(
      `SELECT "wallet_account_id", "identity_public_key" FROM "spark_session"
       WHERE "ended_at" IS NULL AND "last_seen_at" > now() - make_interval(secs => $1)
       ORDER BY "wallet_account_id"`,
      [liveSeconds],
    );
    return rows.map((row) => ({ accountId: row.wallet_account_id, identityPublicKey: row.identity_public_key }));
  }

  async setWalletState(
    accountId: string,
    state: { status: 'connecting' | 'ready' | 'failed' | 'closed'; errorCode?: string | null; balanceSats?: number },
  ): Promise<void> {
    const synced = state.balanceSats !== undefined;
    await this.db.query(
      `INSERT INTO "spark_wallet_state" ("wallet_account_id", "status", "error_code", "balance_sats", "synced_at", "updated_at")
       VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN now() END, now())
       ON CONFLICT ("wallet_account_id") DO UPDATE SET
         "status" = EXCLUDED."status",
         "error_code" = EXCLUDED."error_code",
         "balance_sats" = CASE WHEN $5 THEN EXCLUDED."balance_sats" ELSE "spark_wallet_state"."balance_sats" END,
         "synced_at" = CASE WHEN $5 THEN EXCLUDED."synced_at" ELSE "spark_wallet_state"."synced_at" END,
         "updated_at" = now()`,
      [accountId, state.status, state.errorCode ?? null, synced ? state.balanceSats : null, synced],
    );
  }

  async upsertPayments(accountId: string, payments: StoredPayment[]): Promise<void> {
    for (const payment of payments) {
      await this.db.query(
        `INSERT INTO "spark_payment"
           ("wallet_account_id", "id", "direction", "method", "status", "amount_sats", "fee_sats", "paid_at", "details", "updated_at")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
         ON CONFLICT ("wallet_account_id", "id") DO UPDATE SET
           "status" = EXCLUDED."status", "fee_sats" = EXCLUDED."fee_sats", "details" = EXCLUDED."details", "updated_at" = now()`,
        [
          accountId,
          payment.id,
          payment.direction,
          payment.method,
          payment.status,
          payment.amountSats,
          payment.feeSats,
          payment.paidAt,
          JSON.stringify(payment.details),
        ],
      );
    }
  }

  /** The ids among `ids` that are stored with a final status (completed or failed): payments already known. */
  async finalPaymentIds(accountId: string, ids: string[]): Promise<Set<string>> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT "id" FROM "spark_payment"
       WHERE "wallet_account_id" = $1 AND "id" = ANY($2::text[]) AND "status" IN ('completed', 'failed')`,
      [accountId, ids],
    );
    return new Set(rows.map((row) => row.id));
  }

  /** Open receive requests of the given (open) wallets, a fair share per account (`fairWindow`). */
  async openReceives(accountIds: string[]): Promise<ReceiveRequest[]> {
    const rows = await this.db.query<any>(
      fairWindow(
        `SELECT "id", "wallet_account_id", "method", "amount_sats", "description", "created_at"
         FROM "spark_receive_request"
         WHERE "status" = 'requested' AND "wallet_account_id" = ANY($1::uuid[])`,
      ),
      [accountIds],
    );
    return rows.map((row) => ({
      id: row.id,
      accountId: row.wallet_account_id,
      method: row.method,
      amountSats: sats(row.amount_sats),
      description: row.description,
    }));
  }

  /**
   * Of the sends `ids`, those whose package may still be signed or published: prepared or signed and not expired. A
   * package the device refused, or one that failed, expired or was published, is no longer among them.
   */
  async pendingPackages(ids: string[]): Promise<Set<string>> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT "id" FROM "spark_send_request"
       WHERE "id" = ANY($1::uuid[]) AND "status" IN ('prepared', 'signed') AND "expires_at" > now()`,
      [ids],
    );
    return new Set(rows.map((row) => row.id));
  }

  async finishReceive(id: string, result: { paymentRequest: string } | { errorCode: string }): Promise<void> {
    const ready = 'paymentRequest' in result;
    await this.db.query(
      `UPDATE "spark_receive_request" SET "status" = $2, "payment_request" = $3, "error_code" = $4, "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'requested'`,
      [id, ready ? 'ready' : 'failed', ready ? result.paymentRequest : null, ready ? null : result.errorCode],
    );
  }

  /**
   * Sends of the given (open) wallets to prepare (`requested`) and to publish (`signed`, unexpired), a fair share per
   * account (`fairWindow`).
   */
  async openSends(accountIds: string[]): Promise<SendRequest[]> {
    const rows = await this.db.query<any>(
      fairWindow(
        `SELECT "id", "wallet_account_id", "destination", "amount_sats", "status", "package", "signature", "created_at"
         FROM "spark_send_request"
         WHERE "wallet_account_id" = ANY($1::uuid[])
           AND ("status" = 'requested' OR ("status" = 'signed' AND "expires_at" > now()))`,
      ),
      [accountIds],
    );
    return rows.map((row) => ({
      id: row.id,
      accountId: row.wallet_account_id,
      destination: row.destination,
      amountSats: sats(row.amount_sats),
      status: row.status,
      package: row.package,
      signature: row.signature,
    }));
  }

  /**
   * Stores the unsigned package. `paymentId` is the package's transfer id, under which the SDK lists the payment once
   * it is sent; it settles a publish whose outcome is not known (`settleSends`).
   */
  async prepareSend(
    id: string,
    prepared: {
      package: unknown;
      amountSat: number | null;
      feeSat: number | null;
      target: unknown;
      paymentId: string | null;
      expiresAt: Date;
    },
  ): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'prepared', "package" = $2, "amount_sat" = $3, "fee_sat" = $4,
         "target" = $5, "payment_id" = $6, "prepared_at" = now(), "expires_at" = $7, "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'requested'`,
      [
        id,
        JSON.stringify(prepared.package),
        prepared.amountSat,
        prepared.feeSat,
        JSON.stringify(prepared.target ?? null),
        prepared.paymentId,
        prepared.expiresAt,
      ],
    );
  }

  /**
   * Claims a signed, unexpired send for its one publish (`publishing`); false when it is no longer signed or has
   * expired. A claimed send is never published again, whatever happens next.
   */
  async claimPublish(id: string): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'publishing', "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'signed' AND "expires_at" > now() RETURNING "id"`,
      [id],
    );
    return rows.length > 0;
  }

  async publishedSend(id: string, paymentId: string | null): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'published', "payment_id" = coalesce($2, "payment_id"),
         "error_code" = NULL, "published_at" = now(), "updated_at" = now()
       WHERE "id" = $1 AND "status" IN ('publishing', 'unknown')`,
      [id, paymentId],
    );
  }

  /** Fails a send before its publish (never one that was claimed for its publish: that one is settled instead). */
  async failSend(id: string, errorCode: string): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'failed', "error_code" = $2, "updated_at" = now()
       WHERE "id" = $1 AND "status" IN ('requested', 'prepared', 'signed')`,
      [id, errorCode],
    );
  }

  /** A publish that ended without a certain outcome: it may have been sent. `settleSends` looks for it later. */
  async unknownSend(id: string, errorCode: string): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'unknown', "error_code" = $2, "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'publishing'`,
      [id, errorCode],
    );
  }

  /**
   * A publish of the account that was claimed but never ended (the sync service stopped during it): its outcome is
   * not known. Runs when the wallet opens, before any new publish of the account.
   */
  async interruptedPublishes(accountId: string): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'unknown', "error_code" = 'publish-interrupted', "updated_at" = now()
       WHERE "wallet_account_id" = $1 AND "status" = 'publishing'`,
      [accountId],
    );
  }

  /**
   * Settles sends of the account whose outcome is not known from the stored payments, matched by the package's
   * transfer id or, for Lightning, by the same invoice in a payment made after the package was prepared (an older
   * payment of the same invoice belongs to an earlier send): a pending or completed payment means the send went out
   * (`published`); otherwise a failed one means it did not (`failed`, `payment-failed`). Without a matching payment the
   * send stays `unknown`. The SDK's payment times are whole seconds, hence the comparison with the prepared second.
   */
  async settleSends(accountId: string): Promise<void> {
    const matching = `FROM "spark_payment" AS p
       WHERE s."wallet_account_id" = $1 AND s."status" = 'unknown'
         AND p."wallet_account_id" = s."wallet_account_id" AND p."direction" = 'send'
         AND (p."id" = s."payment_id"
           OR (p."details" ->> 'invoice' = s."destination" AND p."paid_at" >= date_trunc('second', s."prepared_at")))`;
    await this.db.query(
      `UPDATE "spark_send_request" AS s SET "status" = 'published', "payment_id" = p."id", "error_code" = NULL,
         "published_at" = now(), "updated_at" = now()
       ${matching} AND p."status" IN ('pending', 'completed')`,
      [accountId],
    );
    await this.db.query(
      `UPDATE "spark_send_request" AS s SET "status" = 'failed', "payment_id" = p."id", "error_code" = 'payment-failed',
         "updated_at" = now()
       ${matching} AND p."status" = 'failed'`,
      [accountId],
    );
  }

  /** The ids of the account's payments stored as pending: a sync reads them again until their status is final. */
  async pendingPaymentIds(accountId: string): Promise<Set<string>> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT "id" FROM "spark_payment" WHERE "wallet_account_id" = $1 AND "status" = 'pending'`,
      [accountId],
    );
    return new Set(rows.map((row) => row.id));
  }

  /**
   * Closes what can no longer go on: prepared or signed packages past their lifetime (`expired`; a signed one was not
   * claimed for its publish in time), and receive and send requests that no open wallet took up within
   * `requestTimeoutMs` (`failed`, `no-session`), also while their session is live and the wallet waits for an instance
   * (`maxOpenWallets`).
   */
  async expireRequests(requestTimeoutMs: number): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'expired', "updated_at" = now()
       WHERE "status" IN ('prepared', 'signed') AND "expires_at" <= now()`,
    );
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'failed', "error_code" = 'no-session', "updated_at" = now()
       WHERE "status" = 'requested' AND "created_at" < now() - make_interval(secs => $1)`,
      [requestTimeoutMs / 1000],
    );
    await this.db.query(
      `UPDATE "spark_receive_request" SET "status" = 'failed', "error_code" = 'no-session', "updated_at" = now()
       WHERE "status" = 'requested' AND "created_at" < now() - make_interval(secs => $1)`,
      [requestTimeoutMs / 1000],
    );
  }
}
