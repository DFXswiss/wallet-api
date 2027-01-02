import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT } from '../../bitcoin/bitcoin-limits';
import { capRoomAt } from '../../bitcoin/chain/chain.store';
import { PLANNED, RequestAddresses, isGapFull, notifyAccount, topUpXpubWallet } from '../../bitcoin/chain/xpub-wallet';
import type { Queryable, SyncDatabase } from '../database';
import { Work, unjudged } from '../woken-job';

/** Marked addresses, or wallets, per read. */
export const GAPS_BATCH = 100;

/** Before every id. */
const NO_ID = '00000000-0000-0000-0000-000000000000';

type Database = Queryable & Pick<SyncDatabase, 'transaction'>;

type XpubWallet = { id: string; walletAccountId: string };

/**
 * One run of the job `bitcoin.<blockchain>.gaps`: extends the `xpub` wallets whose gap moved, so the scan of a used key
 * goes on window after window until its last addresses are unused, without a request of the wallet. The transaction that
 * brings an address its first transaction, or takes its last one away (the shorter gap may fit under the cap that stopped
 * the wallet), marks it (`btc_watched_address.gaps_left`) and wakes the job; the new
 * addresses wake the address job, whose next first transaction wakes this one again. Each added window notifies the
 * account (migration `1799470000000-DeviceAccounts`). A transaction that gives a wallet an address or room in another way
 * leaves work for the account (`account_gap_work`, function `wallet_view_extend`), whose wallets this job reads after the
 * commit; the insert of a wallet marks the wallet itself (`account_wallet.extend_at`, `wallet_view_xpub_added`).
 *
 * Every wallet is extended in transactions of its own, each with at most the addresses one request derives (`MOST_DERIVED`),
 * so a request of the account waits for its lock no longer than one of them takes, by the top-up wallet-api runs in a request
 * (`topUpXpubWallet`): the wallets that hold the address, and the `xpub` wallets of every account that sees it, because it
 * asked for it (also for an address wallet or a private key) or its own descriptor derives it. The mark goes last and only when it is still the same, so a change seen meanwhile is
 * followed by the next run. A wallet that fails keeps the mark; the run goes on with the others and fails at its end.
 *
 * A wallet the account's cap of requested addresses stops stays as it is, and the list says so (`address-cap`). What makes
 * room leaves work for its account at once, but for one thing: a request leaves the count with the time alone, 30 days after it was
 * last made, and no transaction happens then. That time is known when the cap stops the wallet, so the wallet keeps it
 * (`capRoomAt`), and the job runs at exactly that time: `plan` gets the milliseconds until the next one of the
 * blockchain, null for none. The time is stored, so a restart loses none.
 *
 * Answers the number of marked addresses, accounts with work and marked wallets it found; `work` reads them, each under the
 * id its notification names: the mark of the address, the rows of the account's work, the wallet that was added. A wallet
 * whose planned time came has none, because no transaction announces it.
 */
export async function extendWalletGaps(
  db: Database,
  blockchain: string,
  batch = GAPS_BATCH,
  plan: (ms: number | null) => void = () => undefined,
  work: Work = unjudged,
): Promise<number> {
  const failures: unknown[] = [];
  const tried = async (wallets: readonly XpubWallet[]): Promise<boolean> => {
    const failed = failures.length;
    for (const wallet of wallets) {
      await extend(db, blockchain, wallet).catch((error: unknown) => failures.push(error));
    }
    return failures.length === failed;
  };
  const [{ now }] = await db.query<{ now: string }>(`SELECT now()::text AS "now"`);
  const found =
    (await followAddressMarks(db, blockchain, batch, tried, work)) +
    (await followAccountWork(db, blockchain, batch, tried, work)) +
    (await followWalletMarks(db, blockchain, now, batch, tried, work));
  work.readAll();
  // Every time after the one this run looked at, also one that came during it.
  const [next] = await db.query<{ ms: number | null }>(
    `SELECT GREATEST(0, ceil(extract(epoch FROM min("extend_at") - clock_timestamp()) * 1000))::float8 AS "ms"
     FROM "account_wallet" WHERE "blockchain" = $1 AND "extend_at" > $2::timestamptz AND "extend_at" < 'infinity'
     HAVING min("extend_at") IS NOT NULL`,
    [blockchain, now],
  );
  plan(next?.ms ?? null);
  if (failures.length > 0) {
    throw new Error(`${failures.length} wallets of ${blockchain} not extended: ${String(failures[0])}`);
  }
  return found;
}

