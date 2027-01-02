import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable, readSnapshot } from '../../database/read-snapshot';
import type { HistoryCoin } from '../account-view';
import {
  MAX_WAITING_REQUESTS,
  REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
  REQUESTED_ADDRESSES_WINDOW_DAYS,
  WAITING_REQUESTS_WINDOW_HOURS,
} from '../bitcoin-limits';
import { LOCK_ACCOUNT_REQUESTS, requestExpired, rowsMarked } from './address-request';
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

/**
 * A coin's place in the order the coins are paged in: the largest value first, then by txid and output. Nothing of it ever
 * changes, unlike the confirmation of a coin, so a page goes on where the one before ended whatever a sync writes between
 * them.
 */
export type UtxoKey = Pick<UtxoRow, 'value' | 'txid' | 'vout'>;

/** The first `limit` coins behind `after` (null: from the start) in the order of {@link UtxoKey}. */
export type UtxoPage = { after: UtxoKey | null; limit: number };

const compareUtxoKeys = (a: UtxoKey, b: UtxoKey): number =>
  b.value - a.value || (a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : a.vout - b.vout);

/** The parameters of a page: the place to go on from, in front of every coin for the first page, and the limit. */
const pageParams = ({ after, limit }: UtxoPage): unknown[] =>
  after ? [after.value, after.txid, after.vout, limit] : ['9223372036854775807', '', 0, limit];

/**
 * What the addresses of the wallet together received and sent in a transaction, with the transaction's columns. The rows of
 * one transaction add up: there are two when some of the wallet's addresses are read by the key and others on their own.
 */
