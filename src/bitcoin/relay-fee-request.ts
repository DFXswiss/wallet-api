/**
 * The question for the lowest fee rate the node relays (`blockchain.relayfee`), and its answer. The source sends no event
 * when that rate changes (CONTRIBUTING.md, hard rule on events, point 7), so it is never read at an interval: a request
 * that judges a prepared payment asks for it, the sync service reads it from the node for that question and stores it
 * with the newest question it answers, and both ways go as a database notification (docs/architecture-rule.md: an
 * endpoint reaches the database only).
 */

/** The channel wallet-api asks on; the payload is the blockchain and the id of the question (`<blockchain>:<id>`). */
export const RELAY_FEE_REQUEST_CHANNEL = 'btc_relay_fee_request';

/** The channel the sync service answers on; the payload is the blockchain and the newest question answered. */
export const RELAY_FEE_ANSWER_CHANNEL = 'btc_relay_fee_answer';

/**
 * SQL: writes a question for the blockchain `$2` (`btc_relay_fee_request`), notifies `$1`
 * ({@link RELAY_FEE_REQUEST_CHANNEL}) of it with the same transaction, and answers its `id`.
 */
export const ASK_RELAY_FEE = `WITH "asked" AS (
    INSERT INTO "btc_relay_fee_request" ("blockchain") VALUES ($2::text) RETURNING "id")
  SELECT "id", pg_notify($1, $2::text || ':' || "id") IS NULL AS "notified" FROM "asked"`;

/**
 * SQL: the answer to the question `$2` on the blockchain `$1`; no row while it is not answered. An answer to an earlier
 * question is none to this one, however young it is: the node may have changed its rate since.
 */
export const READ_RELAY_FEE = `SELECT "rate" FROM "btc_relay_fee" WHERE "blockchain" = $1 AND "answered" >= $2::bigint`;

/**
 * SQL: stores the rate `$2` (sat/vB, null when the node gives none) for the blockchain `$1` as the answer to every
 * question up to `$3`, and notifies `$4` ({@link RELAY_FEE_ANSWER_CHANNEL}). A question can commit after a younger one
 * that is answered already: the younger one stays answered.
 */
export const ANSWER_RELAY_FEE = `WITH "stored" AS (
    INSERT INTO "btc_relay_fee" ("blockchain", "rate", "answered") VALUES ($1, $2::double precision, $3::bigint)
    ON CONFLICT ("blockchain") DO UPDATE SET "rate" = EXCLUDED."rate",
      "answered" = GREATEST("btc_relay_fee"."answered", EXCLUDED."answered")
    RETURNING "blockchain", "answered")
  SELECT pg_notify($4, "blockchain" || ':' || "answered") FROM "stored"`;