/**
 * The ids of all work of the job there is, as {@link extendWalletGaps} reads it. A wallet whose time was planned is no
 * work a transaction announces.
 */
export async function presentGapWork(db: Queryable, blockchain: string): Promise<string[]> {
  const rows = await db.query<{ id: string }>(
    `SELECT "gaps_left"::text AS "id" FROM "btc_watched_address" WHERE "blockchain" = $1 AND "gaps_left" IS NOT NULL
     UNION ALL SELECT "id"::text FROM "account_gap_work" WHERE "blockchain" = $1
     UNION ALL SELECT "id"::text FROM "account_wallet"
       WHERE "blockchain" = $1 AND "extend_at" <= now() AND NOT ${PLANNED}`,
    [blockchain],
  );
  return rows.map(({ id }) => id);
}

/** Extends these wallets; false when one failed. */
type Tried = (wallets: readonly XpubWallet[]) => Promise<boolean>;

async function followAddressMarks(
  db: Queryable,
  blockchain: string,
  batch: number,
  tried: Tried,
  work: Work,
): Promise<number> {
  let found = 0;
  let address = '';
  for (;;) {
    const rows = await work.read(
      () =>
        db.query<{ address: string; mark: string }>(
          `SELECT "address", "gaps_left" AS "mark" FROM "btc_watched_address"
         WHERE "blockchain" = $1 AND "gaps_left" IS NOT NULL AND "address" > $2 ORDER BY "address" LIMIT $3`,
          [blockchain, address, batch],
        ),
      ({ mark }) => [mark],
    );
    if (rows.length === 0) {
      return found;
    }
    for (const row of rows) {
      address = row.address;
      if (await tried(await walletsOf(db, blockchain, address))) {
        await db.query(
          `UPDATE "btc_watched_address" SET "gaps_left" = NULL
           WHERE "blockchain" = $1 AND "address" = $2 AND "gaps_left" = $3`,
          [blockchain, address, row.mark],
        );
        work.done([row.mark]);
      }
    }
    found += rows.length;
  }
}

/**
 * The accounts a transaction left work for. Their wallets are read after the work, so one registered beside that
 * transaction is among them, or its own mark comes later. Only the rows read here go: one written meanwhile stays.
 */
async function followAccountWork(
  db: Queryable,
  blockchain: string,
  batch: number,
  tried: Tried,
  work: Work,
): Promise<number> {
  let found = 0;
  let after = NO_ID;
  for (;;) {
    const rows = await work.read(
      () =>
        db.query<{ account: string; ids: string[] }>(
          `SELECT "wallet_account_id" AS "account", array_agg("id"::text) AS "ids" FROM "account_gap_work"
         WHERE "blockchain" = $1 AND "wallet_account_id" > $2
         GROUP BY "wallet_account_id" ORDER BY "wallet_account_id" LIMIT $3`,
          [blockchain, after, batch],
        ),
      ({ ids }) => ids,
    );
    if (rows.length === 0) {
      return found;
    }
    for (const { account, ids } of rows) {
      after = account;
      const wallets = await db.query<XpubWallet>(
        `SELECT "id", "wallet_account_id" AS "walletAccountId" FROM "account_wallet"
         WHERE "wallet_account_id" = $1 AND "blockchain" = $2 AND "kind" = 'xpub' ORDER BY "id"`,
        [account, blockchain],
      );
      if (await tried(wallets)) {
        await db.query(
          `DELETE FROM "account_gap_work" WHERE "blockchain" = $1 AND "wallet_account_id" = $2 AND "id" = ANY($3::uuid[])`,
          [blockchain, account, ids],
        );
        work.done(ids);
      }
    }
    found += rows.length;
  }
}

