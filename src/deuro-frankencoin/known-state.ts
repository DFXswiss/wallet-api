/**
 * SQL: whether a row of `deuro_frankencoin_account` is known. This is the only place that decides it, for the answer of
 * wallet-api and for what the sync service reads again (migration `1799579400000-DeuroFrankencoinShares`):
 *
 * - its balances are of its own block: `balances_hash` is its `block_hash`, and its height is not 0;
 * - no reorg took that block back. `reorgs` is how many reorgs were recorded when the row was written, and
 *   `deuro_frankencoin_reorg` holds, for each number, the last height whose state stays known after that reorg or after a
 *   later one that went deeper. So the next one after the row says for all later ones whether the block is above it. That
 *   height is 0 after a stop or a reorg whose end is not proven by the hashes: no state of before is known then.
 *
 * A write is always of a block that is on the chain, because it holds the checkpoint of the block (`lockHead`), and a
 * reorg removes the checkpoints in the transaction that records it.
 */
export const stateIsKnown = (row: string): string =>
  `coalesce(${row}."height" <> 0 AND ${row}."balances_hash" = ${row}."block_hash" AND NOT EXISTS (
     SELECT 1 FROM "deuro_frankencoin_reorg" r WHERE r."number" = ${row}."reorgs" + 1 AND r."height" < ${row}."height"
   ), false)`;

/**
 * SQL: whether a row of `frankencoin_state` or `deuro_savings_state` is known to be of a block on the chain of the head
 * job: its `block_hash` is that of the checkpoint of its height. Only a writer that held that checkpoint sets the hash, and
 * a trigger takes it away with every other write (migration `1799579400000-DeuroFrankencoinShares`). So a row of a
 * wallet-sync of before, which does not look its block up, is no answer at any time; nor is one whose block a reorg
 * replaced, also by another one of the same height, because the reorg removes the checkpoint in its first transaction.
 */
export const isContractStateValid = (row: string): string =>
  `EXISTS (
     SELECT 1 FROM "evm_block" k
     WHERE k."network_id" = 'Ethereum' AND k."height" = ${row}."height" AND k."hash" = ${row}."block_hash"
   )`;

/** What a writer that holds the checkpoint puts before the hash, so the trigger tells its write from every other one. */
export const LOCKED_BLOCK = 'locked:';
