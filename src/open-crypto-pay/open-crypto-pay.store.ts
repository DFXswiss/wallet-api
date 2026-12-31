/**
 * The SQL of the OpenCryptoPay routes: it reads and writes only the database and notifies the sync service; nothing here
 * reaches the provider. Writes name only the columns the `wallet_api` role may write (migration
 * 1799552160000-OpenCryptoPay).
 */
import { recoverableAtSql } from '../bitcoin/bitcoin-send.store';
import type { BitcoinOutgoingStatus } from '../bitcoin/bitcoin-submit.dto';
import type { LnurlFailure } from '../lnurl/lnurl-offer';
import { OPEN_CRYPTO_PAY_CHANNEL } from '../migrations/1799552160000-OpenCryptoPay';
import type { OpenCryptoPayActivation, OpenCryptoPayFailure, OpenCryptoPayOffer, SeenOffer } from './open-crypto-pay';
import {
  lockOpenCryptoPay,
  sparkSendOutcomeSql,
  sparkSendPaymentIdSql,
  sparkSendPaymentJoin,
} from './open-crypto-pay-guard';

/** Anything that runs SQL: the TypeORM DataSource in the service, a recording fake in the tests. */
export interface OpenCryptoPayDb {
  query(sql: string, params?: unknown[]): Promise<any[]>;
  transaction<T>(work: (tx: Pick<OpenCryptoPayDb, 'query'>) => Promise<T>): Promise<T>;
}

/** The Bitcoin payment handed to the provider for a payment: the newest one. */
export type HandoverState = {
  status: BitcoinOutgoingStatus;
  txid: string;
  /** Whether the provider may have it: false until the first hand-over began. */
  sent: boolean;
  /** From when on the coins may be taken back ({@link recoverableAtSql}); null while they may not be. */
  recoverableAt: Date | null;
};

export type OpenCryptoPayRow = {
  id: string;
  link: string;
  seen: SeenOffer | null;
  offerStatus: 'pending' | 'offered' | 'failed';
  offerError: OpenCryptoPayFailure | null;
  offer: OpenCryptoPayOffer | null;
  selectedMethod: string | null;
  lookupId: string | null;
  /** Why the lookup failed; null while it did not. */
  lookupError: LnurlFailure | null;
  activationMethod: string | null;
  activationError: OpenCryptoPayFailure | null;
  activation: OpenCryptoPayActivation | null;
  createdAt: Date;
  updatedAt: Date;
  handover: HandoverState | null;
  /** The outcome (`sparkSendOutcomeSql`) of the payment's Spark send: the one that pays, else the newest; or null. */
  sendStatus: string | null;
  /** The lookup that send was made from: `lookupId`, or a renewal of it. */
  sendLookupId: string | null;
};

/**
 * SQL: whether the Spark send `r` pays the payment `p`, whose Bitcoin transaction is `h`. It does when it was made from
 * the payment's lookup, and also from a renewal of that lookup (`LnurlLookupService.renew`), a row of its own that the
 * payment does not name: such a send has the payment's key (as `sparkSendPays` compares it), its lookup is the one of no
 * other payment, and the payment is the newest one of that key for which Lightning was chosen when the send began. A
 * payment whose Bitcoin transaction stands has no send of its own (open-crypto-pay-guard.ts), so another purchase of the
 * same key never shows on it.
 */
const SEND_OF_PAYMENT = `(r."lnurl_lookup_id" = p."lookup_id" OR (
        r."created_at" >= p."created_at" AND r."lnurl_offer"->>'kind' = 'openCryptoPay'
        AND r."lnurl_offer"->>'link' = p."link" AND ${sparkSendPaymentIdSql('r')} = p."offer"->>'paymentId'
        AND h."status" IS DISTINCT FROM 'queued' AND h."status" IS DISTINCT FROM 'broadcast'
        AND h."status" IS DISTINCT FROM 'confirmed'
        AND NOT EXISTS (SELECT 1 FROM "open_crypto_pay_payment" q
          WHERE q."wallet_account_id" = p."wallet_account_id" AND q."id" <> p."id" AND q."lookup_id" IS NOT NULL
            AND (q."lookup_id" = r."lnurl_lookup_id" OR (q."link" = p."link"
              AND q."offer"->>'paymentId' = p."offer"->>'paymentId'
              AND q."created_at" > p."created_at" AND q."created_at" <= r."created_at")))))`;

