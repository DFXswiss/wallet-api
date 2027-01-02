import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable, readSnapshot } from '../../database/read-snapshot';
import {
  MAX_REORG_DEPTH_BLOCKS,
  MAX_WAITING_REQUESTS,
  REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
  REQUESTED_ADDRESSES_WINDOW_DAYS,
  WAITING_REQUESTS_WINDOW_HOURS,
} from '../bitcoin-limits';
import { LOCK_ACCOUNT_REQUESTS, requestExpired } from './address-request';
import { DescriptorScriptType, accountKeyId, descriptorScriptType } from './wallet-descriptor';

/**
 * First keys of the advisory locks of the read routes' writes (the second key is a hash of blockchain and account);
 * the one of the address requests is `CHAIN_REQUEST_ADVISORY_LOCK` (./address-request), shared with the sync service.
 */
export const CHAIN_DESCRIPTOR_ADVISORY_LOCK = 481201008;
/** Advisory lock of one account key (chain code and public key) of a blockchain while it is registered. */
export const CHAIN_DESCRIPTOR_KEY_ADVISORY_LOCK = 481201009;

/** `btc_chain_tip`: the tip of the Electrum index and the height of its node. */
export type TipRow = { height: number; hash: string; nodeHeight: number | null; syncedAt: Date };

/** `mempoolHistogram`: the stored top of the mempool fee histogram, unchecked (null or absent: none). */
export type FeeRow = { estimates: Record<string, number>; syncedAt: Date; mempoolHistogram?: unknown };

export type AddressRow = {
  address: string;
  status: 'pending' | 'synced' | 'error';
  confirmedBalance: number;
  unconfirmedBalance: number;
  txCount: number;
};

export type UtxoRow = { txid: string; vout: number; address: string; value: number; blockHeight: number | null };

/** One row per address and transaction, with the transaction's columns. */
export type HistoryRow = {
  txid: string;
  address: string;
  received: number;
  sent: number;
  blockHeight: number | null;
  blockTime: Date | null;
  fee: number | null;
  rawHex: string;
};

export type DescriptorRegistration = {
  id: string;
  walletAccountId: string | null;
  /** The imported seed (`encrypted_secret`) the descriptor belongs to; null for the passkey wallet. */
  importId: string | null;
  /** The stored spelling of the descriptor. */
  descriptor: string;
  scannedAt: Date | null;
};

/**
 * One wallet of a wallet account: the passkey wallet (`importId` null), an imported seed (M-03 part B), or a wallet of
 * `account_wallet` (README, "Wallets": private key, extended public key, addresses; it answers from its fixed
 * addresses), optionally narrowed to the descriptor or the addresses of one script type.
 */
export type WalletSelector = { importId: string | null; scriptType?: DescriptorScriptType };

/** The passkey wallet: the descriptors without an imported seed. */
export const PASSKEY_WALLET: WalletSelector = Object.freeze({ importId: null });

/**
 * SQL: `address` (an SQL expression) is a fixed address of a wallet of the account `$2` on the blockchain `$1`
 * (`account_wallet_address`, README "Wallets"). The account's request of such an address is kept while the wallet holds
 * it: it never expires, never starts again, and never counts as fresh, like the address of a descriptor. The
 * subquery's alias (`own_fixed`) is used nowhere else.
 */
const ownWalletAddress = (address: string) => `EXISTS (
  SELECT 1 FROM "account_wallet_address" own_fixed
  WHERE own_fixed."blockchain" = $1 AND own_fixed."wallet_account_id" = $2 AND own_fixed."address" = ${address})`;

/**
 * SQL: `address` (an SQL expression) is an address of a bound device account of the account `$2` on the blockchain `$1`
 * (`account_wallet_binding`). Like the address of a registered descriptor it does not count toward the account's cap of
 * requested addresses. The subquery's aliases (`own_bound`, `own_binding`) are used nowhere else.
 */
const ownBoundAddress = (address: string) => `EXISTS (
  SELECT 1 FROM "account_wallet_address" own_bound
  JOIN "account_wallet_binding" own_binding ON own_binding."wallet_id" = own_bound."wallet_id"
  WHERE own_bound."blockchain" = $1 AND own_bound."wallet_account_id" = $2 AND own_bound."address" = ${address})`;

/**
 * The LIKE pattern of the DFX Ultra descriptors (`wsh(sortedmulti(2,...))`, `src/bitcoin/ultra/`). They are wallets of
 * their own: the selectors of the single-key wallets (passkey wallet, imported seeds) never include them.
 */
export const MULTISIG_DESCRIPTOR_PREFIX = 'wsh(%';

/** The LIKE pattern of the stored descriptors of a script type; every descriptor without one. */
function descriptorPrefix(scriptType: DescriptorScriptType | undefined): string {
  switch (scriptType) {
    case 'wpkh':
      return 'wpkh(%';
    case 'tr':
      return 'tr(%';
    case 'sh-wpkh':
      return 'sh(wpkh(%';
    case 'pkh':
      return 'pkh(%';
    default:
      return '%';
  }
}

const number = (value: unknown): number => Number(value);
const nullableNumber = (value: unknown): number | null => (value === null ? null : Number(value));

/**
 * The answer of a request for one address; `fresh` when the account had no current request of it before (it counts
 * toward the cap), `visible` once the sync service synced the address after the account's first request of it (or it
 * is an address of the account's own descriptor). An address that is not visible is answered `pending`.
 */
export type RequestedAddress = { address: string; status: AddressRow['status']; fresh: boolean; visible: boolean };

/**
 * SQL: the watched address row `watched` (an alias of `btc_watched_address`) has no owner (`btc_address_owner`) other
 * than the wallet account `$2`. An owner submitted a transaction validly signed by the address key, a descriptor proves
 * nothing: a descriptor of one account may still be linked to an address another account owns (when the owner's signed
 * submit came after the link), and that address is not the descriptor account's. The subquery's own alias (`own_owner`)
 * is used nowhere else, so it never shadows a table of the caller.
 */
export const notOwnedByOther = (watched: string) => `NOT EXISTS (
  SELECT 1 FROM "btc_address_owner" own_owner
  WHERE own_owner."blockchain" = ${watched}."blockchain" AND own_owner."address" = ${watched}."address"
    AND own_owner."wallet_account_id" <> $2)`;

/**
 * SQL: `address` (a column of the caller) is an address of the account's own registered descriptors, derived by the
 * sync service, that no other account owns; `$1` is the blockchain, `$2` the wallet account. The subquery's aliases
 * (`own_watched`, `own_descriptor`) are used nowhere else: the caller's `w."address"` must not resolve to a table of the
 * subquery, or the condition would compare the address with itself and hold for every address once the account has
 * one descriptor address.
 */
