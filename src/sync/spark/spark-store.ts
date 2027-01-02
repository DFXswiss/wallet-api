import {
  SPARK_REFRESH_MARGIN_SECONDS,
  SPARK_REFRESH_TIMEOUT_CODE,
  SPARK_REFRESH_TIMEOUT_SECONDS,
} from '../../spark/spark-refresh';
import type { Queryable } from '../database';

/**
 * The Spark tables as the sync service writes them (migrations 1798200000000-SparkWallet and
 * 1799573400000-SparkLiveEvents): the wallet state and payments from the SDK and from the operators' events, the result
 * columns of receive and send requests, and the outcome of refreshes. Writes name only the columns `wallet_sync` may
 * write.
 */

export type LiveSession = { accountId: string; identityPublicKey: string };

/** The transfers that wait at the operators for a wallet and are not claimed yet: how many, and their sats together. */
export type Incoming = { count: number; sats: number };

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

/** A payment stored as pending; `announced`: only an event named it, the SDK has not listed it yet (`announcePayment`). */
export type PendingPayment = { paidAt: number; announced: boolean };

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
  /**
   * What the sync service does next: `requested`, prepare; `confirmed`, carry out the leaf swap the user confirmed (a
   * prepared send without a package whose confirmation is not taken yet); `signed`, publish.
   */
  status: 'requested' | 'confirmed' | 'signed';
  package: unknown;
  signature: unknown;
  /**
   * How long ago, by the database's clock at the read, the send became due for what the sync service does next: when
   * it last became `requested` (`requested_at`), when the user confirmed its swap (`confirmed_at`), when the device's
   * signature was stored (`signed_at`). Only for the log of a send step; absent when the read did not name it.
   */
  readyAgoMs?: number;
};

/**
 * What the user confirmed of a send that waits for its leaf swap: the amount and the fee of the prepared send, and
 * the value the swap gives away.
 */
/** What the user confirmed for a swap, and the swap package of the prepare that was shown (null before it was kept). */
export type ConfirmedSwap = { amountSat: number; feeSat: number; swapSats: number; swapPackage: unknown };

const sats = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/**
 * Ends the running refreshes `r` that match `where`, otherwise than by their timeout, while their time lasts
 * (`SPARK_REFRESH_MARGIN_SECONDS`). The row is locked first and the clock is read under that lock, so a statement that
 * waited for the lock does not go by the time it began. Whoever answers a refresh whose time is over takes the same
 * lock (`SparkStore.latestRefresh`): an end in time is visible by then, and none can come after it.
 */