const READ = `SELECT p."id", p."link", p."seen", p."offer_status" AS "offerStatus", p."offer_error" AS "offerError",
    p."offer", p."selected_method" AS "selectedMethod", p."lookup_id" AS "lookupId",
    l."error_code" AS "lookupError", p."activation_method" AS "activationMethod", p."activation_error" AS "activationError", p."activation",
    p."created_at" AS "createdAt",
    GREATEST(p."updated_at", l."resolved_at", h."updated_at", s."updated_at") AS "updatedAt",
    h."status" AS "handoverStatus", h."txid" AS "handoverTxid", h."handover_sent_at" IS NOT NULL AS "handoverSent",
    h."recoverableAt", s."status" AS "sendStatus", s."lookup_id" AS "sendLookupId"
  FROM "open_crypto_pay_payment" p
  LEFT JOIN "lnurl_lookup" l ON l."id" = p."lookup_id" AND l."wallet_account_id" = p."wallet_account_id"
  LEFT JOIN LATERAL (
    SELECT o."status", o."txid", o."handover_sent_at", o."updated_at", ${recoverableAtSql('o')} AS "recoverableAt"
    FROM "btc_outgoing_transaction" o
    WHERE o."open_crypto_pay_id" = p."id" AND o."handover_until" IS NOT NULL
    ORDER BY o."created_at" DESC, o."id" DESC LIMIT 1) h ON true
  LEFT JOIN LATERAL (
    SELECT o."status", r."lnurl_lookup_id" AS "lookup_id", GREATEST(r."updated_at", sp."updated_at") AS "updated_at"
    FROM "spark_send_request" r ${sparkSendPaymentJoin('r', 'sp')}
      CROSS JOIN LATERAL (SELECT ${sparkSendOutcomeSql('r', 'sp')} AS "status") o
    WHERE p."lookup_id" IS NOT NULL AND r."wallet_account_id" = p."wallet_account_id"
      AND ${SEND_OF_PAYMENT}
    ORDER BY o."status" = 'completed' DESC, o."status" IN ('signed', 'publishing', 'unknown') DESC,
      r."created_at" DESC, r."id" DESC LIMIT 1) s ON true`;

export function toOpenCryptoPayRow(row: any): OpenCryptoPayRow {
  const { handoverStatus, handoverTxid, handoverSent, recoverableAt, ...payment } = row;
  return {
    ...payment,
    handover: handoverStatus
      ? {
          status: handoverStatus,
          txid: handoverTxid,
          sent: handoverSent === true,
          recoverableAt: recoverableAt ?? null,
        }
      : null,
    sendStatus: row.sendStatus ?? null,
    sendLookupId: row.sendLookupId ?? null,
  };
}

export class OpenCryptoPayStore {
  constructor(private readonly db: OpenCryptoPayDb) {}

  /** The payment of the account; undefined for another account's or an unknown id. */
  async payment(accountId: string, id: string): Promise<OpenCryptoPayRow | undefined> {
    const [row] = await this.db.query(`${READ} WHERE p."id" = $1::uuid AND p."wallet_account_id" = $2::uuid`, [
      id,
      accountId,
    ]);
    return row ? toOpenCryptoPayRow(row) : undefined;
  }

  /**
   * Stores a look at a link and notifies the sync service, unless the account already has `maxPending` payments whose
   * link is not read yet (undefined then). The lock of the account makes the count see every one committed before.
   */
  create(accountId: string, link: string, seen: SeenOffer | null, maxPending: number): Promise<string | undefined> {
    return this.db.transaction(async (tx) => {
      await lockOpenCryptoPay(tx, accountId);
      const [row] = await tx.query(
        `WITH created AS (
           INSERT INTO "open_crypto_pay_payment" ("wallet_account_id", "link", "seen")
           SELECT $1::uuid, $2::text, $3::jsonb
           WHERE (SELECT count(*) FROM "open_crypto_pay_payment"
                  WHERE "wallet_account_id" = $1::uuid AND "offer_status" = 'pending') < $4
           RETURNING "id"
         )
         SELECT created."id", pg_notify($5, created."id"::text) IS NULL AS "notified" FROM created`,
        [accountId, link, seen === null ? null : JSON.stringify(seen), maxPending, OPEN_CRYPTO_PAY_CHANNEL],
      );
      return row?.id;
    });
  }

  /**
   * Records the way of paying the user chose and notifies the sync service. False when the payment changed since it was
   * read: another choice than `previous`, or a transaction submitted for it. Without a `lookupId` the one before stays:
   * its Spark send can still be signed, and only through it the payment sees that outcome.
   */
  async select(
    accountId: string,
    id: string,
    previous: string | null,
    methodId: string,
    lookupId: string | null,
  ): Promise<boolean> {
    const rows = await this.db.query(
      `WITH chosen AS (
         UPDATE "open_crypto_pay_payment" p
         SET "selected_method" = $4::text, "selected_at" = now(), "lookup_id" = COALESCE($5::uuid, p."lookup_id"),
           "updated_at" = now()
         WHERE p."id" = $1::uuid AND p."wallet_account_id" = $2::uuid AND p."offer_status" = 'offered'
           AND p."selected_method" IS NOT DISTINCT FROM $3::text
           AND NOT EXISTS (SELECT 1 FROM "btc_outgoing_transaction" o
                           WHERE o."open_crypto_pay_id" = p."id" AND o."handover_until" IS NOT NULL)
         RETURNING p."id"
       )
       SELECT chosen."id", pg_notify($6, chosen."id"::text) IS NULL AS "notified" FROM chosen`,
      [id, accountId, previous, methodId, lookupId, OPEN_CRYPTO_PAY_CHANNEL],
    );
    return rows.length === 1;
  }
}