const ownDescriptorAddress = (address: string) => `EXISTS (
  SELECT 1 FROM "btc_watched_address" own_watched
  JOIN "btc_wallet_descriptor" own_descriptor ON own_descriptor."id" = own_watched."descriptor_id"
  WHERE own_watched."blockchain" = $1 AND own_watched."address" = ${address}
    AND own_descriptor."wallet_account_id" = $2 AND ${notOwnedByOther('own_watched')})`;

/**
 * SQL: `r` is a current request of the account (`days` names the parameter of the window), or the kept request of a
 * fixed address of one of its wallets ({@link ownWalletAddress}).
 */
const current = (days: string) => `r."blockchain" = $1 AND r."wallet_account_id" = $2
  AND (r."last_requested_at" > now() - make_interval(days => ${days}::int) OR ${ownWalletAddress('r."address"')})`;

/**
 * When the account's count of requested addresses falls next, as text of a `timestamptz`: the first of its counted
 * requests leaves the count `REQUESTED_ADDRESSES_WINDOW_DAYS` after its last request, whether or not its row is deleted
 * then ({@link requestExpired} keeps one with activity for longer). `infinity` when only addresses of its wallets count,
 * which do not leave by time.
 */
export async function capRoomAt(runner: Queryable, blockchain: string, walletAccountId: string): Promise<string> {
  const [row]: { at: string }[] = await runner.query(
    `SELECT COALESCE(min(r."last_requested_at") + make_interval(days => $3::int), 'infinity')::text AS "at"
     FROM "btc_address_request" r
     WHERE ${current('$3')} AND NOT ${ownWalletAddress('r."address"')} AND NOT ${ownDescriptorAddress('r."address"')}`,
    [blockchain, walletAccountId, REQUESTED_ADDRESSES_WINDOW_DAYS],
  );
  return row.at;
}

/**
 * SQL: one row per request `r` of the blockchain `$1` that waits for its first sync, made within the last `$3` hours.
 * The address of each request is looked up on its own (`LATERAL` with `LIMIT 1`; the primary key makes it one row): as
 * a plain join Postgres reads the whole of `btc_watched_address` once it is large, for a few requests of one day. The
 * lookups use the hash index on the address (migration `1799480000000-WatchedAddressLookup`).
 */
const WAITING_REQUESTS = `SELECT 1 FROM "btc_address_request" r
  CROSS JOIN LATERAL (
    SELECT watched."synced_at" FROM "btc_watched_address" watched
    WHERE watched."blockchain" = r."blockchain" AND watched."address" = r."address" LIMIT 1
  ) w
  WHERE r."blockchain" = $1 AND r."first_requested_at" > now() - make_interval(hours => $3::int)
    AND NOT COALESCE(w."synced_at" >= r."first_requested_at", false)`;

/**
 * The addresses of `addresses` that would be new requests of the account in {@link requestWatchedAddresses}: no
 * current request of the account and no address of its own descriptor. Read only; `POST wallets/xpub/candidates` uses
 * it to charge a write, on top of its read, only to a call that adds requests.
 */
export async function newAddressRequests(
  runner: Queryable,
  blockchain: string,
  walletAccountId: string,
  addresses: readonly string[],
): Promise<{ address: string }[]> {
  return runner.query(
    `SELECT a."address" FROM unnest($3::text[]) AS a("address")
     WHERE NOT ${ownDescriptorAddress('a."address"')}
       AND NOT EXISTS (SELECT 1 FROM "btc_address_request" r WHERE ${current('$4')} AND r."address" = a."address")`,
    [blockchain, walletAccountId, addresses, REQUESTED_ADDRESSES_WINDOW_DAYS],
  );
}

/**
 * Asks the sync service to watch the addresses, inside the caller's transaction: a new address is added as `pending`
 * for the wallet account, a known one is marked requested again; answers the status of each. Answers `undefined` and
 * writes nothing when the account's new requests would take it over `cap` addresses of the blockchain requested within
 * the last `REQUESTED_ADDRESSES_WINDOW_DAYS` (counted from the last request). The count is the account's own
 * (`btc_address_request`): every address it asks for counts, whether or not another account or a descriptor has it
 * watched already; only the addresses of its own registered descriptors and of its bound device accounts do not count.
 * With `cap` null (the addresses of a bound device account) neither this cap nor the next one applies. It also answers `undefined` and
 * writes nothing when the new requests would take the requests of all accounts waiting for their first sync over
 * `MAX_WAITING_REQUESTS` and one of them is the account's; that count reads requests and sync times only, never an
 * owner (`btc_address_owner`). So, for an address no descriptor of the account derives, neither the refusal nor the
 * status that `account` and `balance-history` answer tells whether someone else watches it (prepare answers an address
 * another account owns like one that is not synced yet, see `BitcoinSendStore.foreignAddresses`, so its first answer
 * does not tell; after one sync pass it does). An address of the account's own descriptor is visible at once unless
 * another account owns it, so for such an address all of them tell at once (README, `POST prepare`, "What remains").
 * Otherwise an address is answered `pending`, whatever its row holds, until the sync service synced it after the account's first request of it (`synced_at` of the address not before
 * `first_requested_at` of the account's request; the sync service syncs every address with a newer request again).
 * A watched and an unwatched address thereby both need one pass of the sync service before they answer. A renewed
 * request keeps its first request time while it has not expired ({@link requestExpired}), so a returning wallet sees
 * its addresses at once; an expired one starts again, also when someone else kept the address watched. The count runs
 * under a lock of the account, and the rows are written in one table order and in address order, so overlapping
 * requests and the sync service's expiry cannot deadlock. `account`, `balance-history`, and `prepare` share it. With
 * `backlog` false (a scan the sync service drives itself, one window per used one) only `cap` applies. The first request
 * of an address wakes the address job of the sync service with its commit (the trigger `address_requested`).
 *
 * The count below is the one definition of what counts toward `cap`. Every change of the database that can lower it leaves
 * work for the wallets the cap stopped, by triggers on the tables it reads (migration `1799470000000-DeviceAccounts`,
 * "Events"): a condition added here needs its trigger there.
 */
