import { BELOW_NODE_MINIMUM } from './fee-estimates';

/**
 * SQL: the queued and broadcast outbox rows of `blockchain` (an SQL expression) as a derived table of `txid`, `inputs`
 * and `freed`. A row reserves its coins unless it is `freed`: the node took the payment, dropped it, and refuses it now
 * only because its fee is below the node's minimum (`last_error`, {@link BELOW_NODE_MINIMUM}), and the chain sync has it
 * in neither the mempool nor a block. It stays `broadcast`, because another node may still hold it
 * (docs/payment-lifecycle.md, "A broadcast payment below the node's lowest fee").
 *
 * Its coins can be spent again without a way to pay twice: a transaction that spends one conflicts with it, so at most
 * one of the two can be in a block. When the node takes the payment again, `last_error` is cleared and it reserves its
 * coins again; a payment prepared meanwhile is then refused before it is queued (410 `inputsSpent`).
 *
 * The versions of a payment (the payment, its speed-ups and cancellations) share coins, and the sync service sends only
 * the newest one again. So the newest one decides for all of them. A payment of OpenCryptoPay the provider broadcasts,
 * and what takes it back, is never freed: only its own routes take its coins back.
 *
 * Every row is read once on the partial index of the outbox (`status IN ('queued', 'broadcast')`), and only a refused one
 * looks up its transaction, as a count: the planner could turn an EXISTS into a scan of all transactions.
 */
export const inFlightSql = (blockchain: string) => `(
  SELECT f."txid", f."inputs",
    first_value(f."refused") OVER (PARTITION BY f."payment" ORDER BY f."created_at" DESC, f."id" DESC)
      AND NOT bool_or(f."handover") OVER (PARTITION BY f."payment") AS "freed"
  FROM (
    SELECT fo."txid", fo."inputs", fo."created_at", fo."id", COALESCE(fo."replaces_txid", fo."txid") AS "payment",
      fo."handover_until" IS NOT NULL AS "handover",
      CASE WHEN fo."status" = 'broadcast' AND fo."last_error" ~* '${BELOW_NODE_MINIMUM}' THEN (
        SELECT count(*) FROM "btc_transaction" ft
        WHERE ft."blockchain" = fo."blockchain" AND ft."txid" = fo."txid" AND ft."status" IN ('mempool', 'confirmed')
      ) = 0 ELSE false END AS "refused"
    FROM "btc_outgoing_transaction" fo
    WHERE fo."blockchain" = ${blockchain} AND fo."status" IN ('queued', 'broadcast')) f)`;

/** SQL: the coins (`txid`, `vout`) the queued and broadcast payments of `blockchain` reserve ({@link inFlightSql}). */
export const reservedInFlightSql = (blockchain: string) => `
  SELECT ri->>'txid' AS "txid", (ri->>'vout')::int AS "vout"
  FROM ${inFlightSql(blockchain)} rf, jsonb_array_elements(rf."inputs") ri
  WHERE NOT rf."freed"`;