export type HistoryRow = {
  txid: string;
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
  /** One page of the unspent outputs, in the order of {@link UtxoKey}. */
  utxos(page: UtxoPage): Promise<UtxoRow[]>;
  /** The rows of (at least) the newest `limit` transactions. */
  history(limit: number): Promise<HistoryRow[]>;
  /** Of each of the unconfirmed transactions `txids` one unspent output that is not in `reserved` (`txid:vout`), if any. */
  unspentOf(txids: readonly string[], reserved: ReadonlySet<string>): Promise<HistoryCoin[]>;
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

/**
 * The outputs and the transactions of the addresses of an `xpub` wallet that wait for their key which a request still reads
 * by address ({@link ChainStore.xpubReads}): that read costs as much as they have rows, and nothing bounds these.
 */
export const MAX_ROWS_BY_ADDRESS = 10_000;

/** SQL: above the height of every block (the largest value of the column). */
const MAX_HEIGHT = 2_147_483_647;

const addressRow = (row: Record<string, unknown>): AddressRow => ({
  address: row.address as string,
  status: row.status as AddressRow['status'],
  confirmedBalance: number(row.confirmed_balance),
  unconfirmedBalance: number(row.unconfirmed_balance),
  txCount: number(row.tx_count),
});

const utxoRow = (row: Record<string, unknown>): UtxoRow => ({
  txid: row.txid as string,
  vout: row.vout as number,
  address: row.address as string,
  value: number(row.value),
  blockHeight: row.block_height as number | null,
});

const historyRow = (row: Record<string, unknown>): HistoryRow => ({
  txid: row.txid as string,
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
 * SQL: the outputs of the blockchain `$1` that a queued or broadcast outgoing transaction spends (step 6): an input is
 * reserved until the chain sync shows the spend. {@link NOT_RESERVED} reads the list once (`NOT IN`), whatever the number of
 * coins: a join would depend on how many of them the planner expects, and after many rows were written it expects one.
 */
const RESERVED = `"reserved" AS MATERIALIZED (
  SELECT i->>'txid' AS "txid", (i->>'vout')::int AS "vout"
  FROM "btc_outgoing_transaction" o, jsonb_array_elements(o."inputs") i
  WHERE o."blockchain" = $1 AND o."status" IN ('queued', 'broadcast')
    AND i->>'txid' IS NOT NULL AND i->>'vout' IS NOT NULL)`;

/** SQL: the output `u` is not in the list of {@link RESERVED}. */
const NOT_RESERVED = `(u."txid", u."vout") NOT IN (SELECT "txid", "vout" FROM "reserved")`;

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
    return rows.map(addressRow);
  }

  /**
   * Unspent outputs. An output a mempool transaction spends already is left out, and so is an input of a queued or
   * broadcast outgoing transaction (step 6) until the chain sync shows its spend: it is reserved and cannot be spent.
   * With `page` only these; the statement still reads every coin of the addresses, to find the largest ones.
   */
  async utxos(blockchain: string, addresses: readonly string[], page?: UtxoPage): Promise<UtxoRow[]> {
    const rows = await this.db.query(
      `WITH ${RESERVED}
       SELECT u."txid", u."vout", u."address", u."value", u."block_height" FROM "btc_utxo" u
       WHERE u."blockchain" = $1 AND u."address" = ANY($2::text[]) AND u."spent_by_txid" IS NULL
         AND ${NOT_RESERVED} ${
           page
             ? `AND (u."value" < $3::bigint OR (u."value" = $3 AND (u."txid", u."vout") > ($4::text, $5::int)))
                ORDER BY u."value" DESC, u."txid", u."vout" LIMIT $6`
             : ''
         }`,
      [blockchain, addresses, ...(page ? pageParams(page) : [])],
    );
    return rows.map(utxoRow);
  }

  /**
   * Of each of the unconfirmed transactions `txids` one unspent output at `addresses` that no payment spends or reserves,
   * if there is any: `reserved` names those of the prepared payments (`txid:vout`). The outputs are read by the transaction,
   * before the addresses are compared (`OFFSET 0`): the planner would otherwise look up every address per transaction.
   */
  async unspentOf(
    blockchain: string,
    addresses: readonly string[],
    txids: readonly string[],
    reserved: ReadonlySet<string>,
  ): Promise<HistoryCoin[]> {
    const rows: { txid: string; vout: number }[] = await this.db.query(
      `WITH ${RESERVED}
       SELECT t."txid", c."vout" FROM unnest($2::text[]) AS t("txid")
       CROSS JOIN LATERAL (
         SELECT u."vout" FROM (
           SELECT x."txid", x."vout", x."address" FROM "btc_utxo" x
           WHERE x."blockchain" = $1 AND x."txid" = t."txid" AND x."spent_by_txid" IS NULL AND x."block_height" IS NULL
           OFFSET 0) u
         WHERE u."address" = ANY($3::text[]) AND (u."txid" || ':' || u."vout") <> ALL($4::text[]) AND ${NOT_RESERVED}
         LIMIT 1) c`,
      [blockchain, txids, addresses, [...reserved]],
    );
    return rows.map(({ txid, vout }) => ({ txid, vout, confirmed: false }));
  }

  /**
   * The newest `limit` transactions of the addresses, in the order of the account view (unconfirmed first, then by height,
   * newest first, then by txid), by the height the rows of the addresses carry: it is the one of the transaction
   * (migration `1799580180000-AddressTransactionHeight`), so no other transaction is looked up.
   */
  async history(blockchain: string, addresses: readonly string[], limit: number): Promise<HistoryRow[]> {
    const rows = await this.db.query(
      `WITH "newest" AS (
         SELECT a."txid", sum(a."received") AS "received", sum(a."sent") AS "sent"
         FROM "btc_address_transaction" a
         WHERE a."blockchain" = $1 AND a."address" = ANY($2::text[])
         GROUP BY a."txid"
         ORDER BY (max(a."block_height") IS NOT NULL), max(a."block_height") DESC, a."txid"
         LIMIT $3
       )
       SELECT n."txid", n."received", n."sent", t."block_height", t."block_time", t."fee", t."raw_hex"
       FROM "newest" n
       JOIN "btc_transaction" t ON t."blockchain" = $1 AND t."txid" = n."txid"
       ORDER BY (t."block_height" IS NOT NULL), t."block_height" DESC, n."txid"`,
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
      utxos: (page) => this.utxos(blockchain, read, page),
      history: (limit) => this.history(blockchain, read, limit),
      unspentOf: (txids, reserved) => this.unspentOf(blockchain, read, txids, reserved),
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
   *
   * With more than {@link MAX_ROWS_BY_ADDRESS} rows these addresses are not read by address. They keep their balance and are
   * answered as not synced until the job `.keys` is done with them, which the account hears of (the trigger
   * `wallet_view_address_changed`); until then their outputs and the transactions of them alone are missing, and what a
   * transaction changed still counts every address of the wallet.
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
    const few = seen.length === 0 || (await this.fewRows(blockchain, seen));
    const also = <T>(read: () => Promise<T[]>): Promise<T[]> => (few && seen.length > 0 ? read() : Promise.resolve([]));
    const rows = stored
      .filter((row) => row.byKey)
      .map((row) => ({
        address: row.address,
        status: 'synced' as const,
        confirmedBalance: number(row.confirmed_balance),
        unconfirmedBalance: number(row.unconfirmed_balance),
        txCount: number(row.tx_count),
      }));
    // Where the others are too many, the coins of a late address come by its key, next to the balance of its watch row.
    const visible = new Set(seen);
    const key = [blockchain, wallet.keyId, wallet.id, few ? late : late.filter((address) => !visible.has(address))];
    const byKey = rows.map((row) => row.address);
    return {
      addresses: stored.map((row) => row.address),
      rows: [
        ...rows,
        ...(few ? await also(() => this.addresses(blockchain, seen)) : await this.unreadAddresses(wallet, seen)),
      ],
      utxos: async (page) => {
        // `IDX_btc_utxo_key` holds the coins of the key in the order of the page, the confirmed ones and the others each in a
        // section of its own. From each section come the coins of the value the page before ended with, behind its last one,
        // and then the smaller ones: each part starts at its place in the index and ends at the limit, so a page costs the
        // same whatever the number of coins. Each coin read looks up its address in the wallet.
        const part = (section: 0 | 1, behind: string) => `(
             SELECT u."txid", u."vout", u."address", u."value", u."block_height" FROM "btc_utxo" u
             ${ofWallet('u."address"')}
             WHERE u."blockchain" = $1 AND u."key_id" = $2 AND u."address" <> ALL($4::text[]) AND u."spent_by_txid" IS NULL
               AND CASE WHEN u."block_height" IS NULL THEN 1 ELSE 0 END = ${section}
               AND ${behind} AND ${NOT_RESERVED}
             ORDER BY u."value" DESC, u."txid", u."vout" LIMIT $8)`;
        const same = `u."value" = $5::bigint AND (u."txid", u."vout") > ($6::text, $7::int)`;
        const smaller = `u."value" < $5::bigint`;
        const own = await this.db.query(
          `WITH ${RESERVED}
           SELECT c.* FROM (
             ${[part(0, same), part(0, smaller), part(1, same), part(1, smaller)].join(' UNION ALL ')}) c
           ORDER BY c."value" DESC, c."txid", c."vout" LIMIT $8`,
          [...key, ...pageParams(page)],
        );
        return [...own.map(utxoRow), ...(await also(() => this.utxos(blockchain, seen, page)))]
          .sort(compareUtxoKeys)
          .slice(0, page.limit);
      },
      history: async (limit) => {
        // The rows of the key carry the height of their transaction (migration `1799580180000-AddressTransactionHeight`), so
        // `IDX_btc_address_transaction_key` holds them in the order of the account view: first those without a height
        // (section 0), then from the highest block down (section 1), each by txid. A transaction has as many rows as it has
        // addresses of the key, which can be thousands, so each step goes from one transaction to the next by its place in
        // the index: the next without a height, else the next of the same block, else the first of a lower one. That is at
        // most three looks per transaction, up to the limit, whatever the number of transactions and of their rows. Before
        // the first block the height is the highest there is. The sums come from the rows of each of these transactions
        // (`IDX_btc_address_transaction_txid`); `OFFSET 0` keeps the planner from reading every one of the key for each. They
        // are those read by the key, or of every address the account sees when the others are not read on their own.
        const counted = few
          ? `${ofWallet('r."address"')} WHERE r."key_id" = $2 AND r."address" <> ALL($4::text[])`
          : `WHERE r."address" = ANY($6::text[])`;
        const next = (section: 0 | 1, behind: string) => `(
             SELECT ${section} AS "section", a."block_height", a."txid" FROM "btc_address_transaction" a
             ${ofWallet('a."address"')}
             WHERE a."blockchain" = $1 AND a."key_id" = $2 AND a."address" <> ALL($4::text[])
               AND CASE WHEN a."block_height" IS NULL THEN 0 ELSE 1 END = ${section} AND ${behind}
             ORDER BY a."block_height" DESC, a."txid" LIMIT 1)`;
        const own = await this.db.query(
          `WITH RECURSIVE "newest" AS (
             SELECT 0 AS "place", 0 AS "section", ${MAX_HEIGHT} AS "height", ''::text AS "txid"
             UNION ALL
             SELECT n."place" + 1, s."section", COALESCE(s."block_height", ${MAX_HEIGHT}), s."txid"
             FROM "newest" n CROSS JOIN LATERAL (
               SELECT c.* FROM (
                 ${next(0, `n."section" = 0 AND a."block_height" IS NULL AND a."txid" > n."txid"`)} UNION ALL
                 ${next(1, `a."block_height" = n."height" AND a."txid" > n."txid"`)} UNION ALL
                 ${next(1, `a."block_height" < n."height"`)}) c
               ORDER BY c."section", c."block_height" DESC, c."txid" LIMIT 1) s
             WHERE n."place" < $5::int
           )
           SELECT n."txid", a."received", a."sent", t."block_height", t."block_time", t."fee", t."raw_hex"
           FROM "newest" n
           CROSS JOIN LATERAL (
             SELECT sum(r."received") AS "received", sum(r."sent") AS "sent" FROM (
               SELECT x."address", x."received", x."sent", x."key_id" FROM "btc_address_transaction" x
               WHERE x."blockchain" = $1 AND x."txid" = n."txid" OFFSET 0) r
             ${counted}) a
           CROSS JOIN LATERAL (
             SELECT b."block_height", b."block_time", b."fee", b."raw_hex" FROM "btc_transaction" b
             WHERE b."blockchain" = $1 AND b."txid" = n."txid" LIMIT 1) t
           WHERE n."place" > 0`,
          [...key, limit, ...(few ? [] : [[...byKey, ...seen]])],
        );
        return [...own.map(historyRow), ...(await also(() => this.history(blockchain, seen, limit)))];
      },
      unspentOf: (txids, reserved) => this.unspentOf(blockchain, [...byKey, ...seen], txids, reserved),
      confirmedNets: async () => {
        const own = await this.db.query(
          `SELECT sum(a."received" - a."sent") AS "net", extract(epoch FROM a."block_time")::bigint AS "time"
           FROM "btc_address_transaction" a
           JOIN "account_wallet_address" f ON f."wallet_id" = $3 AND f."address" = a."address" AND ${readByKey('f')}
           WHERE a."blockchain" = $1 AND a."key_id" = $2 AND a."address" <> ALL($4::text[])
             AND a."block_height" IS NOT NULL
           GROUP BY a."block_time"`,
          [blockchain, wallet.keyId, wallet.id, late],
        );
        // Every transaction counts for the balance of an earlier day, so here the others are read whatever their number.
        const others = seen.length === 0 ? [] : await this.confirmedNets(blockchain, seen);
        return [...own.map(netRow), ...others];
      },
    };
  }

  /** Whether the addresses have at most {@link MAX_ROWS_BY_ADDRESS} outputs and as many transactions; reads no more. */
  private async fewRows(blockchain: string, addresses: readonly string[]): Promise<boolean> {
    const rowsOf = (table: string) => `(SELECT count(*) FROM (
      SELECT 1 FROM unnest($2::text[]) AS s("address") CROSS JOIN LATERAL (
        SELECT 1 FROM "${table}" x WHERE x."blockchain" = $1 AND x."address" = s."address" LIMIT $3) y
      LIMIT $3) z)`;
    const [row]: { most: unknown }[] = await this.db.query(
      `SELECT GREATEST(${rowsOf('btc_address_transaction')}, ${rowsOf('btc_utxo')}) AS "most"`,
      [blockchain, addresses, MAX_ROWS_BY_ADDRESS + 1],
    );
    return number(row.most) <= MAX_ROWS_BY_ADDRESS;
  }

  /**
   * The rows of addresses of the wallet whose coins and transactions are not read by address, from their watch rows, which
   * hold the current balance. Only one whose coins all carry the key, and come by it, counts as synced. The number of
   * transactions is the one the last sync counted, and at least 1 where there is any.
   */
  private async unreadAddresses({ id, blockchain }: XpubWallet, addresses: readonly string[]): Promise<AddressRow[]> {
    const rows: Record<string, unknown>[] = await this.db.query(
      `SELECT w."address", CASE WHEN ${readByKey('f')} AND ${rowsMarked('w')} THEN w."status" ELSE 'pending' END AS "status",
         w."confirmed_balance", w."unconfirmed_balance", GREATEST(w."rows_tx_count", (EXISTS (
           SELECT 1 FROM "btc_address_transaction" a
           WHERE a."blockchain" = w."blockchain" AND a."address" = w."address"))::int) AS "tx_count"
       FROM "account_wallet_address" f
       JOIN "btc_watched_address" w ON w."blockchain" = f."blockchain" AND w."address" = f."address"
       WHERE f."wallet_id" = $1 AND f."blockchain" = $2 AND f."address" = ANY($3::text[])`,
      [id, blockchain, addresses],
    );
    return rows.map(addressRow);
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
