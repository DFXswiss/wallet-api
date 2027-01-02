import { lockSharesSql } from '../../deuro-frankencoin/shares';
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

/**
 * Takes the locks of these addresses on Ethereum (`SHARES_ADVISORY_LOCK`), which the triggers of
 * `1799579400000-DeuroFrankencoinShares` take one by one. The order of every write is: the checkpoint (`lockHead`), the
 * rows of `evm_address`, these locks, the rows of `evm_balance`, those of the states; a write leaves out what it does not
 * need. That is also the order of a wallet-sync of before, which writes a balance, and so has the trigger take the lock,
 * while it holds the row of the address. Several addresses always come in the order of their text. A reorg takes the rows
 * in this order too, and none of these locks.
 */
export async function lockShares(tx: Queryable, network: EvmNetworkId, addresses: readonly Hex[]): Promise<void> {
  if (network === 'Ethereum') {
    await tx.query(
      `SELECT ${lockSharesSql('k."address"')} FROM (
         SELECT a."address" FROM unnest($1::text[]) AS a("address") ORDER BY a."address" OFFSET 0
       ) k`,
      [addresses],
    );
  }
}

/** Holds the rows of these addresses until the transaction ends: all at once, in the order of the addresses. */
export async function lockAddresses(tx: Queryable, network: EvmNetworkId, addresses: readonly Hex[]): Promise<void> {
  await tx.query(
    `SELECT 1 FROM "evm_address" WHERE "network_id" = $1 AND "address" = ANY($2::text[]) ORDER BY "address" FOR UPDATE`,
    [network, addresses],
  );
}

/** Rows of one statement of a reorg, so none of them takes long however many addresses there are. */
const ROLL_BACK_ROWS = 1_000;

/**
 * Takes the account data back to the last block that is still valid: transfers above it go, their transactions are in
 * no block, and nobody is known beyond it. A transaction keeps the addresses whose transfers went, so each of them asks
 * for it again, whoever paid it. An address whose balances were read above the block is due at once; for the others the
 * next run of `changes` reads the new blocks. On Ethereum a trigger marks those balances as not known, until each of them
 * is read again (`1799579400000-DeuroFrankencoinShares`). What the contracts of `dEUROFrankencoin` held of an address above the block
 * has the height 0 from then on, so it is read again, also when the new chain is shorter; the stored values stay until
 * then, and wallet-api calls them not known.
 */
export async function rollBackAccounts(tx: Queryable, network: EvmNetworkId, forkHeight: number): Promise<void> {
  const above = (table: string, key: string, column: string) =>
    `"network_id" = $1 AND "${key}" IN (
       SELECT "${key}" FROM "${table}" WHERE "network_id" = $1 AND "${column}" > $2 LIMIT ${ROLL_BACK_ROWS}
     )`;
  // Each one names its changed rows `changed`. Those of the addresses are taken in the order of the addresses, over all
  // parts: what one part has set back is not above the block any more. They come first, because every other write holds the
  // row of its address before it changes a transfer.
  const statements = [
    `changed AS (
       UPDATE "evm_address" e SET "synced_height" = $2, "explained_height" = least(e."explained_height", $2),
         "nonce_height" = least(e."nonce_height", $2),
         "due_at" = CASE WHEN EXISTS (
           SELECT 1 FROM "evm_balance" b WHERE b."network_id" = e."network_id" AND b."address" = e."address"
             AND b."height" > $2
         ) THEN now() ELSE e."due_at" END
       WHERE "network_id" = $1 AND "address" IN (
         SELECT "address" FROM "evm_address" WHERE "network_id" = $1 AND "synced_height" > $2
         ORDER BY "address" LIMIT ${ROLL_BACK_ROWS} FOR UPDATE
       ) RETURNING 1
     )`,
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
 * other. (The addresses are lower-case hex of one length, which the database and this process sort alike.) A trigger tells
 * the open apps (`1799578800000-DeuroFrankencoinReorgEvents`): from then on wallet-api names no block of the state, no
 * savings and no redemption.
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
    const part = above.slice(at, at + ROLL_BACK_ROWS);
    await tx.query(
      `UPDATE "deuro_frankencoin_account" SET "height" = 0 WHERE "address" IN (
         SELECT "address" FROM "deuro_frankencoin_account" WHERE "address" = ANY($1::text[])
         ORDER BY "address" FOR UPDATE
       )`,
      [part],
    );
  }
}

/** Whole numbers of any size go as text. */
const json = (value: unknown): string =>
  JSON.stringify(value, (_key, part) => (typeof part === 'bigint' ? part.toString() : part));