/** The wallets whose time (`extend_at`) has come at `now`. */
async function followWalletMarks(
  db: Queryable,
  blockchain: string,
  now: string,
  batch: number,
  tried: Tried,
  work: Work,
): Promise<number> {
  let found = 0;
  let after = NO_ID;
  for (;;) {
    const rows = await work.read(
      () =>
        db.query<XpubWallet & { mark: string; planned: boolean }>(
          `SELECT "id", "wallet_account_id" AS "walletAccountId", "extend_at"::text AS "mark",
           ${PLANNED} AS "planned" FROM "account_wallet"
         WHERE "blockchain" = $1 AND "extend_at" <= $4::timestamptz AND "id" > $2 ORDER BY "id" LIMIT $3`,
          [blockchain, after, batch, now],
        ),
      ({ id, planned }) => (planned ? [] : [id]),
    );
    if (rows.length === 0) {
      return found;
    }
    for (const row of rows) {
      after = row.id;
      if (await tried([row])) {
        await db.query(
          `UPDATE "account_wallet" SET "extend_at" = NULL WHERE "id" = $1 AND "extend_at" = $2::timestamptz`,
          [row.id, row.mark],
        );
        work.done([row.id]);
      }
    }
    found += rows.length;
  }
}

/**
 * The `xpub` wallets whose gap a transaction of the address moves: those that hold it, and those of the accounts that see
 * it, by the rule of the top-up (`visiblyUsed`). None for an address no account with an `xpub` wallet sees: the trigger
 * `wallet_view_gap_moved` marks it all the same, because it cannot see a wallet that is just being added.
 */
function walletsOf(db: Queryable, blockchain: string, address: string): Promise<XpubWallet[]> {
  return db.query<XpubWallet>(
    `SELECT f."wallet_id" AS "id", f."wallet_account_id" AS "walletAccountId" FROM "account_wallet_address" f
     WHERE f."blockchain" = $1 AND f."address" = $2 AND f."chain" IS NOT NULL
     UNION
     SELECT a."id", a."wallet_account_id" FROM (
       SELECT r."wallet_account_id" FROM "btc_address_request" r WHERE r."blockchain" = $1 AND r."address" = $2
       UNION ALL
       SELECT d."wallet_account_id" FROM "btc_watched_address" w
       JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
       WHERE w."blockchain" = $1 AND w."address" = $2) s
     JOIN "account_wallet" a ON a."wallet_account_id" = s."wallet_account_id" AND a."blockchain" = $1
       AND a."kind" = 'xpub'`,
    [blockchain, address],
  );
}

/**
 * Extends the wallet, one transaction after the other until it lacks no address; one the cap stops keeps what it got
 * before and the time at which to try again. A change that makes room meanwhile leaves work for the account, which the next
 * run follows.
 */
async function extend(db: Database, blockchain: string, wallet: XpubWallet): Promise<void> {
  if (await isGapFull(db, wallet.id)) {
    return;
  }
  for (;;) {
    const request = new RequestAddresses();
    const more = await db.transaction(async (tx) => {
      const added = await topUpXpubWallet(
        tx,
        wallet.walletAccountId,
        wallet.id,
        MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
        request,
        // Not the backlog of all accounts: a scan that began ends, and the cap of the account bounds it.
        false,
      );
      const stopped = added === 'too-many-addresses';
      if (!stopped && request.cut.has(wallet.id)) {
        // Every address of this transaction is stored with the wallet, so the next one derives others.
        return true;
      }
      // An extended wallet has no time left. Only this job writes over the time of a wallet, so nothing newer is lost.
      await tx.query(
        `UPDATE "account_wallet" SET "extend_at" = $2::timestamptz
         WHERE "id" = $1 AND "extend_at" IS DISTINCT FROM $2::timestamptz`,
        [wallet.id, stopped ? await capRoomAt(tx, blockchain, wallet.walletAccountId) : null],
      );
      if (stopped) {
        // The list may have shown it as being read; no address tells the account that it stopped.
        await notifyAccount(tx, wallet.walletAccountId);
      }
      return false;
    });
    if (!more) {
      return;
    }
  }
}