export async function requestWatchedAddresses(
  runner: Queryable,
  blockchain: string,
  walletAccountId: string,
  addresses: readonly string[],
  cap: number | null,
  backlog = true,
): Promise<RequestedAddress[] | undefined> {
  const sorted = [...addresses].sort();
  await runner.query(LOCK_ACCOUNT_REQUESTS, [blockchain, walletAccountId]);
  const fresh = await newAddressRequests(runner, blockchain, walletAccountId, sorted);
  if (fresh.length > 0 && cap !== null) {
    const [counts] = await runner.query(
      `SELECT count(*) AS "requested" FROM "btc_address_request" r
       WHERE ${current('$3')} AND NOT ${ownDescriptorAddress('r."address"')} AND NOT ${ownBoundAddress('r."address"')}`,
      [blockchain, walletAccountId, REQUESTED_ADDRESSES_WINDOW_DAYS],
    );
    if (number(counts.requested) + fresh.length > cap) {
      return undefined;
    }
    // The backlog of first syncs of all accounts (`MAX_WAITING_REQUESTS`); an account with nothing waiting is not
    // refused, so a flood of other accounts cannot lock it out. A request waits while its address was not synced after
    // it (the rule of the answers), within the window: never by the current state of the address's row (in error, for
    // example), which another account's watch could decide. The requests of all accounts are read only when one of the
    // account's own waits, and counted up to the cap: at least one new request comes on top, so more change nothing.
    const [row] = backlog
      ? await runner.query(
          `SELECT CASE WHEN EXISTS (${WAITING_REQUESTS} AND r."wallet_account_id" = $2)
             THEN (SELECT count(*) FROM (${WAITING_REQUESTS} LIMIT $4) AS "bounded") ELSE 0 END AS "waiting"`,
          [blockchain, walletAccountId, WAITING_REQUESTS_WINDOW_HOURS, MAX_WAITING_REQUESTS],
        )
      : [{ waiting: 0 }];
    const waiting = number(row.waiting);
    if (waiting > 0 && waiting + fresh.length > MAX_WAITING_REQUESTS) {
      return undefined;
    }
  }
  // `btc_watched_address` first, then `btc_address_request`, each in address order: the order of the sync service's
  // expiry (`BitcoinStore.expireRequested`, which deletes watch rows, then requests), so the two never wait on each
  // other in a circle. A request claims no address (`btc_address_owner`): only a submit with valid signatures does, for
  // the addresses of its inputs (`SpendTransaction.claimOwnership`). The time of a request is the start of its transaction
  // (`now()`), which may have waited for the lock behind one that began later: neither statement takes the last request
  // back, because the job `.gaps` has planned the end of it (`capRoomAt`).
  await runner.query(
    `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "first_requested_at",
       "last_requested_at")
     SELECT $1, address, $2, now(), now() FROM unnest($3::text[]) AS address ORDER BY address
     ON CONFLICT ("blockchain", "address") DO UPDATE
       SET "last_requested_at" = GREATEST("btc_watched_address"."last_requested_at", now())`,
    [blockchain, walletAccountId, sorted],
  );
  // A request that expired (by its own last request: `REQUESTED_ADDRESSES_WINDOW_DAYS`, or
  // `REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS` for an address with activity) starts again as a first request, whether or
  // not the address stayed watched for someone else.
  await runner.query(
    `INSERT INTO "btc_address_request" AS r ("blockchain", "wallet_account_id", "address", "first_requested_at",
       "last_requested_at")
     SELECT $1, $2, a."address", now(), now() FROM unnest($3::text[]) AS a("address")
     WHERE NOT ${ownDescriptorAddress('a."address"')}
     ORDER BY a."address"
     ON CONFLICT ("blockchain", "wallet_account_id", "address") DO UPDATE
       SET "last_requested_at" = GREATEST(r."last_requested_at", now()), "first_requested_at" = CASE WHEN ${requestExpired('r', '$4', '$5')} AND NOT ${ownWalletAddress('r."address"')}
         THEN now() ELSE r."first_requested_at" END`,
    [blockchain, walletAccountId, sorted, REQUESTED_ADDRESSES_WINDOW_DAYS, REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS],
  );
  const rows: { address: string; status: AddressRow['status']; visible: boolean }[] = await runner.query(
    `SELECT w."address", w."status",
       (${ownDescriptorAddress('w."address"')} OR COALESCE(w."synced_at" >= r."first_requested_at", false)) AS "visible"
     FROM "btc_watched_address" w
     LEFT JOIN "btc_address_request" r
       ON r."blockchain" = w."blockchain" AND r."wallet_account_id" = $2 AND r."address" = w."address"
     WHERE w."blockchain" = $1 AND w."address" = ANY($3::text[])
     ORDER BY w."address"`,
    [blockchain, walletAccountId, sorted],
  );
  const isFresh = new Set(fresh.map((row) => row.address));
  return rows.map((row) => ({
    address: row.address,
    status: row.visible ? row.status : 'pending',
    fresh: isFresh.has(row.address),
    visible: row.visible,
  }));
}

/** The wallet's net change through one confirmed transaction; `time` is its block time, null while it is unknown. */
export type ConfirmedNetRow = { txid: string; time: number | null; net: number };

/** An `xpub` wallet of the account; `keyId` is the id its addresses, coins and transactions carry (`accountKeyId`). */
export type XpubWallet = { id: string; blockchain: string; scriptType: DescriptorScriptType; keyId: string };

/**
 * What the account view and the balance history read of the addresses of one wallet, on one snapshot: the addresses in
 * the order of the answer, the rows of those the account sees, and the reads over these.
 */
export type WalletReads = {
  addresses: readonly string[];
  rows: AddressRow[];
  utxos(): Promise<UtxoRow[]>;
  /** The rows of (at least) the newest `limit` transactions. */
  history(limit: number): Promise<HistoryRow[]>;
  /** The net change of the addresses together by block time; `time` null for transactions whose time is unknown. */
  confirmedNets(): Promise<Pick<ConfirmedNetRow, 'time' | 'net'>[]>;
};

/**
 * SQL: the row `f` of `account_wallet_address` holds what the account sees of the address, and its coins and transactions
 * carry the id of the key; the other rows are the ones of `IDX_account_wallet_address_waiting`, or refused.
 */
const readByKey = (f: string) => `(${f}."sync_state" = 'synced' AND ${f}."public_key" IS NOT NULL)`;

/** SQL: `address` (a column of the caller) is one of wallet `$3` read by its key; one primary-key lookup (`LIMIT`). */
const ofWallet = (address: string) => `CROSS JOIN LATERAL (
  SELECT 1 FROM "account_wallet_address" f WHERE f."wallet_id" = $3 AND f."address" = ${address} AND ${readByKey('f')}
  LIMIT 1) own_address`;

const utxoRow = (row: Record<string, unknown>): UtxoRow => ({
  txid: row.txid as string,
  vout: row.vout as number,
  address: row.address as string,
  value: number(row.value),
  blockHeight: row.block_height as number | null,
});

