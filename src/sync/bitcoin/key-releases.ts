import { RELEASE_BATCH, endForeignPrepares, keyAddresses } from '../../bitcoin/chain/device-account';
import type { Queryable, SyncDatabase } from '../database';
import { Work, unjudged } from '../woken-job';

/** Keys per read. */
export const KEYS_BATCH = 100;

/** Before every key id. */
const NO_ID = '00000000-0000-0000-0000-000000000000';

type Database = Queryable & Pick<SyncDatabase, 'transaction'>;

/**
 * One run of the job `bitcoin.<blockchain>.releases`: ends for good what other accounts had prepared from the addresses of
 * a key a proof bound or moved, or whose binding was removed (README, "Hardware wallets"). The transaction of the proof or
 * of the removal leaves one row of work (`key_release_work`, the triggers `key_bound` and `key_unbound` of the migration
 * `1799470000000-DeviceAccounts`) and wakes the job. From that commit on the binding itself blocks these payments
 * (`boundElsewhere`), and after a removal the row of work does (`blockedByRemoval`), so none of them can be submitted
 * however late the job comes; what the job adds is that a payment that names addresses finds their coins free as well,
 * and that their accounts are told.
 *
 * The number of addresses of a key has no bound, so each look at {@link RELEASE_BATCH} of them is a transaction of its
 * own, and no lock of a payment is held for longer. Each look reads the holder and the removals anew
 * (`endForeignPrepares`), because the key may move or be removed meanwhile; both leave work of their own.
 *
 * The rows of a key go last, and only those read here, in a transaction that holds the lock of the key: it reads the
 * addresses once more and looks at those derived since, so nothing a removal blocked is live again without its row. A
 * key that fails keeps them: the run goes on with the others and fails at its end, so it is repeated (`WokenJob`), and
 * looks it did already find nothing any more. Answers the number of keys with work.
 */
export async function releaseBoundKeys(
  db: Database,
  blockchain: string,
  batch = KEYS_BATCH,
  work: Work = unjudged,
): Promise<number> {
  const failures: unknown[] = [];
  let found = 0;
  let after = NO_ID;
  for (;;) {
    const rows = await work.read(
      () =>
        db.query<{ keyId: string; ids: string[] }>(
          `SELECT "key_id" AS "keyId", array_agg("id"::text) AS "ids" FROM "key_release_work"
           WHERE "blockchain" = $1 AND "key_id" > $2 GROUP BY "key_id" ORDER BY "key_id" LIMIT $3`,
          [blockchain, after, batch],
        ),
      ({ ids }) => ids,
    );
    if (rows.length === 0) {
      break;
    }
    for (const { keyId, ids } of rows) {
      after = keyId;
      try {
        await release(db, blockchain, keyId, ids);
        work.done(ids);
      } catch (error) {
        failures.push(error);
      }
    }
    found += rows.length;
  }
  work.readAll();
  if (failures.length > 0) {
    throw new Error(`${failures.length} keys of ${blockchain} not released: ${String(failures[0])}`);
  }
  return found;
}

/** The ids of all work of the job there is, as {@link releaseBoundKeys} reads it. */
export async function presentReleaseWork(db: Queryable, blockchain: string): Promise<string[]> {
  const rows = await db.query<{ id: string }>(
    `SELECT "id"::text AS "id" FROM "key_release_work" WHERE "blockchain" = $1`,
    [blockchain],
  );
  return rows.map(({ id }) => id);
}

async function release(db: Database, blockchain: string, keyId: string, ids: readonly string[]): Promise<void> {
  const key = { blockchain, keyId };
  const addresses = await db.transaction((tx) => keyAddresses(tx, key));
  for (const some of batches(addresses)) {
    await db.transaction((tx) => endForeignPrepares(tx, key, some));
  }
  await db.transaction(async (tx) => {
    const known = new Set(addresses);
    // All at once, not in batches: one statement per transaction ends the payments (`endForeignPrepares`).
    await endForeignPrepares(
      tx,
      key,
      (await keyAddresses(tx, key)).filter((address) => !known.has(address)),
    );
    await tx.query(
      `DELETE FROM "key_release_work" WHERE "blockchain" = $1 AND "key_id" = $2 AND "id" = ANY($3::uuid[])`,
      [blockchain, keyId, ids],
    );
  });
}

function* batches(addresses: readonly string[]): Generator<readonly string[]> {
  for (let start = 0; start < addresses.length; start += RELEASE_BATCH) {
    yield addresses.slice(start, start + RELEASE_BATCH);
  }
}
