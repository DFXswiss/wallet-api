import { bolt11ExpiresAt, decodeBolt11 } from './bolt11';

/**
 * What a receive request says about its Lightning invoice besides the invoice itself: when it expires, and whether it
 * has been paid. Both are read from the database only: the expiry from the stored invoice, the payment from the
 * payments the sync service stores (`spark_payment`), matched by the invoice (`SparkStore.receive`).
 */
export type ReceivePayment = {
  method: string;
  paymentRequest: string | null;
  /** The time of the completed payment of the invoice as the SDK reports it, or null. */
  paidAt: Date | null;
  /** The id of that payment in `GET /v1/wallet/spark/payments`, or null. */
  paymentId: string | null;
};

export type ReceiveStatus = {
  /** For a `bolt11` request with its invoice: when the invoice expires, ISO 8601; null otherwise. */
  invoiceExpiresAt: string | null;
  /**
   * For a `bolt11` request: whether the sync service has stored a completed payment of its invoice. Null for a
   * `sparkAddress` request: an address is not paid once, and its payments are in the payment history.
   */
  paid: boolean | null;
  paidAt: string | null;
};

/** When the invoice of a `bolt11` request expires; null without an invoice the decoder reads. */
function invoiceExpiresAt(row: ReceivePayment): Date | null {
  const invoice =
    row.method === 'bolt11' && row.paymentRequest ? decodeBolt11(row.paymentRequest.toLowerCase()) : undefined;
  return invoice ? bolt11ExpiresAt(invoice) : null;
}

export function receiveStatus(row: ReceivePayment): ReceiveStatus {
  return {
    invoiceExpiresAt: invoiceExpiresAt(row)?.toISOString() ?? null,
    paid: row.method === 'bolt11' ? row.paymentId !== null : null,
    paidAt: row.paidAt ? new Date(row.paidAt).toISOString() : null,
  };
}
