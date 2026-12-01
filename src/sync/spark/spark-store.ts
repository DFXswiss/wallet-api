import type { Queryable } from '../database';

/**
 * The Spark tables as the sync service writes them (migration 1797000200000-SparkWallet): the wallet state and payments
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

  async openReceives(): Promise<ReceiveRequest[]> {
    const rows = await this.db.query<any>(
      `SELECT "id", "wallet_account_id", "method", "amount_sats", "description" FROM "spark_receive_request"
       WHERE "status" = 'requested' ORDER BY "created_at", "id" LIMIT 100`,
    );
    return rows.map((row) => ({
      id: row.id,
      accountId: row.wallet_account_id,
      method: row.method,
      amountSats: sats(row.amount_sats),
      description: row.description,
    }));
  }

  async finishReceive(id: string, result: { paymentRequest: string } | { errorCode: string }): Promise<void> {
    const ready = 'paymentRequest' in result;
    await this.db.query(
      `UPDATE "spark_receive_request" SET "status" = $2, "payment_request" = $3, "error_code" = $4, "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'requested'`,
      [id, ready ? 'ready' : 'failed', ready ? result.paymentRequest : null, ready ? null : result.errorCode],
    );
  }

  /** Sends to prepare (`requested`) and to publish (`signed`). */
  async openSends(): Promise<SendRequest[]> {
    const rows = await this.db.query<any>(
      `SELECT "id", "wallet_account_id", "destination", "amount_sats", "status", "package", "signature"
       FROM "spark_send_request" WHERE "status" IN ('requested', 'signed') ORDER BY "created_at", "id" LIMIT 100`,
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

  async prepareSend(
    id: string,
    prepared: { package: unknown; amountSat: number | null; feeSat: number | null; target: unknown; expiresAt: Date },
  ): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'prepared', "package" = $2, "amount_sat" = $3, "fee_sat" = $4,
         "target" = $5, "prepared_at" = now(), "expires_at" = $6, "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'requested'`,
      [
        id,
        JSON.stringify(prepared.package),
        prepared.amountSat,
        prepared.feeSat,
        JSON.stringify(prepared.target ?? null),
        prepared.expiresAt,
      ],
    );
  }

  async publishedSend(id: string, paymentId: string | null): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'published', "payment_id" = $2, "published_at" = now(), "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'signed'`,
      [id, paymentId],
    );
  }

  async failSend(id: string, errorCode: string): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'failed', "error_code" = $2, "updated_at" = now()
       WHERE "id" = $1 AND "status" IN ('requested', 'prepared', 'signed')`,
      [id, errorCode],
    );
  }

  /**
   * Closes what can no longer go on: prepared packages past their lifetime (`expired`), and receive and send requests
   * that found no live session within `requestTimeoutMs` (`failed`, `no-session`).
   */
  async expireRequests(requestTimeoutMs: number): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'expired', "updated_at" = now()
       WHERE "status" = 'prepared' AND "expires_at" <= now()`,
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