const historyRow = (row: Record<string, unknown>): HistoryRow => ({
  txid: row.txid as string,
  address: row.address as string,
  received: number(row.received),
  sent: number(row.sent),
  blockHeight: row.block_height as number | null,
  blockTime: row.block_time as Date | null,
  fee: nullableNumber(row.fee),
  rawHex: row.raw_hex as string,
});

const netRow = (row: Record<string, unknown>): ConfirmedNetRow => ({
  txid: row.txid as string,
  time: nullableNumber(row.time),
  net: number(row.net),
});

/**
 * SQL: no queued or broadcast outgoing transaction spends the output `u` (step 6): its input is reserved until the chain
 * sync shows the spend.
 */
const NOT_OUTGOING = `NOT EXISTS (
  SELECT 1 FROM "btc_outgoing_transaction" o, jsonb_array_elements(o."inputs") i
  WHERE o."blockchain" = u."blockchain" AND o."status" IN ('queued', 'broadcast')
    AND i->>'txid' = u."txid" AND (i->>'vout')::int = u."vout")`;

/**
 * The reads (and the request writes) of the Bitcoin routes on the tables the sync service fills
 * (docs/sync-migration-plan.md, 2.3). It reaches nothing but the database of wallet-api. Built on the DataSource for
 * the routes, or on the query runner of a read snapshot (`readSnapshot`).
 */
@Injectable()
export class ChainStore {
  constructor(@Inject(DataSource) private readonly db: Queryable) {}

  /** The DataSource for writes in a transaction and for snapshots; a store on a snapshot has none. */
  dataSource(): DataSource {
    return this.db as DataSource;
  }

  async tip(blockchain: string): Promise<TipRow | undefined> {
    const [row] = await this.db.query(
      `SELECT "height", "hash", "node_height", "synced_at" FROM "btc_chain_tip" WHERE "blockchain" = $1`,
      [blockchain],
    );
    return row
      ? { height: row.height, hash: row.hash, nodeHeight: row.node_height, syncedAt: row.synced_at }
      : undefined;
  }

  async fees(blockchain: string): Promise<FeeRow | undefined> {
    const [row] = await this.db.query(
      `SELECT "estimates", "mempool_histogram", "synced_at" FROM "btc_fee_estimate" WHERE "blockchain" = $1`,
      [blockchain],
    );
    return row
      ? { estimates: row.estimates, syncedAt: row.synced_at, mempoolHistogram: row.mempool_histogram }
      : undefined;
  }

  /** Runs `read` on one read-only snapshot of the database, with a store on that snapshot. */
  snapshot<T>(read: (store: ChainStore, db: Queryable) => Promise<T>): Promise<T> {
    return readSnapshot(this.dataSource(), (db) => read(new ChainStore(db), db));
  }

  /**
   * Asks the sync service to watch the addresses: a new one is added as `pending` for the wallet account; a known one is
   * marked requested again. Answers the addresses the sync service has not synced since the account first asked for
   * them (answered as not synced yet whatever their rows hold), or `undefined` and writes nothing when the new requests would take the wallet
   * account over `cap` requested addresses of the blockchain or beyond the waiting-request cap (`MAX_WAITING_REQUESTS`;
   * see `requestWatchedAddresses`). The only write of the account and balance-history routes.
   * The rows are written in address order, so two requests with the same addresses never wait on each other in a
   * circle.
   */
  async requestAddresses(
    blockchain: string,
    walletAccountId: string,
    addresses: readonly string[],
    cap: number,
  ): Promise<Set<string> | undefined> {
    const rows = await this.dataSource().transaction((manager) =>
      requestWatchedAddresses(manager, blockchain, walletAccountId, addresses, cap),
    );
    return rows && new Set(rows.filter((row) => !row.visible).map((row) => row.address));
  }

  /**
   * The addresses of `addresses` the wallet account sees as used, read without writing: an address of its own
   * descriptor, or one it requested (a request that has not expired) that the sync service synced after that request
   * (the visibility rule of `requestWatchedAddresses`), with at least one transaction. Another account's request of an
   * address tells nothing, so the receive scan cannot learn whether someone else uses an address.
   */
  async visibleUsed(blockchain: string, walletAccountId: string, addresses: readonly string[]): Promise<Set<string>> {
    const rows: { address: string }[] = await this.db.query(
      `SELECT w."address" FROM "btc_watched_address" w
       LEFT JOIN "btc_address_request" r
         ON r."blockchain" = w."blockchain" AND r."wallet_account_id" = $2 AND r."address" = w."address"
       WHERE w."blockchain" = $1 AND w."address" = ANY($3::text[])
         AND (${ownDescriptorAddress('w."address"')}
              OR (r."address" IS NOT NULL AND NOT ${requestExpired('r', '$4', '$5')}
                  AND w."synced_at" >= r."first_requested_at"))
         AND EXISTS (SELECT 1 FROM "btc_address_transaction" a
                     WHERE a."blockchain" = w."blockchain" AND a."address" = w."address")`,
      [blockchain, walletAccountId, addresses, REQUESTED_ADDRESSES_WINDOW_DAYS, REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS],
    );
    return new Set(rows.map((row) => row.address));
  }

  /**
   * The addresses of the wallet account's registered descriptors of one wallet, in derivation order: the passkey
   * wallet's (`importId` null) or one imported seed's, optionally of one script type only. Coins of different seeds are
   * never answered together (M-03 part B). Without the addresses another account owns (see
   * {@link notOwnedByOther}).
   */
  async descriptorAddresses(blockchain: string, walletAccountId: string, wallet: WalletSelector): Promise<string[]> {
    const rows = await this.db.query(
      `SELECT w."address" FROM "btc_watched_address" w
       JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
       WHERE d."blockchain" = $1 AND d."wallet_account_id" = $2
         AND d."encrypted_secret_id" IS NOT DISTINCT FROM $3::uuid AND d."descriptor" LIKE $4
         AND d."descriptor" NOT LIKE '${MULTISIG_DESCRIPTOR_PREFIX}'
         AND ${notOwnedByOther('w')}
       ORDER BY w."chain", w."derivation_index"`,
      [blockchain, walletAccountId, wallet.importId, descriptorPrefix(wallet.scriptType)],
    );
    return rows.map((row: { address: string }) => row.address);
  }

  /** The registered descriptors of one wallet of the account (see {@link descriptorAddresses}). */
  async countDescriptors(blockchain: string, walletAccountId: string, wallet: WalletSelector): Promise<number> {
    const [row] = await this.db.query(
      `SELECT count(*) AS "count" FROM "btc_wallet_descriptor"
       WHERE "blockchain" = $1 AND "wallet_account_id" = $2
         AND "encrypted_secret_id" IS NOT DISTINCT FROM $3::uuid AND "descriptor" LIKE $4
         AND "descriptor" NOT LIKE '${MULTISIG_DESCRIPTOR_PREFIX}'`,
      [blockchain, walletAccountId, wallet.importId, descriptorPrefix(wallet.scriptType)],
    );
    return number(row.count);
  }

