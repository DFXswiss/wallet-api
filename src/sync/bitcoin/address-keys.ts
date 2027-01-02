import type { BitcoinNetwork } from '../../bitcoin/bitcoin-network';
import { rowsMarked } from '../../bitcoin/chain/address-request';
import {
  AddressChain,
  DESCRIPTOR_SCRIPT_TYPES,
  WalletDescriptor,
  accountKeyId,
  deriveAddress,
  descriptorAccountKey,
  parseWalletDescriptor,
} from '../../bitcoin/chain/wallet-descriptor';
import type { Queryable, SyncDatabase } from '../database';
import { Work, unjudged } from '../woken-job';

/** Addresses per read: about 20 ms of derivation before the other jobs of the process get their turn again. */
export const ADDRESS_KEYS_BATCH = 100;

/** Coins or transactions one statement marks, so a sync of the same address waits for no more than these. */
export const MARK_BATCH = 500;

/**
 * The interval of the jobs `.keys`, `.gaps` and `.releases`: only a safety net (`WokenJob`). A notification wakes them
 * with the commit that leaves them work, and again when a sync that held an address back ends; a run that leaves work
 * open is repeated.
 */
export const WALLET_WORK_INTERVAL_MS = 60_000;

const FIRST_ID = '00000000-0000-0000-0000-000000000000';

type KeylessAddress = { walletId: string; address: string; descriptor: string; chain: AddressChain; index: number };

type KeyedAddress = { walletId: string; address: string; keyId: string; publicKey: string };

type Database = Queryable & Pick<SyncDatabase, 'transaction'>;

/**
 * One run of the job `bitcoin.<blockchain>.keys`: {@link followAddresses}, then {@link fillAddressKeys}. Answers how many
 * addresses it found; `work` reads them, each under the id its notification names: the mark of the address, or the wallet
 * and the address without a key.
 */
export async function syncAddressKeys(db: Database, network: BitcoinNetwork, work: Work = unjudged): Promise<number> {
  const followed = await followAddresses(db, network.blockchain, ADDRESS_KEYS_BATCH, work);
  return followed + (await fillAddressKeys(db, network, ADDRESS_KEYS_BATCH, work));
}

/** The id of a missing key, as the function `wallet_address_follow` and the trigger `wallet_view_address_added` name it. */
const missingKey = ({ walletId, address }: Pick<KeylessAddress, 'walletId' | 'address'>): string =>
  `${walletId}:${address}`;

/** The ids of all work of the job there is, as {@link syncAddressKeys} reads it. */
export async function presentKeyWork(db: Queryable, blockchain: string): Promise<string[]> {
  const rows = await db.query<{ id: string }>(
    `SELECT "wallets_left"::text AS "id" FROM "btc_watched_address"
     WHERE "blockchain" = $1 AND "wallets_left" IS NOT NULL
     UNION ALL SELECT "wallet_id"::text || ':' || "address" FROM "account_wallet_address"
     WHERE "blockchain" = $1 AND "chain" IS NOT NULL AND "public_key" IS NULL`,
    [blockchain],
  );
  return rows.map(({ id }) => id);
}

/**
 * Stores what the accounts see of the addresses more wallets hold than the trigger `wallet_address_synced` writes while
 * the sync holds the row (`btc_watched_address.wallets_left`): every wallet of the address, in the batches of the
 * function `wallet_address_next`, each a transaction of its own. The mark goes last and only when it is still the same,
 * so a sync that wrote the address meanwhile is followed by the next run. The accounts of the wallets each transaction
 * changes are notified with it (the trigger `wallet_view_address_changed`): the event of the sync itself reached them
 * before their copy did. Answers the number of addresses.
 */
export async function followAddresses(
  db: Queryable,
  blockchain: string,
  batch = ADDRESS_KEYS_BATCH,
  work: Work = unjudged,
): Promise<number> {
  let address = '';
  let found = 0;
  for (;;) {
    const rows = await work.read(
      () =>
        db.query<{ address: string; mark: string }>(
          `SELECT "address", "wallets_left" AS "mark" FROM "btc_watched_address"
         WHERE "blockchain" = $1 AND "wallets_left" IS NOT NULL AND "address" > $2 ORDER BY "address" LIMIT $3`,
          [blockchain, address, batch],
        ),
      ({ mark }) => [mark],
    );
    if (rows.length === 0) {
      return found;
    }
    found += rows.length;
    for (const row of rows) {
      let after: string | null = FIRST_ID;
      while (after !== null) {
        const [{ last }]: { last: string | null }[] = await db.query<{ last: string | null }>(
          `SELECT "wallet_address_next"($1, $2, $3) AS "last"`,
          [blockchain, row.address, after],
        );
        after = last;
      }
      await db.query(
        `UPDATE "btc_watched_address" SET "wallets_left" = NULL
         WHERE "blockchain" = $1 AND "address" = $2 AND "wallets_left" = $3`,
        [blockchain, row.address, row.mark],
      );
      work.done([row.mark]);
      address = row.address;
    }
  }
}

