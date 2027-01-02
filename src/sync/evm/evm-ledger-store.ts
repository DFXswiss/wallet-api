import type { Hex } from '../../evm/evm-hex';
import type { EvmNetworkId } from '../../evm/evm-networks';
import type { Queryable } from '../database';
import { EvmMovement, EvmStoredTransaction, replaceAdjustments } from './evm-ledger';
import { markRollBack } from './evm-payment-versions';

// The statements several jobs write the account data with, each inside a transaction of its caller
// (docs/evm-foundation.md, section 8).

/**
 * Whether this block is still the chain the head job knows, and keeps it so until the transaction ends. A reorg removes
 * the checkpoint first and the account data above the fork after it, so what is written under this lock is either
 * complete before the reorg cleans up, or not written at all. While a reorg removes the block this waits for the whole of
 * it; with `isWaiting` false the block counts as gone then, for work the next head does anyway.
 */
export async function lockHead(
  tx: Queryable,
  network: EvmNetworkId,
  head: { height: number; hash: Hex },
  isWaiting = true,
): Promise<boolean> {
  const rows = await tx.query(
    `SELECT 1 FROM "evm_block" WHERE "network_id" = $1 AND "height" = $2 AND "hash" = $3
     FOR SHARE${isWaiting ? '' : ' SKIP LOCKED'}`,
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
 * next run of `changes` reads the new blocks. The nonces the chain counted there can be too high, so nothing is known of
 * them until they are read again. The payments of this wallet those blocks said something of are only marked
 * ({@link markRollBack}), so the head waits for none of them. What the contracts of `dEUROFrankencoin` held of an
 * address above the block has the height 0 from then on, so it is read again, also when the new chain is shorter; the
 * values stay until then.
 */
export async function rollBackAccounts(tx: Queryable, network: EvmNetworkId, forkHeight: number): Promise<void> {
  const above = (table: string, key: string, column: string) =>
    `"network_id" = $1 AND "${key}" IN (
       SELECT "${key}" FROM "${table}" WHERE "network_id" = $1 AND "${column}" > $2 LIMIT ${ROLL_BACK_ROWS}
     )`;
  const upTo = (column: string) => `"${column}" = CASE WHEN e."${column}" > $2 THEN $2 ELSE e."${column}" END`;
  // By the nonces of the addresses too, which go below.
  await markRollBack(tx, network, forkHeight);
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
    // In one statement, so a transaction goes through the addresses once, in the order every writer of several has.
    `changed AS (
       UPDATE "evm_address" e SET ${['synced_height', 'explained_height', 'nonce_height'].map(upTo).join(', ')},
         "chain_nonce" = CASE WHEN e."chain_nonce_height" > $2 THEN NULL ELSE e."chain_nonce" END,
         "chain_nonce_height" = CASE WHEN e."chain_nonce_height" > $2 THEN NULL ELSE e."chain_nonce_height" END,
         "due_at" = CASE WHEN EXISTS (
           SELECT 1 FROM "evm_balance" b WHERE b."network_id" = e."network_id" AND b."address" = e."address"
             AND b."height" > $2
         ) THEN now() ELSE e."due_at" END
       WHERE "network_id" = $1 AND "address" IN (
         SELECT "address" FROM "evm_address"
         WHERE "network_id" = $1 AND ("synced_height" > $2 OR "chain_nonce_height" > $2)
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
  if (network === 'Ethereum') {
    await rollBackStates(tx, forkHeight);
  }
}

/** States above a block one statement reads from their index. */
export const STATES_ABOVE_PAGE = 10_000;

/**
 * Sets the height of the states above this block to 0. First it reads which ones they are, page by page from the index
 * `IDX_deuro_frankencoin_account_height`; none can join them, because their checkpoints are gone. Then it writes them in
 * parts, in the order of their addresses, which every write of these rows has: so none of them and a reorg wait for each
 * other. (The addresses are lower-case hex of one length, which the database and this process sort alike.)
 */
async function rollBackStates(tx: Queryable, forkHeight: number): Promise<void> {
  const above: string[] = [];
  let last = { height: String(forkHeight + 1), address: '' };
  let rows: (typeof last)[];
  do {
    rows = await tx.query(
      `SELECT "height", "address" FROM "deuro_frankencoin_account" WHERE ("height", "address") > ($1::bigint, $2::text)
       ORDER BY "height", "address" LIMIT ${STATES_ABOVE_PAGE}`,
      [last.height, last.address],
    );
    rows.forEach(({ address }) => above.push(address));
    last = rows.at(-1);
  } while (rows.length === STATES_ABOVE_PAGE);
  above.sort();
  for (let at = 0; at < above.length; at += ROLL_BACK_ROWS) {
    await tx.query(
      `UPDATE "deuro_frankencoin_account" SET "height" = 0 WHERE "address" IN (
         SELECT "address" FROM "deuro_frankencoin_account" WHERE "address" = ANY($1::text[])
         ORDER BY "address" FOR UPDATE
       )`,
      [above.slice(at, at + ROLL_BACK_ROWS)],
    );
  }
}

/** Whole numbers of any size go as text. */
const json = (value: unknown): string =>
  JSON.stringify(value, (_key, part) => (typeof part === 'bigint' ? part.toString() : part));
