/**
 * What keeps one OpenCryptoPay payment from being paid twice, also with two ways of paying (README.md,
 * "OpenCryptoPay"): the submit of a Bitcoin payment and the creation and signing of a Spark send ask here, in the
 * transaction that records them, under one lock per account. SQL only; nothing here reaches anything else.
 */

/** Anything that runs SQL: the manager of a transaction, or the data source. */
type Runner = { query(sql: string, params?: unknown[]): Promise<any[]> };

/** Class key of the advisory lock of an account's OpenCryptoPay payments; the second key is the account. */
export const OPEN_CRYPTO_PAY_ADVISORY_LOCK = 481201032;

/** What names a payment: the link, and the payment of the provider the quote belongs to. */
export type OpenCryptoPayKey = { link: string; paymentId: string };

/** The key of a Spark send's stored lookup offer; the quote stands for the payment when the provider names none. */
export function lookupPaymentKey(offer: {
  kind: string;
  link: string;
  quote?: { id: string; paymentId?: string };
}): OpenCryptoPayKey | null {
  return offer.kind === 'openCryptoPay' && offer.quote
    ? { link: offer.link, paymentId: offer.quote.paymentId ?? offer.quote.id }
    : null;
}

export async function lockOpenCryptoPay(tx: Runner, accountId: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))', [
    OPEN_CRYPTO_PAY_ADVISORY_LOCK,
    accountId,
  ]);
}

/**
 * Whether a payment handed to the provider, on Bitcoin or an EVM network, stands against paying `key` again: one of the
 * same link whose outcome is not known, or one of the same payment that was accepted or is in a block, however long ago.
 * A refused, recovered or reverted one does not: it paid nothing.
 *
 * A paid payment stands without a time limit: the provider ends a payment for one payer only at the completion status the
 * merchant configured (DFXswiss/backend, `minCompletionStatus`) and offers it with new quotes until then, and its offer
 * does not say whether a payment is one for several payers (mode `Multiple`).
 */
export async function handoverPays(tx: Runner, accountId: string, key: OpenCryptoPayKey): Promise<boolean> {
  // The same rule for both outboxes: their states of a payment that is on its way or paid have the same names.
  const stands = (outbox: string) => `EXISTS (
       SELECT 1 FROM "${outbox}" o JOIN "open_crypto_pay_payment" p ON p."id" = o."open_crypto_pay_id"
       WHERE o."wallet_account_id" = $1::uuid AND o."handover_until" IS NOT NULL
         AND ((o."status" = 'queued' AND p."link" = $2)
           OR (o."status" IN ('queued', 'broadcast', 'confirmed') AND p."offer"->>'paymentId' = $3)))`;
  const [row] = await tx.query(
    `SELECT ${stands('btc_outgoing_transaction')} OR ${stands('evm_outgoing_transaction')} AS "pays"`,
    [accountId, key.link, key.paymentId],
  );
  return row.pays === true;
}

/**
 * The stored payment of a Spark send, and the send's outcome from both: a `published` send went to the operators, and only
 * its payment says whether it went through (`completed`), came back (`failed`), or is on its way (`unknown`, also while no
 * payment is stored). Every other send has its own status.
 */
export const sparkSendPaymentJoin = (send: string, payment: string) =>
  `LEFT JOIN "spark_payment" ${payment} ON ${payment}."wallet_account_id" = ${send}."wallet_account_id" ` +
  `AND ${payment}."id" = ${send}."payment_id"`;
export const sparkSendOutcomeSql = (send: string, payment: string) =>
  `CASE WHEN ${send}."status" <> 'published' THEN ${send}."status" ` +
  `WHEN ${payment}."status" IN ('completed', 'failed') THEN ${payment}."status" ELSE 'unknown' END`;

/** SQL: the payment of the provider a Spark send pays, as {@link lookupPaymentKey} reads it from the send's offer. */
export const sparkSendPaymentIdSql = (send: string) =>
  `COALESCE(${send}."lnurl_offer"#>>'{quote,paymentId}', ${send}."lnurl_offer"#>>'{quote,id}')`;

/**
 * Whether a Spark send stands against paying `key` again: one of the same link the device signed and whose outcome is not
 * known, or one of the same payment that went through, however long ago (see {@link handoverPays}). A send that is not
 * signed moved nothing; signing it asks here and {@link handoverPays} first, without counting itself (`exceptSendId`):
 * two lookups of one payment can hold two invoices.
 */
export async function sparkSendPays(
  tx: Runner,
  accountId: string,
  key: OpenCryptoPayKey,
  exceptSendId: string | null = null,
): Promise<boolean> {
  const [row] = await tx.query(
    `SELECT EXISTS (
       SELECT 1 FROM "spark_send_request" s ${sparkSendPaymentJoin('s', 'sp')}
         CROSS JOIN LATERAL (SELECT ${sparkSendOutcomeSql('s', 'sp')} AS "outcome") r
       WHERE s."wallet_account_id" = $1::uuid AND s."lnurl_offer"->>'kind' = 'openCryptoPay'
         AND s."id" IS DISTINCT FROM $4::uuid
         AND ((r."outcome" IN ('signed', 'publishing', 'unknown')
             AND (s."lnurl_offer"->>'link' = $2 OR ${sparkSendPaymentIdSql('s')} = $3))
           OR (r."outcome" = 'completed' AND ${sparkSendPaymentIdSql('s')} = $3))) AS "pays"`,
    [accountId, key.link, key.paymentId, exceptSendId],
  );
  return row.pays === true;
}
