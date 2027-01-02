/**
 * The SQL of the LNURL lookup routes: it writes only `lnurl_lookup` (migration 1799400000000-LnurlLookup), reads it and
 * the payment of a lookup in `open_crypto_pay_payment`, and notifies the sync service; nothing here reaches an LNURL
 * server. Writes name only the columns the `wallet_api` role may write.
 */
import { LNURL_LOOKUP_CHANNEL } from '../migrations/1799400000000-LnurlLookup';
import type { LnurlFailure, ScanToPayOffer } from './lnurl-offer';

/** Anything that runs SQL: the TypeORM DataSource in the service, a recording fake in the tests. */
export interface LnurlLookupDb {
  query(sql: string, params?: unknown[]): Promise<any[]>;
  transaction<T>(work: (tx: Pick<LnurlLookupDb, 'query'>) => Promise<T>): Promise<T>;
}

/** Class key of the advisory lock that serializes the pending cap of one account; the second key is the account. */
export const LNURL_LOOKUP_ADVISORY_LOCK = 481201031;

export type LnurlLookupStatus = 'pending' | 'invoice' | 'amountRequired' | 'failed';

export type NewLnurlLookup = {
  kind: 'lnurlPay' | 'lightningAddress';
  target: string;
  address: string | null;
  amountSats: number | null;
  seenAmountSats: number | null;
  /** The provider's payment an OpenCryptoPay payment was offered for: only its invoice is taken. */
  seenPaymentId?: string;
  /** The OpenCryptoPay payment the lookup was made for, also through renewals; its sends pay that payment. */
  openCryptoPayId?: string;
};

export type LnurlLookupRow = NewLnurlLookup & {
  id: string;
  status: LnurlLookupStatus;
  errorCode: LnurlFailure | null;
  offer: ScanToPayOffer | null;
  requestedAt: Date;
  resolvedAt: Date | null;
};

const COLUMNS = `"id", "kind", "target", "address", "amount_sats", "seen_amount_sats", "status", "error_code", "offer",
  "requested_at", "resolved_at", "seen_payment_id", "open_crypto_pay_id"`;

function sats(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

export function toLookup(row: any): LnurlLookupRow {
  return {
    id: row.id,
    kind: row.kind,
    target: row.target,
    address: row.address,
    amountSats: sats(row.amount_sats),
    seenAmountSats: sats(row.seen_amount_sats),
    seenPaymentId: row.seen_payment_id ?? undefined,
    openCryptoPayId: row.open_crypto_pay_id ?? undefined,
    status: row.status,
    errorCode: row.error_code,
    offer: row.offer,
    requestedAt: row.requested_at,
    resolvedAt: row.resolved_at,
  };
}

export class LnurlLookupStore {
  constructor(private readonly db: LnurlLookupDb) {}

  /**
   * Inserts a lookup and notifies the sync service, unless the account already has `maxPending` pending lookups
   * (undefined then). The lock of the account makes the count see every lookup committed before.
   */
  create(accountId: string, lookup: NewLnurlLookup, maxPending: number): Promise<LnurlLookupRow | undefined> {
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))', [
        LNURL_LOOKUP_ADVISORY_LOCK,
        accountId,
      ]);
      const [row] = await tx.query(
        `WITH created AS (
           INSERT INTO "lnurl_lookup" ("wallet_account_id", "kind", "target", "address", "amount_sats",
             "seen_amount_sats", "seen_payment_id", "open_crypto_pay_id")
           SELECT $1::uuid, $2::text, $3::text, $4::text, $5::bigint, $6::bigint, $9::text, $10::uuid
           WHERE (SELECT count(*) FROM "lnurl_lookup" WHERE "wallet_account_id" = $1 AND "status" = 'pending') < $7
           RETURNING ${COLUMNS}
         )
         SELECT created.*, pg_notify($8, created."id"::text) IS NULL AS "notified" FROM created`,
        [
          accountId,
          lookup.kind,
          lookup.target,
          lookup.address,
          lookup.amountSats,
          lookup.seenAmountSats,
          maxPending,
          LNURL_LOOKUP_CHANNEL,
          lookup.seenPaymentId ?? null,
          lookup.openCryptoPayId ?? null,
        ],
      );
      return row ? toLookup(row) : undefined;
    });
  }

  /** The lookup of the account; undefined for another account's or an unknown id. */
  async lookup(accountId: string, id: string): Promise<LnurlLookupRow | undefined> {
    const [row] = await this.db.query(
      `SELECT ${COLUMNS} FROM "lnurl_lookup" WHERE "id" = $1 AND "wallet_account_id" = $2`,
      [id, accountId],
    );
    return row ? toLookup(row) : undefined;
  }

  /** The OpenCryptoPay payment of the account that names the lookup as its own; undefined when none does. */
  async paymentOfLookup(accountId: string, id: string): Promise<string | undefined> {
    const [row] = await this.db.query(
      `SELECT "id" FROM "open_crypto_pay_payment" WHERE "wallet_account_id" = $2 AND "lookup_id" = $1`,
      [id, accountId],
    );
    return row?.id;
  }
}