  /**
   * The fixed addresses of the selected wallet of the blockchain when it is a wallet of `account_wallet` of the account
   * (an address, private-key, or `xpub` wallet, README "Wallets"), the derived ones of an `xpub` wallet in derivation
   * order, narrowed to one script type when the selector names one; an address of a private-key wallet that an own
   * descriptor of the account derives belongs to that descriptor's wallet, as it spends there, and is left out;
   * `undefined` for every other wallet (an imported
   * seed, or an id that is no wallet of the account), whose addresses come from descriptors.
   */
  async fixedAddresses(
    blockchain: string,
    walletAccountId: string,
    wallet: WalletSelector & { importId: string },
  ): Promise<string[] | undefined> {
    const rows: { address: string | null }[] = await this.db.query(
      `SELECT f."address" FROM "account_wallet" aw
       LEFT JOIN "account_wallet_address" f
         ON f."wallet_id" = aw."id" AND f."blockchain" = $1 AND ($4::text IS NULL OR f."script_type" = $4::text)
           AND NOT (aw."kind" = 'private-key' AND EXISTS (
             SELECT 1 FROM "btc_watched_address" ow JOIN "btc_wallet_descriptor" od ON od."id" = ow."descriptor_id"
             WHERE ow."blockchain" = f."blockchain" AND ow."address" = f."address"
               AND od."wallet_account_id" = aw."wallet_account_id"))
       WHERE aw."id" = $3::uuid AND aw."wallet_account_id" = $2
       ORDER BY f."chain" NULLS FIRST, f."derivation_index", f."address"`,
      [blockchain, walletAccountId, wallet.importId, wallet.scriptType ?? null],
    );
    return rows.length === 0 ? undefined : rows.flatMap((row) => (row.address === null ? [] : [row.address]));
  }

  async addresses(blockchain: string, addresses: readonly string[]): Promise<AddressRow[]> {
    const rows = await this.db.query(
      `SELECT w."address", w."status", w."confirmed_balance", w."unconfirmed_balance",
         (SELECT count(*) FROM "btc_address_transaction" a
          WHERE a."blockchain" = w."blockchain" AND a."address" = w."address") AS "tx_count"
       FROM "btc_watched_address" w WHERE w."blockchain" = $1 AND w."address" = ANY($2::text[])`,
      [blockchain, addresses],
    );
    return rows.map((row: Record<string, unknown>) => ({
      address: row.address as string,
      status: row.status as AddressRow['status'],
      confirmedBalance: number(row.confirmed_balance),
      unconfirmedBalance: number(row.unconfirmed_balance),
      txCount: number(row.tx_count),
    }));
  }

  /**
   * Unspent outputs. An output a mempool transaction spends already is left out, and so is an input of a queued or
   * broadcast outgoing transaction (step 6) until the chain sync shows its spend: it is reserved and cannot be spent.
   */
  async utxos(blockchain: string, addresses: readonly string[]): Promise<UtxoRow[]> {
    const rows = await this.db.query(
      `SELECT u."txid", u."vout", u."address", u."value", u."block_height" FROM "btc_utxo" u
       WHERE u."blockchain" = $1 AND u."address" = ANY($2::text[]) AND u."spent_by_txid" IS NULL
         AND ${NOT_OUTGOING}`,
      [blockchain, addresses],
    );
    return rows.map(utxoRow);
  }

  /**
   * The rows of the newest `limit` transactions of the addresses, in the order of the account view (unconfirmed
   * first, then by height, newest first, then by txid); older transactions are not read.
   */
  async history(blockchain: string, addresses: readonly string[], limit: number): Promise<HistoryRow[]> {
    const rows = await this.db.query(
      `WITH "newest" AS (
         SELECT a."txid" FROM "btc_address_transaction" a
         JOIN "btc_transaction" t ON t."blockchain" = a."blockchain" AND t."txid" = a."txid"
         WHERE a."blockchain" = $1 AND a."address" = ANY($2::text[])
         GROUP BY a."txid"
         ORDER BY (max(t."block_height") IS NOT NULL), max(t."block_height") DESC, a."txid"
         LIMIT $3
       )
       SELECT a."txid", a."address", a."received", a."sent", t."block_height", t."block_time", t."fee", t."raw_hex"
       FROM "btc_address_transaction" a
       JOIN "btc_transaction" t ON t."blockchain" = a."blockchain" AND t."txid" = a."txid"
       WHERE a."blockchain" = $1 AND a."address" = ANY($2::text[]) AND a."txid" IN (SELECT "txid" FROM "newest")
       ORDER BY (t."block_height" IS NOT NULL), t."block_height" DESC, a."txid", a."address"`,
      [blockchain, addresses, limit],
    );
    return rows.map(historyRow);
  }

  /**
   * The net change of the given addresses together per confirmed transaction: a transaction between two of them counts
   * once, with the fee as its change.
   */
  async confirmedNets(blockchain: string, addresses: readonly string[]): Promise<ConfirmedNetRow[]> {
    const rows = await this.db.query(
      `SELECT "txid", sum("received" - "sent") AS "net", min(extract(epoch FROM "block_time"))::bigint AS "time"
       FROM "btc_address_transaction"
       WHERE "blockchain" = $1 AND "address" = ANY($2::text[]) AND "block_height" IS NOT NULL
       GROUP BY "txid"`,
      [blockchain, addresses],
    );
    return rows.map(netRow);
  }

  /** The `xpub` wallet of the account with that id, or undefined (also for a wallet of another kind). */
  async xpubWallet(walletAccountId: string, id: string): Promise<XpubWallet | undefined> {
    const [row]: { blockchain: string; descriptor: string; accountKey: string }[] = await this.db.query(
      `SELECT "blockchain", "descriptor", "account_key" AS "accountKey" FROM "account_wallet"
       WHERE "id" = $1 AND "wallet_account_id" = $2 AND "kind" = 'xpub'`,
      [id, walletAccountId],
    );
    if (!row) {
      return undefined;
    }
    // The descriptor was checked when the wallet was stored.
    const scriptType = descriptorScriptType(row.descriptor) as DescriptorScriptType;
    return { id, blockchain: row.blockchain, scriptType, keyId: accountKeyId(scriptType, row.accountKey) };
  }

