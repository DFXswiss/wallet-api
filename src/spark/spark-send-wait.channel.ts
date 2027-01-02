/**
 * The database channel that ends the waits of `GET /v1/wallet/spark/send/:id` (`SparkSendWatch`). The triggers of the
 * migration `1799573280000-SparkSendWait` notify it in the transaction that changes or deletes a send (`send:<id>`) or
 * ends a session (`session:<id>`). It is internal to wallet-api: no payload reaches a client. It is not the channel of
 * the live account events (`wallet_account_changed`), whose kinds go to the streams of the apps, which names neither a
 * send nor a session, and whose listener runs only while `liveUpdates` is on.
 */
export const SPARK_SEND_WAIT_CHANNEL = 'spark_send_wait';

/** The payload of a changed or deleted send; `id` in lower case. */
export const sendWaitPayload = (id: string): string => `send:${id}`;

/** The payload of an ended or deleted session; `id` in lower case. */
export const sessionWaitPayload = (id: string): string => `session:${id}`;
