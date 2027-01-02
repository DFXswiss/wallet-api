import { BELOW_NODE_MINIMUM } from './fee-estimates';

/**
 * SQL: the moment of the statement, by which every statement decides whether a prepared payment is live, and which it
 * writes as the end of one. Never `now()`: that is the start of the transaction, before it waited for its locks, so a
 * payment another transaction ended meanwhile would still count as live, be ended a second time with another reason, and
 * take a place of the cap. As a subquery it is read once per statement and the partial index on `expires_at` serves it.
 */
export const STATEMENT_TIME = '(SELECT clock_timestamp())';

/**
 * SQL: the coins of the queued and broadcast outbox rows of `blockchain` (an SQL expression) as a derived table, one row
 * per outbox row and coin: `txid` of the outbox row, `coin_txid` and `coin_vout` of the coin, and `freed`. A row
 * reserves its coins unless they are `freed`: the node took the payment, dropped it, and refuses it now only because its
 * fee is below the node's minimum (`last_error`, {@link BELOW_NODE_MINIMUM}), and the chain sync has it in neither the
 * mempool nor a block. It stays `broadcast`, because another node may still hold it (docs/payment-lifecycle.md, "A
 * broadcast payment below the node's lowest fee").
 *
 * The versions of a payment (the payment, its speed-ups and cancellations) share coins, and the sync service sends only
 * the newest one again. So the newest one decides whether coins of the payment are free, and only the coins that every
 * queued or broadcast version spends are: once the newest one ended, the sync service sends the one before again, so a
 * payment that spent only a coin a speed-up added would not conflict with it, and both could be in a block. A payment of
 * OpenCryptoPay the provider broadcasts, and what takes it back, is never freed: only its own routes take its coins back.
 *
 * The same holds between payments. A payment that took a freed coin of an older one and is refused for its fee as well
 * frees only the coins that every queued or broadcast payment it conflicts with spends too: a payment that spent only
 * one of its other coins would not conflict with the older one, which can still be in a block.
 *
 * So a freed coin can be spent again without a way to pay twice: a transaction that spends it conflicts with every
 * version of every payment that is linked to it by a common coin, and at most one of them all can be in a block. When the
 * node takes the payment again, `last_error` is cleared and it reserves its coins again; a payment prepared meanwhile is
 * then refused before it is queued (410 `inputsSpent`).
 *
 * Every row is read once on the partial index of the outbox (`status IN ('queued', 'broadcast')`), and only a refused one
 * looks up its transaction, as a count: the planner could turn an EXISTS into a scan of all transactions. The versions
 * and the payments that spend a coin are read by windows as well, never by a join of the coins with themselves:
 * `spenders` are the payments that spend the coin, `widest` the longest such list of a payment. A coin is free when its
 * list holds all of `widest` and `widest` holds every list of the payment.
 */
export const inFlightSql = (blockchain: string) => `(
  SELECT fw."txid", fw."coin_txid", fw."coin_vout",
    fw."common" AND fw."spenders" @> fw."widest"
      AND bool_and(fw."spenders" <@ fw."widest") OVER (PARTITION BY fw."payment") AS "freed"
  FROM (
    SELECT fs.*, first_value(fs."spenders") OVER (
        PARTITION BY fs."payment" ORDER BY cardinality(fs."spenders") DESC, fs."coin_txid", fs."coin_vout") AS "widest"
    FROM (
      SELECT fc."txid", fc."payment", fc."coin_txid", fc."coin_vout",
        fc."refused" AND count(*) OVER (PARTITION BY fc."payment", fc."coin_txid", fc."coin_vout") = fc."versions"
          AS "common",
        array_agg(fc."payment") OVER (PARTITION BY fc."coin_txid", fc."coin_vout") AS "spenders"
      FROM (
        SELECT fv."txid", fv."payment", fv."refused", fv."versions",
          fi->>'txid' AS "coin_txid", (fi->>'vout')::int AS "coin_vout"
        FROM (
          SELECT f."txid", f."inputs", f."payment", count(*) OVER (PARTITION BY f."payment") AS "versions",
            first_value(f."refused") OVER (PARTITION BY f."payment" ORDER BY f."created_at" DESC, f."id" DESC)
              AND NOT bool_or(f."handover") OVER (PARTITION BY f."payment") AS "refused"
          FROM (
            SELECT fo."txid", fo."inputs", fo."created_at", fo."id",
              COALESCE(fo."replaces_txid", fo."txid")::text AS "payment",
              fo."handover_until" IS NOT NULL AS "handover",
              CASE WHEN fo."status" = 'broadcast' AND fo."last_error" ~* '${BELOW_NODE_MINIMUM}' THEN (
                SELECT count(*) FROM "btc_transaction" ft
                WHERE ft."blockchain" = fo."blockchain" AND ft."txid" = fo."txid"
                  AND ft."status" IN ('mempool', 'confirmed')
              ) = 0 ELSE false END AS "refused"
            FROM "btc_outgoing_transaction" fo
            WHERE fo."blockchain" = ${blockchain} AND fo."status" IN ('queued', 'broadcast')) f) fv,
          jsonb_array_elements(fv."inputs") fi) fc) fs) fw)`;

/** SQL: the coins (`txid`, `vout`) the queued and broadcast payments of `blockchain` reserve ({@link inFlightSql}). */
export const reservedInFlightSql = (blockchain: string) => `
  SELECT rf."coin_txid" AS "txid", rf."coin_vout" AS "vout" FROM ${inFlightSql(blockchain)} rf WHERE NOT rf."freed"`;