  /**
   * The reads over `addresses`; an address of `fresh` was not synced since the account first asked for it and is answered
   * as not synced, whatever its rows hold.
   */
  async addressReads(
    blockchain: string,
    addresses: readonly string[],
    fresh: ReadonlySet<string>,
  ): Promise<WalletReads> {
    const read = addresses.filter((address) => !fresh.has(address));
    return {
      addresses,
      rows: await this.addresses(blockchain, read),
      utxos: () => this.utxos(blockchain, read),
      history: (limit) => this.history(blockchain, read, limit),
      confirmedNets: () => this.confirmedNets(blockchain, read),
    };
  }

  /**
   * The reads over the addresses of an `xpub` wallet, whose number has no bound once it is a device account. What the
   * account sees of an address is stored with it, and its coins and transactions are read by the id of the key, each from
   * one index, so nothing is looked up per address. Only the few addresses that wait for a sync or for their key, and
   * those the sync service refused, are read as given ones are, with what the account may see of them
   * (`requestWatchedAddresses`); so are those a sync wrote while the job `.keys` has not stored it with every wallet yet
   * (`wallets_left`): the balance stored with this one may be older than the coins. Their requests are not renewed: they
   * do not expire while the wallet exists.
   */
  async xpubReads(walletAccountId: string, wallet: XpubWallet): Promise<WalletReads> {
    const { blockchain } = wallet;
    const stored: (Record<string, unknown> & { address: string; byKey: boolean; late: boolean })[] =
      await this.db.query(
        `SELECT f."address", ${readByKey('f')} AND w."address" IS NULL AS "byKey", w."address" IS NOT NULL AS "late",
           f."confirmed_balance", f."unconfirmed_balance", f."tx_count"
         FROM "account_wallet_address" f
         LEFT JOIN "btc_watched_address" w
           ON w."blockchain" = f."blockchain" AND w."address" = f."address" AND w."wallets_left" IS NOT NULL
         WHERE f."wallet_id" = $1 ORDER BY f."chain", f."derivation_index"`,
        [wallet.id],
      );
    const late = stored.filter((row) => row.late).map((row) => row.address);
    const others = stored.filter((row) => !row.byKey).map((row) => row.address);
    const waiting: { address: string }[] =
      others.length === 0
        ? []
        : await this.db.query(
            `SELECT w."address" FROM "btc_watched_address" w
             JOIN "btc_address_request" r
               ON r."blockchain" = w."blockchain" AND r."wallet_account_id" = $2 AND r."address" = w."address"
             WHERE w."blockchain" = $1 AND w."address" = ANY($3::text[]) AND w."synced_at" >= r."first_requested_at"`,
            [blockchain, walletAccountId, others],
          );
    const seen = waiting.map((row) => row.address);
    const also = <T>(read: () => Promise<T[]>): Promise<T[]> => (seen.length === 0 ? Promise.resolve([]) : read());
    const rows = stored
      .filter((row) => row.byKey)
      .map((row) => ({
        address: row.address,
        status: 'synced' as const,
        confirmedBalance: number(row.confirmed_balance),
        unconfirmedBalance: number(row.unconfirmed_balance),
        txCount: number(row.tx_count),
      }));
    const key = [blockchain, wallet.keyId, wallet.id, late];
    const byKey = new Set(rows.map((row) => row.address));
    return {
      addresses: stored.map((row) => row.address),
      rows: [...rows, ...(await also(() => this.addresses(blockchain, seen)))],
      utxos: async () => {
        // Every coin of the key; which of them are at an address read by its key, the addresses read above say, so no coin
        // needs a lookup of its own. The reserved outputs are one list the statement reads once (`NOT IN`): a join would
        // depend on how many coins the planner expects, and after many rows were written it expects one.
        const own: Record<string, unknown>[] = await this.db.query(
          `SELECT u."txid", u."vout", u."address", u."value", u."block_height" FROM "btc_utxo" u
           WHERE u."blockchain" = $1 AND u."key_id" = $2 AND u."spent_by_txid" IS NULL
             AND (u."txid", u."vout") NOT IN (
               SELECT i->>'txid', (i->>'vout')::int
               FROM "btc_outgoing_transaction" o, jsonb_array_elements(o."inputs") i
               WHERE o."blockchain" = $1 AND o."status" IN ('queued', 'broadcast')
                 AND i->>'txid' IS NOT NULL AND i->>'vout' IS NOT NULL)`,
          [blockchain, wallet.keyId],
        );
        return [
          ...own.filter((row) => byKey.has(row.address as string)).map(utxoRow),
          ...(await also(() => this.utxos(blockchain, seen))),
        ];
      },
      history: async (limit) => {
        // The newest by the height of the transaction itself, each once, as `history` reads them. Each address is synced on
        // its own, so the row of an address may hold another height than the transaction: none while the address is not
        // read again yet, or one of the blocks a reorg took away until the rollback. Each of the four parts goes by the
        // height of the transaction (none comes first), and the limit applies to all of them together:
        // - `unconfirmed`: no height in the row nor in the transaction, among the first rows without a height in the order
        //   of the txid. Bounded by ten times the limit.
        // - `waiting`: every row without a height, whatever the transaction has. Read only when `unconfirmed` does not
        //   reach the limit, as nothing comes before those. Bounded by the rows of the key without a height; they have to
        //   be read all, as only the transaction says which of them is the newest.
        // - `confirmed`: the same height in both, so a transaction counts once. Read from the highest block down, up to
        //   the limit.
        // - `moved`: another height in the row than in the transaction, or none there. Only blocks a reorg can take away
        //   have such rows (`MAX_REORG_DEPTH_BLOCKS`), so it is bounded by the transactions of the key in these blocks.
        // All four come from `IDX_btc_address_transaction_key`, with one look at the transaction by its primary key per
        // row. `waiting` and `moved` are ranked before the address of a row is looked up in the wallet, so only the rows up
        // to the limit need that lookup. The rows of each of the newest transactions come from
        // `IDX_btc_address_transaction_txid`. `OFFSET 0` keeps these steps in their order: as a plain join the planner may
        // look up every address first, or read every transaction of the key for each of the newest.
        const transactionOf = `CROSS JOIN LATERAL (
               SELECT b."block_height" FROM "btc_transaction" b
               WHERE b."blockchain" = $1 AND b."txid" = a."txid" LIMIT 1) t`;
        const ofKey = `a."blockchain" = $1 AND a."key_id" = $2 AND a."address" <> ALL($4::text[])
               AND CASE WHEN a."block_height" IS NULL THEN 0 ELSE 1 END`;
        const ranked = (condition: string) => `SELECT r."txid", r."block_height" FROM (
               SELECT a."txid", a."address", t."block_height" FROM "btc_address_transaction" a
               ${transactionOf}
               WHERE ${ofKey} ${condition}
               ORDER BY t."block_height" DESC, a."txid" OFFSET 0) r
             ${ofWallet('r."address"')}
             GROUP BY r."block_height", r."txid"
             ORDER BY r."block_height" DESC, r."txid"
             LIMIT $5`;
        const own = await this.db.query(
          `WITH "unconfirmed" AS (
             SELECT a."txid" FROM (
               SELECT a."txid", a."address" FROM "btc_address_transaction" a
               WHERE ${ofKey} = 0
               ORDER BY a."block_height" DESC, a."txid"
               LIMIT $5::int * 10) a
             ${ofWallet('a."address"')}
             ${transactionOf}
             WHERE t."block_height" IS NULL
             GROUP BY a."txid"
             ORDER BY a."txid"
             LIMIT $5
           ), "waiting" AS (
             ${ranked('= 0 AND (SELECT count(*) FROM "unconfirmed") < $5')}
           ), "confirmed" AS (
             SELECT a."txid", a."block_height" FROM "btc_address_transaction" a
             ${ofWallet('a."address"')}
             ${transactionOf}
             WHERE ${ofKey} = 1 AND t."block_height" = a."block_height"
             GROUP BY a."block_height", a."txid"
             ORDER BY a."block_height" DESC, a."txid"
             LIMIT $5
           ), "moved" AS (
             ${ranked(`= 1
                 AND a."block_height" > (
                   SELECT COALESCE(max(c."height"), 0) - ${MAX_REORG_DEPTH_BLOCKS} FROM "btc_chain_tip" c
                   WHERE c."blockchain" = $1)
                 AND t."block_height" IS DISTINCT FROM a."block_height"`)}
           ), "newest" AS (
             SELECT c."txid" FROM (
               SELECT "txid", NULL::int AS "block_height" FROM "unconfirmed"
               UNION SELECT "txid", "block_height" FROM "waiting"
               UNION SELECT "txid", "block_height" FROM "confirmed"
               UNION SELECT "txid", "block_height" FROM "moved") c
             ORDER BY (c."block_height" IS NOT NULL), c."block_height" DESC, c."txid"
             LIMIT $5
           )
           SELECT a."txid", a."address", a."received", a."sent", t."block_height", t."block_time", t."fee", t."raw_hex"
           FROM "newest" n
           CROSS JOIN LATERAL (
             SELECT r."txid", r."address", r."received", r."sent", r."key_id" FROM "btc_address_transaction" r
             WHERE r."blockchain" = $1 AND r."txid" = n."txid" OFFSET 0) a
           ${ofWallet('a."address"')}
           CROSS JOIN LATERAL (
             SELECT b."block_height", b."block_time", b."fee", b."raw_hex" FROM "btc_transaction" b
             WHERE b."blockchain" = $1 AND b."txid" = n."txid" LIMIT 1) t
           WHERE a."key_id" = $2 AND a."address" <> ALL($4::text[])`,
          [...key, limit],
        );
        return [...own.map(historyRow), ...(await also(() => this.history(blockchain, seen, limit)))];
      },
      confirmedNets: async () => {
        const own = await this.db.query(
          `SELECT sum(a."received" - a."sent") AS "net", extract(epoch FROM a."block_time")::bigint AS "time"
           FROM "btc_address_transaction" a
           JOIN "account_wallet_address" f ON f."wallet_id" = $3 AND f."address" = a."address" AND ${readByKey('f')}
           WHERE a."blockchain" = $1 AND a."key_id" = $2 AND a."address" <> ALL($4::text[])
             AND a."block_height" IS NOT NULL
           GROUP BY a."block_time"`,
          key,
        );
        return [...own.map(netRow), ...(await also(() => this.confirmedNets(blockchain, seen)))];
      },
    };
  }