/**
 * Adds the public key to the addresses of `xpub` wallets stored without one (`account_wallet_address.public_key`): those
 * derived before the column existed, or by an instance of wallet-api of an earlier image, and those with coins that do
 * not carry the id of their key: stored before the address had one, or by a sync service of an earlier image. wallet-api
 * never derives the missing keys of a payment in its request: until this job has run, a payment of such a wallet is
 * answered 409 `AccountSyncPending`.
 *
 * Each address is written on its own ({@link giveKey}), and no lock is held for longer than one statement of at most
 * {@link MARK_BATCH} rows: requests write the row of the address, and a sync writes its coins.
 *
 * One run reads every such address of the blockchain once, in batches. An address its stored descriptor does not derive
 * at its chain and index keeps no key, and the run fails after it filled the others. The transaction that writes a key
 * notifies the account of the wallet (the trigger `wallet_view_address_changed`): a payment it was refused can go on.
 * Answers the number of addresses.
 */
export async function fillAddressKeys(
  db: Database,
  network: BitcoinNetwork,
  batch = ADDRESS_KEYS_BATCH,
  work: Work = unjudged,
): Promise<number> {
  let after = { walletId: FIRST_ID, address: '' };
  let refused = 0;
  let found = 0;
  for (;;) {
    const rows = await work.read(
      () =>
        db.query<KeylessAddress>(
          `SELECT "wallet_id" AS "walletId", "address", "descriptor", "chain", "derivation_index" AS "index"
         FROM "account_wallet_address"
         WHERE "blockchain" = $1 AND "chain" IS NOT NULL AND "public_key" IS NULL
           AND ("wallet_id", "address") > ($2::uuid, $3::text)
         ORDER BY "wallet_id", "address" LIMIT $4`,
          [network.blockchain, after.walletId, after.address, batch],
        ),
      (row) => [missingKey(row)],
    );
    if (rows.length === 0) {
      break;
    }
    const derived = derivedKeys(network, rows);
    refused += rows.length - derived.length;
    for (const row of derived) {
      if (await giveKey(db, network.blockchain, row)) {
        work.done([missingKey(row)]);
      } else {
        // Another transaction held one of its rows, or wrote it meanwhile. Whether that one ends with a notification or
        // is rolled back without one, the address is tried again.
        work.unfinished();
      }
    }
    found += rows.length;
    after = rows[rows.length - 1];
  }
  work.readAll();
  if (refused > 0) {
    throw new Error(`${refused} wallet addresses of ${network.blockchain} are not derived by their descriptor`);
  }
  return found;
}

/**
 * Gives one address its key: the id of the key to its row, so every sync that starts from now on marks what it writes;
 * then the id to the coins and transactions stored before, in batches; then the note on the row that they all carry it, on
 * which the trigger `wallet_address_synced` stores what the wallet's account sees; last the public key, while the row is
 * held and says so. The note is not written when a sync wrote the address after the marks were checked: the next run looks
 * again. So an address with its public key always has marked coins.
 *
 * The note and the key are transactions of their own, so each writes the wallet's row once: a second write in one
 * transaction checks the wallet (`account_wallet`) as well, and a removal of the wallet, which holds that row and waits
 * for the first write, would wait in a circle with it.
 *
 * It says nothing about who owns the address: which key derives it was stored with the wallet's row already
 * (`account_key_address`, `src/bitcoin/chain/account-key-address.ts`), and proofs read that, never the row it writes here.
 *
 * Answers whether the address has its key now: false when a row was left out because another transaction holds it
 * ({@link markSome}), or a sync wrote the address in between. Its work stays open then.
 */
async function giveKey(db: Database, blockchain: string, row: KeyedAddress): Promise<boolean> {
  const { address, keyId } = row;
  if (!(await markAddress(db, blockchain, address, keyId))) {
    return false;
  }
  return db.transaction(async (tx) => {
    // The row of the address first, as a sync writes it before its trigger writes the wallet's row.
    const [held] = await tx.query<{ marked: boolean }>(
      `SELECT w."key_id" = $3::uuid AND ${rowsMarked('w')} AS "marked" FROM "btc_watched_address" w
       WHERE w."blockchain" = $1 AND w."address" = $2 FOR NO KEY UPDATE`,
      [blockchain, address, keyId],
    );
    if (held && !held.marked) {
      return false;
    }
    await tx.query(`UPDATE "account_wallet_address" SET "public_key" = $3 WHERE "wallet_id" = $1 AND "address" = $2`, [
      row.walletId,
      address,
      row.publicKey,
    ]);
    return true;
  });
}

