import type { Hex } from '../../evm/evm-hex';
import { LIVE_EVENTS_CHANNEL } from '../../live-events/live-events.channel';
import type { Queryable, SyncDatabase } from '../database';

/**
 * The hash of the checkpoint that stands for the first block above a recorded reorg until its account data is taken back:
 * no block has it. So the next head finds that reorg again by itself, whatever ended the process in between, and also in a
 * wallet-sync or with a database that knows no record of it.
 */
export const REPLACED_HASH: Hex = `0x${'0'.repeat(64)}`;

/**
 * Whether the migration `1799579400000-DeuroFrankencoinShares` has run: the balances in the state per address and the
 * table of the reorgs come with it. Asked each time, so a running sync service goes on when it runs and when it is taken
 * back. A state that was stored without the balances just before it runs is not known after it and is read again.
 *
 * Asked of the catalog as a table, so the answer is of the snapshot of this statement: after a wait for another
 * transaction it includes what committed meanwhile. A lookup by name can still answer from before the wait.
 */
export async function hasShares(db: Queryable): Promise<boolean> {
  const [row] = await db.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_class c JOIN pg_namespace n ON n."oid" = c."relnamespace"
       WHERE c."relname" = 'deuro_frankencoin_reorg' AND n."nspname" = current_schema()
     ) AS "exists"`,
  );
  return row?.exists === true;
}

/**
 * Removes the state of the contracts above this block: until it is read again there is none. Every open app is told when
 * that took something away. Nobody is told twice: of the same notification in one transaction the database sends one.
 */
export async function removeContractStates(tx: Queryable, forkHeight: number): Promise<void> {
  let removed = 0;
  for (const table of ['frankencoin_state', 'deuro_savings_state']) {
    const rows = await tx.query(`DELETE FROM "${table}" WHERE "height" > $1 RETURNING 1`, [forkHeight]);
    removed += rows.length;
  }
  if (removed > 0) {
    await tx.query(`SELECT pg_notify($1, '*:deuroFrankencoin')`, [LIVE_EVENTS_CHANNEL]);
  }
}

/**
 * The first part of a reorg of Ethereum, in a short transaction of its own, before the account data of the network is
 * taken back: everything of `dEUROFrankencoin` above the last valid block is unknown from its commit on, and every open
 * app is told with it (trigger `deuro_frankencoin_reorg_recorded`). It writes no state per address, so it takes as long
 * for 100,000 of them as for one: each row says of itself whether it is known (`stateIsKnown`).
 *
 * The checkpoints go first. That waits for the writes that hold one, whose rows are then taken back with the others, and
 * no later write is of a removed block. Only after that wait it asks whether the migration has run: either the write of a
 * row with balances committed before, and the migration with it, so the record takes it back; or there is no such write.
 *
 * The record stays open until the account data is taken back as well (`unfinishedReorg`), and the checkpoint above the
 * fork has a hash that no block has (`REPLACED_HASH`). So a process that ends in between leaves nothing behind that the
 * next head does not catch up with, whichever version stores it and whether the migration runs or is taken back meanwhile.
 *
 * `isProven` is false when the hashes do not lead from the new head down to the checkpoint at `forkHeight`, so a reorg can
 * have replaced that one too. The account data of the network then goes back to it, as everywhere, but no state of
 * `dEUROFrankencoin` stays known, also none of a block below: what is read at the new head, which is on the chain itself,
 * is known again. This waits for the writes that hold one of the kept checkpoints as well, whose rows are then unknown with
 * the others, and no later write at them is stored (`isBelowUnproven`).
 */
export async function recordReorg(
  db: Pick<SyncDatabase, 'transaction'>,
  forkHeight: number,
  isProven = true,
): Promise<void> {
  const knownHeight = isProven ? forkHeight : 0;
  await db.transaction(async (tx) => {
    await tx.query(`DELETE FROM "evm_block" WHERE "network_id" = 'Ethereum' AND "height" > $1`, [forkHeight]);
    await tx.query(
      `INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ('Ethereum', $1, $2)
       ON CONFLICT ("network_id", "height") DO UPDATE SET "hash" = EXCLUDED."hash"`,
      [forkHeight + 1, REPLACED_HASH],
    );
    if (!isProven) {
      // From the newest down, as everyone who holds more than one (`EvmStore.saveHead`).
      await tx.query(
        `SELECT count(*) FROM (
           SELECT 1 FROM "evm_block" WHERE "network_id" = 'Ethereum' AND "height" <= $1 ORDER BY "height" DESC FOR UPDATE
         ) k`,
        [forkHeight],
      );
    }
    if (await hasShares(tx)) {
      await tx.query(
        `UPDATE "deuro_frankencoin_reorg"
         SET "height" = least("height", $1::bigint), "fork_height" = least("fork_height", $2::bigint)
         WHERE "height" > $1::bigint OR "fork_height" > $2::bigint`,
        [knownHeight, forkHeight],
      );
      await tx.query(
        `INSERT INTO "deuro_frankencoin_reorg" ("number", "height", "fork_height")
         SELECT coalesce(max("number"), 0) + 1, $1::bigint, $2::bigint FROM "deuro_frankencoin_reorg"`,
        [knownHeight, forkHeight],
      );
    }
    await removeContractStates(tx, knownHeight);
  });
}

/**
 * Whether this block is at or below a checkpoint that was kept without a proof. A writer that holds its checkpoint asks
 * before it stores anything there: what a node answered at it can be of the replaced chain. No head is that low again,
 * unless a later reorg goes deeper, which lowers `fork_height` with it.
 */
export async function isBelowUnproven(tx: Queryable, height: number): Promise<boolean> {
  const [row] = await tx.query<{ found: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM "deuro_frankencoin_reorg" WHERE "height" < $1::bigint AND "fork_height" >= $1::bigint
     ) AS "found"`,
    [height],
  );
  return row?.found === true;
}

/** The last valid block of a recorded reorg whose account data was not taken back yet; null without one. */
export async function unfinishedReorg(tx: Queryable): Promise<number | null> {
  if (!(await hasShares(tx))) {
    return null;
  }
  const [row] = await tx.query<{ height: string | null }>(
    `SELECT min("fork_height")::text AS "height" FROM "deuro_frankencoin_reorg" WHERE NOT "is_done"`,
  );
  return row?.height == null ? null : Number(row.height);
}

/** The account data is taken back with this transaction. */
export async function finishReorgs(tx: Queryable): Promise<void> {
  await tx.query(`UPDATE "deuro_frankencoin_reorg" SET "is_done" = true WHERE NOT "is_done"`);
}