  /**
   * At most `limit` unspent outputs of a key set, the unconfirmed ones first, then the largest, by its id (`key_id`): one
   * index, whatever the number of its addresses and outputs. Every address with that id is one of the key set. What a
   * queued or broadcast payment of the key set spends is left out as elsewhere, and read once: compared with the outbox
   * output by output, the database would read all of them before it knows the first.
   */
  async keySetUtxos(blockchain: string, keyId: string, descriptorId: string, limit: number): Promise<UtxoRow[]> {
    const largest = (unconfirmed: 0 | 1) => `(
      SELECT u."txid", u."vout", u."address", u."value", u."block_height" FROM "btc_utxo" u
      WHERE u."blockchain" = $1 AND u."key_id" = $2 AND u."spent_by_txid" IS NULL
        AND CASE WHEN u."block_height" IS NULL THEN 1 ELSE 0 END = ${unconfirmed}
        AND concat(u."txid", ':', u."vout") <> ALL ((SELECT "outpoints" FROM "outgoing")::text[])
      ORDER BY u."value" DESC, u."txid", u."vout" LIMIT $3)`;
    const rows = await this.db.query(
      `WITH "outgoing" AS MATERIALIZED (
         SELECT COALESCE(array_agg(concat(i->>'txid', ':', i->>'vout')), '{}') AS "outpoints"
         FROM "btc_outgoing_transaction" o, jsonb_array_elements(o."inputs") i
         WHERE o."multisig_descriptor_id" = $4 AND o."status" IN ('queued', 'broadcast'))
       ${largest(1)} UNION ALL ${largest(0)} LIMIT $3`,
      [blockchain, keyId, limit, descriptorId],
    );
    return rows.map(utxoRow);
  }

  /**
   * Sats of the confirmed outputs of a key set that no payment spends or reserves: the balance stored with its addresses,
   * without the outputs a transaction in the mempool spends and those the account's live prepared payments and the
   * queued or broadcast ones of the key set hold. It reads only what is held, never every output.
   */
  async keySetSpendable(
    blockchain: string,
    keyId: string,
    walletAccountId: string,
    descriptorId: string,
  ): Promise<number> {
    const [row] = await this.db.query(
      `WITH "held" AS (
         SELECT u."txid", u."vout" FROM "btc_utxo" u
         WHERE u."blockchain" = $1 AND u."key_id" = $2 AND u."spent_by_txid" IS NOT NULL
         UNION
         SELECT i->>'txid', (i->>'vout')::int FROM "bitcoin_prepared_payment" p, jsonb_array_elements(p."inputs") i
         WHERE p."wallet_account_id" = $3 AND p."multisig_descriptor_id" = $4 AND p."submitted_at" IS NULL
           AND p."expires_at" > clock_timestamp()
         UNION
         SELECT i->>'txid', (i->>'vout')::int FROM "btc_outgoing_transaction" o, jsonb_array_elements(o."inputs") i
         WHERE o."multisig_descriptor_id" = $4 AND o."status" IN ('queued', 'broadcast')
       )
       SELECT (SELECT COALESCE(sum(w."confirmed_balance"), 0) FROM "btc_watched_address" w WHERE w."descriptor_id" = $4)
         - (SELECT COALESCE(sum(c."value"), 0) FROM "held" h
            CROSS JOIN LATERAL (
              SELECT u."value" FROM "btc_utxo" u
              WHERE u."blockchain" = $1 AND u."txid" = h."txid" AND u."vout" = h."vout" AND u."key_id" = $2
                AND u."block_height" IS NOT NULL LIMIT 1) c) AS "spendable"`,
      [blockchain, keyId, walletAccountId, descriptorId],
    );
    return number(row.spendable);
  }

