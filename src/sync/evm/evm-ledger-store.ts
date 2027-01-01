import type { Hex } from '../../evm/evm-hex';
import type { EvmNetworkId } from '../../evm/evm-networks';
import type { Queryable } from '../database';
import { EvmMovement, EvmStoredTransaction, replaceAdjustments } from './evm-ledger';

// The statements several jobs write the account data with, each inside a transaction of its caller
// (docs/evm-foundation.md, section 8).

/**
 * Whether this block is still the chain the head job knows, and keeps it so until the transaction ends. A reorg removes
 * the checkpoint first and the account data above the fork after it, so what is written under this lock is either
 * complete before the reorg cleans up, or not written at all.
 */
export async function lockHead(
  tx: Queryable,
  network: EvmNetworkId,
  head: { height: number; hash: Hex },
): Promise<boolean> {
  const rows = await tx.query(
    `SELECT 1 FROM "evm_block" WHERE "network_id" = $1 AND "height" = $2 AND "hash" = $3 FOR SHARE`,
    [network, head.height, head.hash],
  );
  return rows.length > 0;
}

/**
 * Stores transactions and movements of an address. What is known already changes nothing, but a transaction that was in
 * no block is in one again. A transfer found later takes the place of the adjustment that stood for it.
 */
export async function saveMovements(
  tx: Queryable,
  network: EvmNetworkId,
  address: Hex,
  transactions: readonly EvmStoredTransaction[],
  movements: readonly EvmMovement[],
): Promise<void> {
  if (transactions.length > 0) {
    await tx.query(
      `INSERT INTO "evm_transaction"
         ("network_id", "hash", "height", "block_time", "from", "to", "success", "fee", "l1_fee", "fee_known")
       SELECT $1, t.* FROM jsonb_to_recordset($2::jsonb) AS t("hash" text, "height" bigint, "time" timestamptz,
         "from" text, "to" text, "success" boolean, "fee" numeric, "l1Fee" numeric,
         "feeKnown" boolean)
       ON CONFLICT ("network_id", "hash") DO UPDATE SET "height" = EXCLUDED."height",
         "block_time" = EXCLUDED."block_time", "success" = EXCLUDED."success", "fee" = EXCLUDED."fee",
         "l1_fee" = EXCLUDED."l1_fee", "fee_known" = EXCLUDED."fee_known", "moved" = NULL
       WHERE "evm_transaction"."height" IS NULL`,
      [network, json(transactions)],
    );
  }
  if (movements.length === 0) {
    return;
  }
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO "evm_transfer" ("network_id", "address", "id", "hash", "asset_id", "kind", "amount", "counterparty",
       "height", "block_time")
     SELECT $1, $2, t.* FROM jsonb_to_recordset($3::jsonb) AS t("id" text, "hash" text, "assetId" text, "kind" text,
       "amount" numeric, "counterparty" text, "height" bigint, "time" timestamptz)
     ON CONFLICT ("network_id", "address", "id") DO NOTHING RETURNING "id"`,
    [network, address, json(movements)],
  );
  const ids = new Set(inserted.map(({ id }) => id));
  await replaceStoredAdjustments(
    tx,
    network,
    address,
    movements.filter(({ id, kind }) => kind !== 'adjustment' && ids.has(id)),
  );
}

async function replaceStoredAdjustments(
  tx: Queryable,
  network: EvmNetworkId,
  address: Hex,
  found: readonly EvmMovement[],
): Promise<void> {
  if (found.length === 0) {
    return;
  }
  const rows = await tx.query<{ id: string; asset_id: string; amount: string; height: string }>(
    `SELECT "id", "asset_id", "amount"::text AS "amount", "height" FROM "evm_transfer"
     WHERE "network_id" = $1 AND "address" = $2 AND "kind" = 'adjustment'`,
    [network, address],
  );
  const adjustments = rows.map(({ id, asset_id, amount, height }) => ({
    id,
    assetId: asset_id,
    amount: BigInt(amount),
    height: Number(height),
  }));
  for (const { id, amount } of replaceAdjustments(adjustments, found)) {
    await (amount === 0n
      ? tx.query(`DELETE FROM "evm_transfer" WHERE "network_id" = $1 AND "address" = $2 AND "id" = $3`, [
          network,
          address,
          id,
        ])
      : tx.query(`UPDATE "evm_transfer" SET "amount" = $4 WHERE "network_id" = $1 AND "address" = $2 AND "id" = $3`, [
          network,
          address,
          id,
          amount.toString(),
        ]));
  }
}

/** Rows of one statement of a reorg, so none of them takes long however many addresses there are. */
const ROLL_BACK_ROWS = 2_000;

/**
 * Takes the account data back to the last block that is still valid: transfers above it go, their transactions are in
 * no block, and nobody is known beyond it. A transaction keeps the addresses whose transfers went, so each of them asks
 * for it again, whoever paid it. An address whose balances were read above the block is due at once; for the others the
 * next run of `changes` reads the new blocks. The payments of this wallet above it are looked for again, and sent again
 * when no node knows them. What the contracts of `dEUROFrankencoin` held of an address above the block has the height 0
 * from then on, so it is read again, also when the new chain is shorter; the values stay until then.
 */
export async function rollBackAccounts(tx: Queryable, network: EvmNetworkId, forkHeight: number): Promise<void> {
  const above = (table: string, key: string, column: string) =>
    `"network_id" = $1 AND "${key}" IN (
       SELECT "${key}" FROM "${table}" WHERE "network_id" = $1 AND "${column}" > $2 LIMIT ${ROLL_BACK_ROWS}
     )`;
  // Each one names its changed rows `changed`.
  const statements = [
    `changed AS (
       DELETE FROM "evm_transfer" WHERE "ctid" = ANY(ARRAY(
         SELECT "ctid" FROM "evm_transfer" WHERE "network_id" = $1 AND "height" > $2 LIMIT ${ROLL_BACK_ROWS}
       )) RETURNING "hash", "address"
     ), lost AS (
       UPDATE "evm_transaction" t SET "height" = NULL, "block_time" = NULL,
         "moved" = coalesce(t."moved", '{}') || gone."addresses"
       FROM (SELECT "hash", array_agg(DISTINCT "address") AS "addresses" FROM changed GROUP BY "hash") gone
       WHERE t."network_id" = $1 AND t."hash" = gone."hash"
     )`,
    `changed AS (
       UPDATE "evm_transaction" SET "height" = NULL, "block_time" = NULL
       WHERE ${above('evm_transaction', 'hash', 'height')} RETURNING 1
     )`,
    `changed AS (
       UPDATE "evm_address" e SET "synced_height" = $2, "explained_height" = least(e."explained_height", $2),
         "nonce_height" = least(e."nonce_height", $2),
         "due_at" = CASE WHEN EXISTS (
           SELECT 1 FROM "evm_balance" b WHERE b."network_id" = e."network_id" AND b."address" = e."address"
             AND b."height" > $2
         ) THEN now() ELSE e."due_at" END
       WHERE ${above('evm_address', 'address', 'synced_height')} RETURNING 1
     )`,
    // A payment of a block that is gone is sent, and looked for again at once; also one that had ended by it.
    `changed AS (
       UPDATE "evm_outgoing_transaction" SET "status" = 'broadcast', "height" = NULL, "ended_at" = NULL,
         "next_attempt_at" = clock_timestamp(), "updated_at" = greatest("updated_at", clock_timestamp())
       WHERE ${above('evm_outgoing_transaction', 'id', 'height')} RETURNING 1
     )`,
    // Locked in the order every write of these rows has, so none of them and a reorg wait for each other.
    `changed AS (
       UPDATE "deuro_frankencoin_account" SET "height" = 0 WHERE "address" IN (
         SELECT "address" FROM "deuro_frankencoin_account" WHERE $1::text = 'Ethereum' AND "height" > $2
         ORDER BY "address" LIMIT ${ROLL_BACK_ROWS} FOR UPDATE
       ) RETURNING 1
     )`,
  ];
  for (const statement of statements) {
    let rows: { count: number }[];
    do {
      rows = await tx.query<{ count: number }>(`WITH ${statement} SELECT count(*)::integer AS "count" FROM changed`, [
        network,
        forkHeight,
      ]);
    } while (rows[0]?.count === ROLL_BACK_ROWS);
  }
}

/** Whole numbers of any size go as text. */
const json = (value: unknown): string =>
  JSON.stringify(value, (_key, part) => (typeof part === 'bigint' ? part.toString() : part));