/**
 * Gives the coins and transactions of one address the id of its key, in the first three steps of {@link giveKey}; false
 * when a sync wrote others meanwhile, and the next run looks again.
 */
export async function markAddress(db: Queryable, blockchain: string, address: string, keyId: string): Promise<boolean> {
  await db.query(
    `UPDATE "btc_watched_address" SET "key_id" = $3
     WHERE "blockchain" = $1 AND "address" = $2 AND "key_id" IS DISTINCT FROM $3::uuid`,
    [blockchain, address, keyId],
  );
  for (const [table, columns] of [
    ['btc_utxo', ['txid', 'vout']],
    ['btc_address_transaction', ['address', 'txid']],
  ] as const) {
    let marked: number;
    do {
      marked = await markSome(db, table, columns, [blockchain, address, keyId, MARK_BATCH]);
    } while (marked === MARK_BATCH);
  }
  const [state] = await db.query<{ syncedAt: string | null; transactions: number; left: boolean }>(
    `SELECT w."synced_at"::text AS "syncedAt",
       (SELECT count(*)::int FROM "btc_address_transaction" x
        WHERE x."blockchain" = $1 AND x."address" = $2) AS "transactions",
       EXISTS (SELECT 1 FROM "btc_utxo" u
               WHERE u."blockchain" = $1 AND u."address" = $2 AND u."key_id" IS DISTINCT FROM $3::uuid)
         OR EXISTS (SELECT 1 FROM "btc_address_transaction" x
                    WHERE x."blockchain" = $1 AND x."address" = $2 AND x."key_id" IS DISTINCT FROM $3::uuid) AS "left"
     FROM "btc_watched_address" w WHERE w."blockchain" = $1 AND w."address" = $2`,
    [blockchain, address, keyId],
  );
  if (state?.left) {
    return false;
  }
  await db.query(
    `UPDATE "btc_watched_address" SET "rows_synced_at" = "synced_at", "rows_key_id" = "key_id", "rows_tx_count" = $4,
       "status" = "status"
     WHERE "blockchain" = $1 AND "address" = $2 AND "key_id" = $3 AND "synced_at" IS NOT DISTINCT FROM $5::timestamptz`,
    [blockchain, address, keyId, state?.transactions ?? 0, state?.syncedAt ?? null],
  );
  return true;
}

/**
 * Marks at most `$4` rows of the address `$2` that do not carry the key `$3`, in a transaction of their own; answers how
 * many. A row a sync is writing at the moment is left out, so the two never wait on each other in a circle; the look after
 * the marks finds it without its key ({@link giveKey}).
 */
async function markSome(
  db: Queryable,
  table: string,
  columns: readonly string[],
  params: readonly unknown[],
): Promise<number> {
  const [{ marked }] = await db.query<{ marked: number }>(
    `WITH "some" AS (
       SELECT ${columns.map((column) => `s."${column}"`).join(', ')} FROM "${table}" s
       WHERE s."blockchain" = $1 AND s."address" = $2 AND s."key_id" IS DISTINCT FROM $3::uuid
       LIMIT $4 FOR UPDATE SKIP LOCKED
     ), "done" AS (
       UPDATE "${table}" t SET "key_id" = $3 FROM "some" s
       WHERE t."blockchain" = $1 AND ${columns.map((column) => `t."${column}" = s."${column}"`).join(' AND ')}
       RETURNING 1)
     SELECT count(*)::int AS "marked" FROM "done"`,
    params,
  );
  return marked;
}

/** The rows of `rows` their descriptor derives, with the id of the account key and the public key (hex). */
function derivedKeys(network: BitcoinNetwork, rows: readonly KeylessAddress[]): KeyedAddress[] {
  const descriptors = new Map<string, ParsedKey | undefined>();
  return rows.flatMap((row) => {
    if (!descriptors.has(row.descriptor)) {
      descriptors.set(row.descriptor, parsed(network, row.descriptor));
    }
    const key = descriptors.get(row.descriptor);
    const derived = key && deriveAddress(key.descriptor, row.chain, row.index);
    return key && derived?.address === row.address
      ? [
          {
            walletId: row.walletId,
            address: row.address,
            keyId: key.id,
            publicKey: Buffer.from(derived.publicKey).toString('hex'),
          },
        ]
      : [];
  });
}

type ParsedKey = { descriptor: WalletDescriptor; id: string };

function parsed(network: BitcoinNetwork, text: string): ParsedKey | undefined {
  try {
    const descriptor = parseWalletDescriptor(text, network, DESCRIPTOR_SCRIPT_TYPES, { anyOrigin: true });
    return { descriptor, id: accountKeyId(descriptor.scriptType, descriptorAccountKey(descriptor)) };
  } catch {
    return undefined;
  }
}
