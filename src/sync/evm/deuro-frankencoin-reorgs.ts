import type { Queryable, SyncDatabase } from '../database';

/**
 * Whether the migration `1799579400000-DeuroFrankencoinShares` has run: the balances in the state per address and the
 * table of the reorgs come with it. Asked each time, so a running sync service goes on when it runs and when it is taken
 * back. A state that was stored without the balances just before it runs is not known after it and is read again.
 */
export async function hasShares(db: Queryable): Promise<boolean> {
  const [row] = await db.query<{ exists: boolean }>(
    `SELECT to_regclass('"deuro_frankencoin_reorg"') IS NOT NULL AS "exists"`,
  );
  return row?.exists === true;
}

/** Removes the state of the contracts above this block: until it is read again there is none. */
export async function removeContractStates(tx: Queryable, forkHeight: number): Promise<void> {
  for (const table of ['frankencoin_state', 'deuro_savings_state']) {
    await tx.query(`DELETE FROM "${table}" WHERE "height" > $1`, [forkHeight]);
  }
}

/**
 * The first part of a reorg of Ethereum, in a short transaction of its own, before the account data of the network is
 * taken back: everything of `dEUROFrankencoin` above the last valid block is unknown from its commit on, and every open
 * app is told with it (trigger `deuro_frankencoin_reorg_recorded`). It writes no state per address, so it takes as long
 * for 100,000 of them as for one: each row says of itself whether it is known (`stateIsKnown`).
 *
 * The checkpoints go first. That waits for the writes that hold one, whose rows are then taken back with the others, and
 * no later write is of a removed block. The record stays open until the account data is taken back as well
 * (`unfinishedReorg`), so a process that ends in between leaves nothing behind that the next head does not catch up with.
 */
export async function recordReorg(db: Pick<SyncDatabase, 'transaction'>, forkHeight: number): Promise<void> {
  await db.transaction(async (tx) => {
    if (!(await hasShares(tx))) {
      // Then nobody answers these states yet, and the transaction that stores the head does everything.
      return;
    }
    await tx.query(`DELETE FROM "evm_block" WHERE "network_id" = 'Ethereum' AND "height" > $1`, [forkHeight]);
    await tx.query(`UPDATE "deuro_frankencoin_reorg" SET "height" = $1 WHERE "height" > $1`, [forkHeight]);
    await tx.query(
      `INSERT INTO "deuro_frankencoin_reorg" ("number", "height")
       SELECT coalesce(max("number"), 0) + 1, $1 FROM "deuro_frankencoin_reorg"`,
      [forkHeight],
    );
    await removeContractStates(tx, forkHeight);
  });
}

/** The last valid block of a recorded reorg whose account data was not taken back yet; null without one. */
export async function unfinishedReorg(tx: Queryable): Promise<number | null> {
  if (!(await hasShares(tx))) {
    return null;
  }
  const [row] = await tx.query<{ height: string | null }>(
    `SELECT min("height")::text AS "height" FROM "deuro_frankencoin_reorg" WHERE NOT "is_done"`,
  );
  return row?.height == null ? null : Number(row.height);
}

/** The account data is taken back with this transaction. */
export async function finishReorgs(tx: Queryable): Promise<void> {
  await tx.query(`UPDATE "deuro_frankencoin_reorg" SET "is_done" = true WHERE NOT "is_done"`);
}