const endRefreshes = (where: string, outcome: string) => `WITH "locked" AS MATERIALIZED (
    SELECT r."id" FROM "spark_refresh" AS r WHERE r."status" = 'running' AND ${where} FOR UPDATE OF r
  ), "timed" AS MATERIALIZED (SELECT "id", clock_timestamp() AS "at" FROM "locked")
  UPDATE "spark_refresh" AS ended SET "finished_at" = "timed"."at", ${outcome}
  FROM "timed" WHERE ended."id" = "timed"."id" AND ended."status" = 'running'
    AND ended."requested_at" > "timed"."at" - interval '${SPARK_REFRESH_TIMEOUT_SECONDS - SPARK_REFRESH_MARGIN_SECONDS} seconds'`;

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

  /**
   * Stores the state of the account's wallet; a state without a balance keeps the stored one. Without `incoming`, no
   * transfer waits when the state names a balance (the two belong together) or a wallet that is not open (nobody follows
   * it), and otherwise the stored ones are kept.
   */
  async setWalletState(
    accountId: string,
    state: {
      status: 'connecting' | 'ready' | 'failed' | 'closed';
      errorCode?: string | null;
      balanceSats?: number;
      incoming?: Incoming | null;
    },
  ): Promise<void> {
    const synced = state.balanceSats !== undefined;
    const { incoming } = state;
    await this.db.query(
      `INSERT INTO "spark_wallet_state" ("wallet_account_id", "status", "error_code", "balance_sats", "synced_at",
         "updated_at", "incoming_count", "incoming_sats")
       VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN now() END, now(), $7, $8)
       ON CONFLICT ("wallet_account_id") DO UPDATE SET
         "status" = EXCLUDED."status",
         "error_code" = EXCLUDED."error_code",
         "balance_sats" = CASE WHEN $5 THEN EXCLUDED."balance_sats" ELSE "spark_wallet_state"."balance_sats" END,
         "synced_at" = CASE WHEN $5 THEN EXCLUDED."synced_at" ELSE "spark_wallet_state"."synced_at" END,
         "updated_at" = now(),
         "incoming_count" = CASE WHEN $6 THEN EXCLUDED."incoming_count" ELSE "spark_wallet_state"."incoming_count" END,
         "incoming_sats" = CASE WHEN $6 THEN EXCLUDED."incoming_sats" ELSE "spark_wallet_state"."incoming_sats" END`,
      [
        accountId,
        state.status,
        state.errorCode ?? null,
        synced ? state.balanceSats : null,
        synced,
        incoming !== undefined || synced || state.status === 'failed' || state.status === 'closed',
        incoming?.count ?? null,
        incoming?.sats ?? null,
      ],
    );
  }

  /** Stores the transfers that wait at the operators for the account's wallet, or null for none. */
  async setIncoming(accountId: string, incoming: Incoming | null): Promise<void> {
    await this.db.query(
      `UPDATE "spark_wallet_state" SET "incoming_count" = $2, "incoming_sats" = $3, "updated_at" = now()
       WHERE "wallet_account_id" = $1
         AND ("incoming_count" IS DISTINCT FROM $2::integer OR "incoming_sats" IS DISTINCT FROM $3::bigint)`,
      [accountId, incoming?.count ?? null, incoming?.sats ?? null],
    );
  }

  /**
   * Stores the balance the operators answered, once the payments that left explain it. It is no sync (`synced_at` stays), and a wallet
   * without a balance waits for its first sync.
   */
  async setBalance(accountId: string, balanceSats: number): Promise<void> {
    await this.db.query(
      `UPDATE "spark_wallet_state" SET "balance_sats" = $2, "updated_at" = now()
       WHERE "wallet_account_id" = $1 AND "status" = 'ready' AND "balance_sats" <> $2::bigint`,
      [accountId, balanceSats],
    );
  }

  /**
   * Stores a balance no event explains, when it is higher than the stored one; answers whether it was. A lower one says
   * as much that leaves are away in a swap as that a payment left, so only a sync stores it.
   */
  async raiseBalance(accountId: string, balanceSats: number): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE "spark_wallet_state" SET "balance_sats" = $2, "updated_at" = now()
       WHERE "wallet_account_id" = $1 AND "status" = 'ready' AND "balance_sats" < $2::bigint RETURNING 1 AS "raised"`,
      [accountId, balanceSats],
    );
    return rows.length > 0;
  }

  /**
   * Like `raiseBalance`, and stores what still waits beside that balance in the same statement: a higher balance may
   * hold a transfer that was shown as waiting. A balance that is not higher changes neither; answers whether it was.
   */
  async raiseClaimed(accountId: string, incoming: Incoming | null, balanceSats: number): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE "spark_wallet_state"
       SET "incoming_count" = $2, "incoming_sats" = $3, "balance_sats" = $4, "updated_at" = now()
       WHERE "wallet_account_id" = $1 AND "status" = 'ready' AND "balance_sats" < $4::bigint RETURNING 1 AS "raised"`,
      [accountId, incoming?.count ?? null, incoming?.sats ?? null, balanceSats],
    );
    return rows.length > 0;
  }

  /** Stores that a waiting transfer was claimed: what still waits and the balance with it, in one statement. */
  async setClaimed(accountId: string, incoming: Incoming | null, balanceSats: number): Promise<void> {
    await this.db.query(
      `UPDATE "spark_wallet_state"
       SET "incoming_count" = $2, "incoming_sats" = $3, "balance_sats" = $4, "updated_at" = now()
       WHERE "wallet_account_id" = $1 AND "status" = 'ready'`,
      [accountId, incoming?.count ?? null, incoming?.sats ?? null, balanceSats],
    );
  }

  /**
   * Stores a payment that leaves the wallet as an event names it, before a sync reads it from the SDK. Amount and fee
   * come from the account's own send of that transfer when there is one; for a payment another wallet with the same seed
   * made, the event says only what leaves in all, so that is the amount until the sync stores the two apart. A payment
   * stored already keeps what it has; only a pending one takes the final status.
   */
  async announcePayment(
    accountId: string,
    payment: Pick<StoredPayment, 'id' | 'method' | 'status' | 'paidAt'> & { totalSats: number },
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO "spark_payment"
         ("wallet_account_id", "id", "direction", "method", "status", "amount_sats", "fee_sats", "paid_at", "details", "updated_at")
       SELECT $1::uuid, $2::text, 'send', $3::text, $4::text, coalesce(own."amount_sat", $5::bigint),
         coalesce(own."fee_sat", 0), $6::timestamptz, jsonb_build_object('type', $3::text, 'announced', true), now()
       FROM (SELECT 1) AS one LEFT JOIN LATERAL (
         SELECT "amount_sat", "fee_sat" FROM "spark_send_request"
         WHERE "wallet_account_id" = $1::uuid AND "payment_id" = $2::text AND "amount_sat" + "fee_sat" = $5::bigint
         LIMIT 1
       ) AS own ON true
       ON CONFLICT ("wallet_account_id", "id") DO UPDATE SET "status" = EXCLUDED."status", "updated_at" = now()
       WHERE "spark_payment"."status" = 'pending' AND EXCLUDED."status" <> 'pending'`,
      [accountId, payment.id, payment.method, payment.status, payment.totalSats, payment.paidAt],
    );
  }

  /**
   * Stores the payments as the SDK lists them, and answers those whose row is new or changed in anything, by id: true
   * when the payment is new or its status changed, false when only its amount, fee, time or details did. A row that says
   * the same already is not written. A final status never goes back to pending: an event may have stored it before the
   * SDK's list says so.
   *
   * The SDK lists a payment under the id of its transfer, which the event names too, so both write one row. Only that id
   * makes two of them one: a payment an event stored stays until the SDK lists the same id, whatever else it lists.
   *
   * All of them in one statement, so a page of payments is one live event.
   */
  async upsertPayments(accountId: string, payments: StoredPayment[]): Promise<Map<string, boolean>> {
    if (payments.length === 0) {
      return new Map();
    }
    const listed = [...new Map(payments.map((payment) => [payment.id, payment])).values()];
    // The subquery of RETURNING reads the row as it was before this statement.
    const rows = await this.db.query<{ id: string; moved: boolean }>(
      `INSERT INTO "spark_payment" AS stored
         ("wallet_account_id", "id", "direction", "method", "status", "amount_sats", "fee_sats", "paid_at", "details", "updated_at")
       SELECT $1::uuid, "id", "direction", "method", "status", "amountSats", "feeSats", "paidAt", "details", now()
       FROM jsonb_to_recordset($2::jsonb) AS listed("id" text, "direction" text, "method" text, "status" text,
         "amountSats" bigint, "feeSats" bigint, "paidAt" timestamptz, "details" jsonb)
       ON CONFLICT ("wallet_account_id", "id") DO UPDATE SET
         "status" = CASE WHEN EXCLUDED."status" = 'pending' THEN stored."status" ELSE EXCLUDED."status" END,
         "amount_sats" = EXCLUDED."amount_sats", "fee_sats" = EXCLUDED."fee_sats", "paid_at" = EXCLUDED."paid_at",
         "details" = EXCLUDED."details", "updated_at" = now()
       WHERE (EXCLUDED."status" <> 'pending' AND EXCLUDED."status" <> stored."status")
         OR (stored."amount_sats", stored."fee_sats", stored."paid_at", stored."details")
           IS DISTINCT FROM (EXCLUDED."amount_sats", EXCLUDED."fee_sats", EXCLUDED."paid_at", EXCLUDED."details")
       RETURNING stored."id", stored."status" IS DISTINCT FROM (
         SELECT before."status" FROM "spark_payment" AS before
         WHERE before."wallet_account_id" = $1::uuid AND before."id" = stored."id"
       ) AS "moved"`,
      [accountId, JSON.stringify(listed)],
    );
    return new Map(rows.map((row) => [row.id, row.moved]));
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

  /** The status of each of the payments `ids` that is stored. */
  async paymentStatuses(accountId: string, ids: string[]): Promise<Map<string, string>> {
    const rows = await this.db.query<{ id: string; status: string }>(
      `SELECT "id", "status" FROM "spark_payment" WHERE "wallet_account_id" = $1 AND "id" = ANY($2::text[])`,
      [accountId, ids],
    );
    return new Map(rows.map((row) => [row.id, row.status]));
  }

  /** The stored balance of the account's wallet and when a sync last stored one; null before the first sync. */
  async lastSync(accountId: string): Promise<{ balanceSats: number; syncedAt: number } | null> {
    const [row] = await this.db.query<{ balance_sats: unknown; synced_ms: unknown }>(
      `SELECT "balance_sats", extract(epoch FROM "synced_at") * 1000 AS "synced_ms" FROM "spark_wallet_state"
       WHERE "wallet_account_id" = $1 AND "balance_sats" IS NOT NULL AND "synced_at" IS NOT NULL`,
      [accountId],
    );
    return row ? { balanceSats: Number(row.balance_sats), syncedAt: Number(row.synced_ms) } : null;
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
   * account (`fairWindow`). A send the device renewed is `requested` again, without a package and without a signature
   * (the database allows a renewal only before a signature, migration 1799380000000-SparkSendRenew): it is prepared
   * anew like a new one, and published only after the device signed the new package. A prepared send that waits for
   * its leaf swap (no package) is among them, as `confirmed`, only once the user confirmed it and while that
   * confirmation is not taken for its swap (`claimSwap`).
   */
  async openSends(accountIds: string[]): Promise<SendRequest[]> {
    const rows = await this.db.query<any>(
      fairWindow(
        `SELECT "id", "wallet_account_id", "destination", "amount_sats", "package", "signature", "created_at",
           CASE WHEN "status" = 'prepared' THEN 'confirmed' ELSE "status" END AS "status",
           round(extract(epoch FROM now() - CASE "status" WHEN 'requested' THEN "requested_at"
             WHEN 'signed' THEN "signed_at" ELSE "confirmed_at" END) * 1000)::bigint AS "ready_ago_ms"
         FROM "spark_send_request"
         WHERE "wallet_account_id" = ANY($1::uuid[])
           AND ("status" = 'requested' OR ("status" = 'signed' AND "expires_at" > now())
             OR ("status" = 'prepared' AND "package" IS NULL AND "confirmed_at" IS NOT NULL
               AND "swap_started_at" IS NULL AND "expires_at" > now()))`,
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
      ...(row.ready_ago_ms === null || row.ready_ago_ms === undefined ? {} : { readyAgoMs: Number(row.ready_ago_ms) }),
    }));
  }

  /**
   * Stores the unsigned package with its sign context. `paymentId` is the package's transfer id, under which the SDK
   * lists the payment once it is sent; it settles a publish whose outcome is not known (`settleSends`).
   */
  async prepareSend(
    id: string,
    prepared: {
      package: unknown;
      signContext: unknown;
      amountSat: number | null;
      feeSat: number | null;
      target: unknown;
      paymentId: string | null;
      expiresAt: Date;
    },
  ): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'prepared', "package" = $2, "amount_sat" = $3, "fee_sat" = $4,
         "target" = $5, "payment_id" = $6, "prepared_at" = now(), "expires_at" = $7, "sign_context" = $8,
         "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'requested'`,
      [
        id,
        JSON.stringify(prepared.package),
        prepared.amountSat,
        prepared.feeSat,
        JSON.stringify(prepared.target ?? null),
        prepared.paymentId,
        prepared.expiresAt,
        JSON.stringify(prepared.signContext),
      ],
    );
  }

  /**
   * Stores a prepared send that has no package yet, because the wallet's leaves have to be swapped with the service
   * provider first: the amount and the fee the user confirms, and the value the swap gives away (`swapSats`). Nothing
   * is swapped before the device stored the user's confirmation (`claimSwap`).
   */
  async prepareSwap(
    id: string,
    prepared: { amountSat: number; feeSat: number; swapSats: number; swapPackage: unknown; expiresAt: Date },
  ): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'prepared', "amount_sat" = $2, "fee_sat" = $3, "swap_sats" = $4,
         "swap_package" = $6, "prepared_at" = now(), "expires_at" = $5, "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'requested'`,
      [
        id,
        prepared.amountSat,
        prepared.feeSat,
        prepared.swapSats,
        prepared.expiresAt,
        JSON.stringify(prepared.swapPackage),
      ],
    );
  }

  /**
   * Takes the user's confirmation of a prepared send for its one leaf swap, and answers what was confirmed with the
   * swap package of its prepare (`swapPackage`, null for a send prepared before migration `1799430000000-SparkSwapPackage`); undefined
   * when there is none to take (not confirmed, taken before, expired, or the send has its package). A confirmation
   * that was taken is never taken again, whatever happens next: one confirmation, one swap.
   */
  async claimSwap(id: string): Promise<ConfirmedSwap | undefined> {
    const [row] = await this.db.query<{
      amount_sat: unknown;
      fee_sat: unknown;
      swap_sats: unknown;
      swap_package: unknown;
    }>(
      `UPDATE "spark_send_request" SET "swap_started_at" = now(), "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'prepared' AND "package" IS NULL AND "confirmed_at" IS NOT NULL
         AND "swap_started_at" IS NULL AND "expires_at" > now()
       RETURNING "amount_sat", "fee_sat", "swap_sats", "swap_package"`,
      [id],
    );
    return row
      ? {
          amountSat: Number(row.amount_sat),
          feeSat: Number(row.fee_sat),
          swapSats: Number(row.swap_sats),
          swapPackage: row.swap_package ?? null,
        }
      : undefined;
  }

  /**
   * Offers the swap of a confirmed send anew, when the swap the user confirmed can no longer be carried out as it was
   * shown (its leaves are gone or worth something else, or amount or fee changed): the send is renewed (`requested`
   * again; the trigger of migration `1799430000000-SparkSwapPackage` clears package, swap, swap package and confirmation), so it is
   * prepared again and the device asks the user to confirm what is prepared then. Only a send whose confirmation was
   * taken for its swap and that has no package (nothing was signed for it) is renewed; false otherwise.
   */
  async reofferSwap(id: string): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'requested', "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'prepared' AND "package" IS NULL AND "swap_started_at" IS NOT NULL
       RETURNING "id"`,
      [id],
    );
    return rows.length > 0;
  }

  /**
   * Stores the package of a send whose leaf swap was carried out, with its sign context: the one the device signs. It
   * gets a lifetime of its own (`expiresAt`). Nothing is stored for a send that is no longer prepared (it expired or
   * was refused during the swap).
   */
  async storeSwappedPackage(
    id: string,
    prepared: { package: unknown; signContext: unknown; target: unknown; paymentId: string | null; expiresAt: Date },
  ): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "package" = $2, "sign_context" = $3, "target" = $4, "payment_id" = $5,
         "prepared_at" = now(), "expires_at" = $6, "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'prepared' AND "package" IS NULL AND "swap_started_at" IS NOT NULL`,
      [
        id,
        JSON.stringify(prepared.package),
        JSON.stringify(prepared.signContext),
        JSON.stringify(prepared.target ?? null),
        prepared.paymentId,
        prepared.expiresAt,
      ],
    );
  }

  /**
   * A leaf swap of the account that was taken but never ended with a package (the sync service stopped during it):
   * the send fails (`swap-interrupted`), it is not swapped a second time. Whatever the swap moved is the wallet's:
   * leaves that went to the service provider come back as a transfer the next sync claims. Runs when the wallet
   * opens, before any work of the account.
   */
  async interruptedSwaps(accountId: string): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'failed', "error_code" = 'swap-interrupted', "updated_at" = now()
       WHERE "wallet_account_id" = $1 AND "status" = 'prepared' AND "package" IS NULL
         AND "swap_started_at" IS NOT NULL`,
      [accountId],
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

  /** The account's payments stored as pending, the oldest first: a sync reads them again until their status is final. */
  async pendingPayments(accountId: string): Promise<Map<string, PendingPayment>> {
    const rows = await this.db.query<{ id: string; paid_at: Date; announced: boolean }>(
      `SELECT "id", "paid_at", "details" -> 'announced' IS NOT NULL AS "announced" FROM "spark_payment"
       WHERE "wallet_account_id" = $1 AND "status" = 'pending' ORDER BY "paid_at"`,
      [accountId],
    );
    return new Map(rows.map((row) => [row.id, { paidAt: row.paid_at.getTime(), announced: row.announced }]));
  }

  /** Ends a payment stored as pending, and says whether it still was: an event may have ended it before. */
  async endPayment(accountId: string, id: string, status: 'completed' | 'failed'): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE "spark_payment" SET "status" = $3, "updated_at" = now()
       WHERE "wallet_account_id" = $1 AND "id" = $2 AND "status" = 'pending' RETURNING "id"`,
      [accountId, id, status],
    );
    return rows.length > 0;
  }

  /**
   * Whether something of the account is open that only a sync finishes: a payment stored as pending, or a send whose
   * publish has no certain outcome (`settleSends`).
   */
  async unsettled(accountId: string): Promise<boolean> {
    const rows = await this.db.query(
      `SELECT 1 AS "open" WHERE EXISTS (
         SELECT 1 FROM "spark_payment" WHERE "wallet_account_id" = $1 AND "status" = 'pending')
       OR EXISTS (
         SELECT 1 FROM "spark_send_request" WHERE "wallet_account_id" = $1 AND "status" IN ('publishing', 'unknown'))`,
      [accountId],
    );
    return rows.length > 0;
  }

  /**
   * Ends the refreshes that can no longer succeed: those past their time (`timeout`), and those of an account whose
   * device session ended or was not seen within `liveSeconds` (`no-session`). A timed-out one gets the end of its time as
   * `finished_at`, as the state answers it already (`refreshView`). Answers in how many milliseconds the time of the next
   * running one is over, or null when none runs.
   */
  async expireRefreshes(liveSeconds: number): Promise<number | null> {
    await this.db.query(
      `UPDATE "spark_refresh" SET "status" = 'failed', "error_code" = $2,
         "finished_at" = "requested_at" + make_interval(secs => $1)
       WHERE "status" = 'running' AND "requested_at" + make_interval(secs => $1) <= clock_timestamp()`,
      [SPARK_REFRESH_TIMEOUT_SECONDS, SPARK_REFRESH_TIMEOUT_CODE],
    );
    await this.db.query(
      endRefreshes(
        `NOT EXISTS (
           SELECT 1 FROM "spark_session" AS s
           WHERE s."wallet_account_id" = r."wallet_account_id" AND s."ended_at" IS NULL
             AND s."last_seen_at" > now() - make_interval(secs => $1)
         )`,
        `"status" = 'failed', "error_code" = 'no-session'`,
      ),
      [liveSeconds],
    );
    const [next] = await this.db.query<{ in_ms: unknown }>(
      `SELECT ceil(extract(epoch FROM min("requested_at") + make_interval(secs => $1) - clock_timestamp()) * 1000) AS "in_ms"
       FROM "spark_refresh" WHERE "status" = 'running'`,
      [SPARK_REFRESH_TIMEOUT_SECONDS],
    );
    return next?.in_ms === null || next?.in_ms === undefined ? null : Number(next.in_ms);
  }

  /** The running refreshes of the given (open) wallets; an account has at most one. */
  async runningRefreshes(accountIds: string[]): Promise<{ id: string; accountId: string }[]> {
    const rows = await this.db.query<{ id: string; wallet_account_id: string }>(
      `SELECT "id", "wallet_account_id" FROM "spark_refresh"
       WHERE "status" = 'running' AND "wallet_account_id" = ANY($1::uuid[])`,
      [accountIds],
    );
    return rows.map((row) => ({ id: row.id, accountId: row.wallet_account_id }));
  }

  /**
   * Ends a refresh: `done`, or `failed` with a code. One that ended already stays as it is, and one whose time is over or
   * nearly over is left to its timeout: it may have been answered as failed.
   */
  async endRefresh(id: string, errorCode: string | null): Promise<void> {
    await this.db.query(
      endRefreshes(
        `r."id" = $1`,
        `"status" = CASE WHEN $2::text IS NULL THEN 'done' ELSE 'failed' END, "error_code" = $2::text`,
      ),
      [id, errorCode],
    );
  }

  /** Fails the running refresh of an account whose wallet could not be opened. */
  async failRefresh(accountId: string, errorCode: string): Promise<void> {
    await this.db.query(endRefreshes(`r."wallet_account_id" = $1`, `"status" = 'failed', "error_code" = $2`), [
      accountId,
      errorCode,
    ]);
  }

  /** Deletes ended refreshes older than a day; the newest of every account stays, because the state answers it. */
  async purgeRefreshes(): Promise<void> {
    await this.db.query(
      `DELETE FROM "spark_refresh" AS r
       WHERE r."status" <> 'running' AND r."requested_at" < now() - interval '1 day' AND EXISTS (
         SELECT 1 FROM "spark_refresh" AS newer
         WHERE newer."wallet_account_id" = r."wallet_account_id" AND newer."requested_at" > r."requested_at"
       )`,
    );
  }

  /**
   * Closes what can no longer go on: prepared or signed packages past their lifetime (`expired`; a signed one was not
   * claimed for its publish in time), and receive and send requests that no open wallet took up within
   * `requestTimeoutMs` (`failed`, `no-session`), also while their session is live and the wallet waits for an instance
   * (`maxOpenWallets`). A send counts from when it last became `requested` (`requested_at`): its insert, or its renewal
   * by the device (migration 1799380000000-SparkSendRenew), so a renewed send gets the whole timeout again.
   */
  async expireRequests(requestTimeoutMs: number): Promise<void> {
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'expired', "updated_at" = now()
       WHERE "status" IN ('prepared', 'signed') AND "expires_at" <= now()`,
    );
    await this.db.query(
      `UPDATE "spark_send_request" SET "status" = 'failed', "error_code" = 'no-session', "updated_at" = now()
       WHERE "status" = 'requested' AND "requested_at" < now() - make_interval(secs => $1)`,
      [requestTimeoutMs / 1000],
    );
    await this.db.query(
      `UPDATE "spark_receive_request" SET "status" = 'failed', "error_code" = 'no-session', "updated_at" = now()
       WHERE "status" = 'requested' AND "created_at" < now() - make_interval(secs => $1)`,
      [requestTimeoutMs / 1000],
    );
  }
}