  /**
   * The rows of the newest `limit` transactions of a key set, by its id as {@link keySetUtxos}, in the order of the height
   * its addresses hold. The rows of each of the newest come from `IDX_btc_address_transaction_txid`; `OFFSET 0` keeps the
   * key out of that lookup: as a plain join, a planner that expects few rows of the key reads all of them for each one.
   */
  async keySetHistory(blockchain: string, keyId: string, limit: number): Promise<HistoryRow[]> {
    const rows = await this.db.query(
      `WITH "newest" AS (
         SELECT a."txid" FROM "btc_address_transaction" a
         WHERE a."blockchain" = $1 AND a."key_id" = $2
         GROUP BY CASE WHEN a."block_height" IS NULL THEN 0 ELSE 1 END, a."block_height", a."txid"
         ORDER BY CASE WHEN a."block_height" IS NULL THEN 0 ELSE 1 END, a."block_height" DESC, a."txid"
         LIMIT $3
       )
       SELECT a."txid", a."address", a."received", a."sent", t."block_height", t."block_time", t."fee", t."raw_hex"
       FROM (SELECT DISTINCT "txid" FROM "newest") n
       CROSS JOIN LATERAL (
         SELECT r."txid", r."address", r."received", r."sent", r."key_id" FROM "btc_address_transaction" r
         WHERE r."blockchain" = $1 AND r."txid" = n."txid" OFFSET 0) a
       CROSS JOIN LATERAL (
         SELECT b."block_height", b."block_time", b."fee", b."raw_hex" FROM "btc_transaction" b
         WHERE b."blockchain" = $1 AND b."txid" = n."txid" LIMIT 1) t
       WHERE a."key_id" = $2`,
      [blockchain, keyId, limit],
    );
    return rows.map(historyRow);
  }

  /**
   * Registers a descriptor for the wallet account; the sync service derives its addresses. A descriptor is identified
   * by its account key (`accountKey`, chain code and public key in hex, `descriptorAccountKey`), so another spelling of
   * a registered one (another origin, another encoding of the key) answers the registered row (`walletAccountId` tells
   * whose it is); the database keeps one row per blockchain and account key. A new one is inserted only while the
   * account has fewer than `max` descriptors of the blockchain, else the answer is `undefined`. The lookup, the count,
   * and the insert run under a lock of the account key and then of the account, so parallel registrations can neither
   * store one key twice nor pass the limit together. A key the account watches as an `xpub` wallet of the blockchain
   * (README, "Wallets") answers `watched-in-account`: its coins would be in two wallets of the account (the `xpub`
   * wallet takes the same lock of the account).
   */
  async registerDescriptor(
    blockchain: string,
    walletAccountId: string,
    descriptor: string,
    accountKey: string,
    max: number,
    importId: string | null,
    scriptType: DescriptorScriptType,
  ): Promise<DescriptorRegistration | 'import-not-found' | 'type-registered' | 'watched-in-account' | undefined> {
    return this.dataSource().transaction(async (manager) => {
      const lock = `SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text || ':' || $3::text))`;
      await manager.query(lock, [CHAIN_DESCRIPTOR_KEY_ADVISORY_LOCK, blockchain, accountKey]);
      await manager.query(lock, [CHAIN_DESCRIPTOR_ADVISORY_LOCK, blockchain, walletAccountId]);
      const watched: unknown[] = await manager.query(
        `SELECT 1 FROM "account_wallet" WHERE "wallet_account_id" = $1 AND "blockchain" = $2 AND "account_key" = $3`,
        [walletAccountId, blockchain, accountKey],
      );
      if (watched.length > 0) {
        return 'watched-in-account';
      }
      if (importId !== null) {
        // The imported seed must be the account's own and stays while the descriptor is inserted (FOR SHARE blocks its
        // delete until this transaction ends; a delete that ran first leaves no row).
        const owned = await manager.query(
          `SELECT 1 FROM "encrypted_secret" WHERE "id" = $1 AND "wallet_account_id" = $2 AND "purpose" = 'imported-seed'
           FOR SHARE`,
          [importId, walletAccountId],
        );
        if (owned.length === 0) {
          return 'import-not-found';
        }
      }
      const store = new ChainStore(manager);
      const existing = await store.findDescriptor(blockchain, accountKey);
      if (existing) {
        // The same account key under the same import as another script type (an origin no real seed gives).
        if (
          importId !== null &&
          existing.importId === importId &&
          descriptorScriptType(existing.descriptor) !== scriptType
        ) {
          return 'type-registered';
        }
        return existing;
      }
      // An imported seed has one account of each script type; the `scriptType` selector relies on it.
      if (
        importId !== null &&
        (await store.countDescriptors(blockchain, walletAccountId, { importId, scriptType })) > 0
      ) {
        return 'type-registered';
      }
      if ((await store.countDescriptors(blockchain, walletAccountId, { importId })) >= max) {
        return undefined;
      }
      await manager.query(
        `INSERT INTO "btc_wallet_descriptor"
           ("blockchain", "wallet_account_id", "descriptor", "account_key", "encrypted_secret_id")
         VALUES ($1, $2, $3, $4, $5)`,
        [blockchain, walletAccountId, descriptor, accountKey, importId],
      );
      return (await store.findDescriptor(blockchain, accountKey)) as DescriptorRegistration;
    });
  }

  /** The registered descriptor of the blockchain with this account key (`descriptorAccountKey`), whatever its spelling. */
  async findDescriptor(blockchain: string, accountKey: string): Promise<DescriptorRegistration | undefined> {
    const [row] = await this.db.query(
      `SELECT "id", "wallet_account_id", "encrypted_secret_id", "descriptor", "scanned_at" FROM "btc_wallet_descriptor"
       WHERE "blockchain" = $1 AND "account_key" = $2`,
      [blockchain, accountKey],
    );
    return row
      ? {
          id: row.id,
          walletAccountId: row.wallet_account_id,
          importId: row.encrypted_secret_id,
          descriptor: row.descriptor,
          scannedAt: row.scanned_at,
        }
      : undefined;
  }
}
