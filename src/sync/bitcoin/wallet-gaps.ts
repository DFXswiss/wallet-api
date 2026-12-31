import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT } from '../../bitcoin/bitcoin-limits';
import { isGapFull, topUpXpubWallet } from '../../bitcoin/chain/xpub-wallet';
import type { Queryable, SyncDatabase } from '../database';

/** Marked addresses per read. */
export const GAPS_BATCH = 100;

type Database = Queryable & Pick<SyncDatabase, 'transaction'>;

/**
 * One run of the job `bitcoin.<blockchain>.gaps`: extends the `xpub` wallets whose gap moved, so the scan of a used key
 * goes on window after window until its last addresses are unused, without a request of the wallet. The transaction that
 * brings an address its first transaction marks it (`btc_watched_address.gaps_left`) and wakes the job; the new
 * addresses wake the address job, whose next first transaction wakes this one again. Each added window notifies the
 * account (migration `1799470000000-DeviceAccounts`).
 *
 * Every wallet is extended in a transaction of its own, by the top-up wallet-api runs in a request
 * (`topUpXpubWallet`): the wallets that hold the address, and the `xpub` wallets of an account that holds it in an address
 * wallet or as a private key. A wallet the account's cap of requested addresses stops stays as it is, and the list says so
 * (`address-cap`); it is marked again when requests of the account expire (`BitcoinStore.expireRequested`). The mark goes
 * last and only when it is still the same, so a transaction seen meanwhile is followed by the next run. A wallet that
 * fails keeps the mark; the run goes on with the others and fails at its end.
 *
 * Answers the number of marked addresses it found.
 */
export async function extendWalletGaps(db: Database, blockchain: string, batch = GAPS_BATCH): Promise<number> {
  const failures: unknown[] = [];
  let found = 0;
  let address = '';
  for (;;) {
    const rows = await db.query<{ address: string; mark: string }>(
      `SELECT "address", "gaps_left" AS "mark" FROM "btc_watched_address"
       WHERE "blockchain" = $1 AND "gaps_left" IS NOT NULL AND "address" > $2 ORDER BY "address" LIMIT $3`,
      [blockchain, address, batch],
    );
    if (rows.length === 0) {
      break;
    }
    for (const row of rows) {
      address = row.address;
      const failed = failures.length;
      for (const wallet of await walletsOf(db, blockchain, address)) {
        await extend(db, wallet).catch((error: unknown) => failures.push(error));
      }
      if (failures.length === failed) {
        await db.query(
          `UPDATE "btc_watched_address" SET "gaps_left" = NULL
           WHERE "blockchain" = $1 AND "address" = $2 AND "gaps_left" = $3`,
          [blockchain, address, row.mark],
        );
      }
    }
    found += rows.length;
  }
  if (failures.length > 0) {
    throw new Error(`${failures.length} wallets of ${blockchain} not extended: ${String(failures[0])}`);
  }
  return found;
}

type XpubWallet = { id: string; walletAccountId: string };

/** The `xpub` wallets whose gap a transaction of the address moves. */
function walletsOf(db: Queryable, blockchain: string, address: string): Promise<XpubWallet[]> {
  return db.query<XpubWallet>(
    `SELECT f."wallet_id" AS "id", f."wallet_account_id" AS "walletAccountId" FROM "account_wallet_address" f
     WHERE f."blockchain" = $1 AND f."address" = $2 AND f."chain" IS NOT NULL
     UNION
     SELECT a."id", a."wallet_account_id" FROM "account_wallet_address" f
     JOIN "account_wallet" a ON a."wallet_account_id" = f."wallet_account_id" AND a."blockchain" = f."blockchain"
       AND a."kind" = 'xpub'
     WHERE f."blockchain" = $1 AND f."address" = $2 AND f."chain" IS NULL`,
    [blockchain, address],
  );
}

async function extend(db: Database, wallet: XpubWallet): Promise<void> {
  if (await isGapFull(db, wallet.id)) {
    return;
  }
  await db.transaction((tx) =>
    topUpXpubWallet(
      tx,
      wallet.walletAccountId,
      wallet.id,
      MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
      undefined,
      // Not the backlog of all accounts: a scan that began ends, and the cap of the account bounds it.
      false,
    ),
  );
}
