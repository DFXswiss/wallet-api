/**
 * SQL: whether a row of `deuro_frankencoin_account` is known. This is the only place that decides it, for the answer of
 * wallet-api and for what the sync service reads again (migration `1799579400000-DeuroFrankencoinShares`):
 *
 * - its balances are of its own block: `balances_hash` is its `block_hash`, and its height is not 0;
 * - no reorg took that block back. `reorgs` is how many reorgs were recorded when the row was written, and
 *   `deuro_frankencoin_reorg` holds, for each number, the last valid height of that reorg or of a later one that went
 *   deeper. So the next one after the row says for all later ones whether the block is above it.
 *
 * A write is always of a block that is on the chain, because it holds the checkpoint of the block (`lockHead`), and a
 * reorg removes the checkpoints in the transaction that records it.
 */
export const stateIsKnown = (row: string): string =>
  `coalesce(${row}."height" <> 0 AND ${row}."balances_hash" = ${row}."block_hash" AND NOT EXISTS (
     SELECT 1 FROM "deuro_frankencoin_reorg" r WHERE r."number" = ${row}."reorgs" + 1 AND r."height" < ${row}."height"
   ), false)`;

/**
 * SQL: whether a row of `frankencoin_state` or `deuro_savings_state` is not above the last valid block of a reorg that is
 * recorded but not finished. The record removes the rows above that block, and so does the transaction that finishes the
 * reorg. A wallet-sync of before can write one in between, because it does not look the block up: that row is no answer.
 */
export const isContractStateValid = (row: string): string =>
  `NOT EXISTS (
     SELECT 1 FROM "deuro_frankencoin_reorg" r WHERE NOT r."is_done" AND r."height" < ${row}."height"
   )`;
