import { DataSource } from 'typeorm';
import { walletError } from '../../common/wallet-error';
import { Queryable } from '../../database/read-snapshot';
import { LIVE_EVENTS_CHANNEL } from '../../live-events/live-events.channel';
import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT } from '../bitcoin-limits';
import { bitcoinNetwork } from '../bitcoin-network';
import { storeKeyAddresses } from './account-key-address';
import { refusedForHistory, rowsMarked } from './address-request';
import { ChainStore, WalletReads, WalletSelector, XpubWallet, requestWatchedAddresses } from './chain.store';
import { isBound, releaseForeignPrepares } from './device-account';
import {
  AddressChain,
  DESCRIPTOR_SCRIPT_TYPES,
  DerivedAddress,
  WalletDescriptor,
  accountKeyId,
  deriveAddress,
  descriptorAccountKey,
  parseWalletDescriptor,
} from './wallet-descriptor';

/**
 * The addresses of an `xpub` wallet (README, "Wallets"): this service derives them from the wallet's account
 * descriptor (pure computation) and keeps them as fixed addresses of the wallet (`account_wallet_address` with `chain`
 * and `derivation_index`), requested from the sync service for the account like the given addresses of `POST account`.
 * Unlike a registered descriptor (`btc_wallet_descriptor`), a watch-only key reserves nothing: another account may watch
 * the same key, and the holder of the key registers and spends it as before.
 */

/** Unused addresses kept after the last used one on each chain, as the sync service keeps for a descriptor. */
export const XPUB_GAP_LIMIT = 20;

/** First key of the advisory lock of the wallet writes of one account (the limits, the top-up of an `xpub` wallet). */
export const WALLETS_ADVISORY_LOCK = 481201011;

/** Serialises the wallet writes of one account, inside the caller's transaction. */
export async function lockWallets(runner: Queryable, walletAccountId: string): Promise<void> {
  await runner.query(`SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))`, [
    WALLETS_ADVISORY_LOCK,
    walletAccountId,
  ]);
}

/**
 * The addresses of `entries` with a transaction that the account sees: synced after the account first asked for them,
 * or derived by an own descriptor of the account, as `POST account` answers them.
 */
async function visiblyUsed(
  runner: Queryable,
  blockchain: string,
  walletAccountId: string,
  entries: readonly { address: string }[],
): Promise<Set<string>> {
  const rows: { address: string }[] = await runner.query(
    `SELECT w."address" FROM "btc_watched_address" w
     WHERE w."blockchain" = $1 AND w."address" = ANY($3::text[])
       AND EXISTS (SELECT 1 FROM "btc_address_transaction" a
                   WHERE a."blockchain" = w."blockchain" AND a."address" = w."address")
       AND (EXISTS (SELECT 1 FROM "btc_address_request" r
                    WHERE r."blockchain" = w."blockchain" AND r."address" = w."address" AND r."wallet_account_id" = $2
                      AND w."synced_at" >= r."first_requested_at")
            OR EXISTS (SELECT 1 FROM "btc_wallet_descriptor" d
                       WHERE d."id" = w."descriptor_id" AND d."wallet_account_id" = $2))`,
    [blockchain, walletAccountId, entries.map((entry) => entry.address)],
  );
  return new Set(rows.map((row) => row.address));
}

/** What a request needs of an address of an `xpub` wallet. */
type KnownAddress = Omit<DerivedAddress, 'script'>;

/**
 * The addresses of one `xpub` wallet a request derived or read so far, by chain and index. An address another wallet of
 * the account holds never fills the gap, so every request needs it: the top-up that derived it stores it
 * (`account_wallet_held_address`), later requests read it, and every step of a request takes it from here. It lives as
 * long as the request.
 */
export type DerivedAddresses = Map<string, KnownAddress>;

const derivedKey = (chain: number, index: number) => `${chain}/${index}`;

/** `deriveAddress`, once per address of `derived`. */
export function deriveOnce(
  derived: DerivedAddresses,
  descriptor: WalletDescriptor,
  chain: AddressChain,
  index: number,
): KnownAddress {
  const key = derivedKey(chain, index);
  const entry = derived.get(key) ?? deriveAddress(descriptor, chain, index);
  derived.set(key, entry);
  return entry;
}

/**
 * Addresses one request, or one transaction of the job `.gaps`, derives at most for its top-ups, about 30 ms of work. A new
 * key needs 40; more only where the account sees used addresses of it already.
 */
export const MOST_DERIVED = 100;

/** The {@link DerivedAddresses} of every `xpub` wallet of one request, by wallet, and what is left of {@link MOST_DERIVED}. */
export class RequestAddresses {
  /**
   * The wallets whose top-up ended at the bound, so they lack addresses nobody has looked at yet; true for one the cap of
   * the account stops.
   */
  readonly cut = new Map<string, boolean>();
  private readonly wallets = new Map<string, DerivedAddresses>();
  private left = MOST_DERIVED;

  /** Counts one more derived address; false once the bound is reached. */
  take(): boolean {
    if (this.left === 0) {
      return false;
    }
    this.left -= 1;
    return true;
  }

  of(walletId: string): DerivedAddresses {
    const derived = this.wallets.get(walletId) ?? new Map<string, KnownAddress>();
    this.wallets.set(walletId, derived);
    return derived;
  }
}

/** Adds the addresses of the wallet a top-up stored because another wallet of the account held them; answers their keys. */
export async function readHeldAddresses(
  runner: Queryable,
  walletId: string,
  derived: DerivedAddresses,
): Promise<Set<string>> {
  const rows: { chain: AddressChain; index: number; address: string; publicKey: string }[] = await runner.query(
    `SELECT "chain", "derivation_index" AS "index", "address", "public_key" AS "publicKey"
     FROM "account_wallet_held_address" WHERE "wallet_id" = $1`,
    [walletId],
  );
  for (const { chain, index, address, publicKey } of rows) {
    derived.set(derivedKey(chain, index), { chain, index, address, publicKey: Buffer.from(publicKey, 'hex') });
  }
  return new Set(rows.map((row) => derivedKey(row.chain, row.index)));
}

/** Stores the addresses of the wallet another wallet of the account holds. */
async function storeHeldAddresses(
  runner: Queryable,
  walletId: string,
  addresses: readonly KnownAddress[],
): Promise<void> {
  if (addresses.length === 0) {
    return;
  }
  await runner.query(
    `INSERT INTO "account_wallet_held_address" ("wallet_id", "chain", "derivation_index", "address", "public_key")
     SELECT $1, a."chain", a."index", a."address", a."key"
     FROM unnest($2::smallint[], $3::int[], $4::text[], $5::text[]) AS a("chain", "index", "address", "key")
     ON CONFLICT ("wallet_id", "chain", "derivation_index") DO NOTHING`,
    [
      walletId,
      addresses.map((entry) => entry.chain),
      addresses.map((entry) => entry.index),
      addresses.map((entry) => entry.address),
      addresses.map((entry) => Buffer.from(entry.publicKey).toString('hex')),
    ],
  );
}

/** Tells the clients of the account that one of its `xpub` wallets changed. */
export async function notifyAccount(runner: Queryable, walletAccountId: string): Promise<void> {
  await runner.query(`SELECT pg_notify('${LIVE_EVENTS_CHANNEL}', $1::text || ':chain')`, [walletAccountId]);
}

/**
 * SQL: the time of a wallet (`account_wallet.extend_at`) was planned by the job `.gaps` because the account's cap of
 * requested addresses stopped it, so it is later than the wallet. The insert of a wallet marks it with its own time, the
 * one of `created_at`.
 */
export const PLANNED = `"extend_at" > "created_at"`;

/** Has the job `.gaps` look at the `xpub` wallets of the account after the commit. */
const EXTEND_LATER = `SELECT "wallet_view_extend"($1::uuid, $2::text)`;

/** The number of addresses a top-up added, or that a cap stopped it. */
export type TopUp = number | 'too-many-addresses';

/**
 * Adds the missing addresses of an `xpub` wallet of the account, inside the caller's transaction and under the
 * account's wallet lock: on each chain (receive 0, change 1) up to {@link XPUB_GAP_LIMIT} unused ones after the last one
 * with a transaction visible to the account (from index 0 on), also when another wallet of the account holds that one.
 * New addresses are requested for the account (`requestWatchedAddresses`); answers `too-many-addresses` and adds
 * nothing when that would pass `cap` or the waiting-request cap (also as soon as more indexes are missing than `cap`),
 * else the number added. An address another wallet of the account holds is left to that wallet
 * and added by the next top-up after that wallet is deleted; until then it is stored for the later requests
 * (`account_wallet_held_address`), so each missing index up to the target is derived once.
 * It derives at most what `request` has left ({@link MOST_DERIVED}). Where more is missing, it adds and stores what it
 * derived and notes the wallet in `request.cut`, and the next top-up goes on behind it: one of a request wakes the job
 * `.gaps` for that in its transaction, and answers `too-many-addresses` at once for a wallet the cap stopped before
 * ({@link PLANNED}), which that job would only find stopped again.
 * A wallet that is not an `xpub` wallet of the account adds nothing. The addresses of a bound device account are not
 * capped. For every derived address, also one another wallet of the account holds, it is stored which key derives it
 * (`./account-key-address`): the account a proof binds the key to owns it (`./device-account`). Its watch row gets the id
 * of the key as well (`btc_watched_address.key_id`), with which a sync marks the coins. What it derives stays in
 * `request` for its rest.
 *
 * A request runs it, so its answer is complete within that bound, and the job `.gaps` of the sync service with `backlog`
 * false as soon as an address of the wallet has its first transaction (`src/sync/bitcoin/wallet-gaps.ts`), so the scan of a used
 * key needs no request to go on. What the job finds in another wallet of the account adds no row, so it sends the live
 * event itself.
 */
export async function topUpXpubWallet(
  runner: Queryable,
  walletAccountId: string,
  walletId: string,
  cap: number,
  request = new RequestAddresses(),
  backlog = true,
): Promise<TopUp> {
  await lockWallets(runner, walletAccountId);
  const [wallet]: { blockchain: string; descriptor: string; planned: boolean | null }[] = await runner.query(
    `SELECT "blockchain", "descriptor", ${PLANNED} AS "planned" FROM "account_wallet"
     WHERE "id" = $1 AND "wallet_account_id" = $2 AND "kind" = 'xpub'`,
    [walletId, walletAccountId],
  );
  if (!wallet) {
    return 0;
  }
  const bound = await isBound(runner, walletId);
  const gaps = await chainGaps(runner, walletId);
  if (gaps.every((gap) => gap.full)) {
    return 0;
  }
  // The descriptor was checked when the wallet was stored, on its blockchain; one of `POST wallets/descriptor` may
  // carry any origin path.
  const network = bitcoinNetwork(wallet.blockchain) as NonNullable<ReturnType<typeof bitcoinNetwork>>;
  const descriptor = parseWalletDescriptor(wallet.descriptor, network, DESCRIPTOR_SCRIPT_TYPES, { anyOrigin: true });
  const addresses = request.of(walletId);
  const stored = await readHeldAddresses(runner, walletId, addresses);
  const derived: KnownAddress[] = [];
  // What is known is looked up at once; every round below looks only at what it derives.
  const known = [...addresses.values()].sort((a, b) => a.index - b.index);
  const looked = new Set(known.map((entry) => entry.address));
  const seenUsed =
    known.length > 0 ? await visiblyUsed(runner, wallet.blockchain, walletAccountId, known) : new Set<string>();
  let cut = false;
  for (const { chain, used: highestUsed, last } of gaps.filter((gap) => !gap.full)) {
    if (cut) {
      break;
    }
    let used = highestUsed;
    const missing: KnownAddress[] = [];
    // Each index is derived and checked once: every round widens the window from where the last one ended.
    let next = 0;
    for (;;) {
      for (const { address, index, chain: of } of known) {
        if (of === chain && index > used && index <= Math.max(used + XPUB_GAP_LIMIT, last) && seenUsed.has(address)) {
          used = index;
        }
      }
      // The end of the gap, or the wallet's last address where a replaced payment took the gap back behind it.
      const end = Math.max(used + XPUB_GAP_LIMIT, last);
      // Every index up to the target the wallet lacks, also below its highest one: an index left to another wallet of
      // the account comes to this wallet once that wallet is gone, so no coins of the key are missed.
      const lacking: { index: number }[] = await runner.query(
        `SELECT i AS "index" FROM generate_series($3::int, $4::int) AS i
         WHERE NOT EXISTS (SELECT 1 FROM "account_wallet_address" f
                           WHERE f."wallet_id" = $1 AND f."chain" = $2 AND f."derivation_index" = i) ORDER BY i`,
        [walletId, chain, next, end],
      );
      next = end + 1;
      // More missing addresses than the cap allows can never be added: refused at once, before more work, so the
      // answer is never one that would miss coins.
      if (!bound && missing.length + lacking.length > cap) {
        return 'too-many-addresses';
      }
      const fresh: KnownAddress[] = [];
      for (const { index } of lacking) {
        if (!addresses.has(derivedKey(chain, index)) && !request.take()) {
          cut = true;
          break;
        }
        const entry = deriveOnce(addresses, descriptor, chain, index);
        missing.push(entry);
        if (!looked.has(entry.address)) {
          fresh.push(entry);
        }
      }
      if (fresh.length === 0) {
        break;
      }
      // An index another wallet of the account holds counts as used as well once the account sees its transaction,
      // so the gap runs from the last used index of the key, whichever wallet holds it.
      const usedElsewhere = await visiblyUsed(runner, wallet.blockchain, walletAccountId, fresh);
      usedElsewhere.forEach((address) => seenUsed.add(address));
      const highest = Math.max(used, ...fresh.filter((entry) => usedElsewhere.has(entry.address)).map((e) => e.index));
      if (cut || highest === used) {
        break;
      }
      used = highest;
    }
    derived.push(...missing);
  }
  if (cut) {
    const stopped = backlog && !bound && wallet.planned === true;
    request.cut.set(walletId, stopped);
    if (stopped) {
      return 'too-many-addresses';
    }
    if (backlog) {
      await runner.query(EXTEND_LATER, [walletAccountId, wallet.blockchain]);
    }
  }
  const keyId = accountKeyId(descriptor.scriptType, descriptorAccountKey(descriptor));
  const states: { address: string; held: boolean; keyed: boolean }[] = await runner.query(
    `SELECT a."address",
       EXISTS (SELECT 1 FROM "account_wallet_address" f
               WHERE f."wallet_account_id" = $1 AND f."blockchain" = $2 AND f."address" = a."address") AS "held",
       EXISTS (SELECT 1 FROM "btc_watched_address" w
               WHERE w."blockchain" = $2 AND w."address" = a."address" AND w."key_id" IS NOT NULL)
         AND EXISTS (SELECT 1 FROM "account_key_address" k
                     WHERE k."blockchain" = $2 AND k."address" = a."address") AS "keyed"
     FROM unnest($3::text[]) AS a("address")`,
    [walletAccountId, wallet.blockchain, derived.map((entry) => entry.address)],
  );
  const held = new Set(states.filter((row) => row.held).map((row) => row.address));
  const adding = derived.filter((entry) => !held.has(entry.address));
  const heldNow = derived.filter(
    (entry) => held.has(entry.address) && !stored.has(derivedKey(entry.chain, entry.index)),
  );
  await storeHeldAddresses(runner, walletId, heldNow);
  if (!backlog && heldNow.length > 0) {
    await notifyAccount(runner, walletAccountId);
  }
  // An address another wallet of the account holds is only requested again to give it its key, once.
  const asking = [
    ...adding.map((entry) => entry.address),
    ...states.filter((row) => row.held && !row.keyed).map((row) => row.address),
  ];
  if (asking.length === 0) {
    return 0;
  }
  // First of all writes, before a row of an address is locked (`lockAccountKey`): whose the addresses are does not depend
  // on any row below. It stays when a cap refuses the top-up, because it is true whether or not the wallet holds them.
  await storeKeyAddresses(runner, wallet.blockchain, keyId, asking);
  const requested = await requestWatchedAddresses(
    runner,
    wallet.blockchain,
    walletAccountId,
    asking,
    bound ? null : cap,
    backlog,
  );
  if (!requested) {
    if (cut) {
      request.cut.set(walletId, true);
    }
    return 'too-many-addresses';
  }
  // The request locked these rows, so a sync of one of the addresses either committed before the statements below read
  // its row, or sees the key and the new address in its last statement (`wallet_address_synced`). Syncs and other requests
  // wait for the rows until this transaction ends: nothing below reads the coins or counts the transactions of an address.
  await runner.query(
    `UPDATE "btc_watched_address" SET "key_id" = $3
     WHERE "blockchain" = $1 AND "address" = ANY($2::text[]) AND "key_id" IS NULL`,
    [wallet.blockchain, asking, keyId],
  );
  // What others had prepared from an address that belongs to the holder of the key from now on.
  await releaseForeignPrepares(runner, wallet.blockchain, keyId, asking);
  // With its public key, so a payment of the bound wallet names the keys of its inputs without deriving them again; not
  // where the address has coins or transactions of an earlier sync that do not carry the key yet: the sync service marks
  // them and then adds the public key (`fillAddressKeys`), until when a payment waits. What the account sees of an
  // address it asked for before is stored as the trigger would.
  await runner.query(
    `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
       "descriptor", "chain", "derivation_index", "public_key", "sync_state", "used", "confirmed_balance",
       "unconfirmed_balance", "tx_count")
     SELECT $1, $2, $3, a."address", $4, $5, a."chain", a."index",
       CASE WHEN w."marked" THEN a."key" END,
       CASE WHEN w."refused" THEN 'refused' WHEN w."visible" AND w."status" = 'synced' THEN 'synced'
         ELSE 'pending' END,
       w."used", CASE WHEN w."visible" THEN w."confirmed_balance" ELSE 0 END,
       CASE WHEN w."visible" THEN w."unconfirmed_balance" ELSE 0 END, w."transactions"
     FROM unnest($6::text[], $7::smallint[], $8::int[], $9::text[]) AS a("address", "chain", "index", "key")
     CROSS JOIN LATERAL (
       SELECT v.*, CASE WHEN v."visible" AND NOT v."refused" THEN v."counted" ELSE 0 END AS "transactions",
         v."visible" AND NOT v."refused" AND EXISTS (
           SELECT 1 FROM "btc_address_transaction" t
           WHERE t."blockchain" = $3 AND t."address" = a."address") AS "used"
       FROM (
         SELECT s."status", s."confirmed_balance", s."unconfirmed_balance", ${rowsMarked('s')} AS "marked",
           CASE WHEN s."rows_synced_at" = s."synced_at" THEN s."rows_tx_count" ELSE 0 END AS "counted",
           COALESCE(${refusedForHistory('s')}, false) AS "refused",
           COALESCE(s."synced_at" >= (
             SELECT r."first_requested_at" FROM "btc_address_request" r
             WHERE r."blockchain" = $3 AND r."wallet_account_id" = $2 AND r."address" = a."address"), false) AS "visible"
         FROM "btc_watched_address" s WHERE s."blockchain" = $3 AND s."address" = a."address" LIMIT 1) v) w`,
    [
      walletId,
      walletAccountId,
      wallet.blockchain,
      descriptor.scriptType,
      wallet.descriptor,
      adding.map((entry) => entry.address),
      adding.map((entry) => entry.chain),
      adding.map((entry) => entry.index),
      adding.map((entry) => Buffer.from(entry.publicKey).toString('hex')),
    ],
  );
  // The gap was measured before the rows were locked. A sync that brought one of the addresses its first transaction in
  // between marked the address, but the job `.gaps` may have followed that mark before this request or wallet is committed.
  // So it is looked at again, and the job goes on behind it, woken by this transaction. A new wallet, whose top-up may lock
  // nothing, is marked with its insert (`wallet_view_xpub_added`).
  const usedNow = await visiblyUsed(runner, wallet.blockchain, walletAccountId, derived);
  if ([...usedNow].some((address) => !seenUsed.has(address))) {
    await runner.query(EXTEND_LATER, [walletAccountId, wallet.blockchain]);
  }
  return adding.length;
}

/**
 * Per chain of an `xpub` wallet its last index with a transaction the account sees (`used`) and its last index (`last`),
 * each -1 without one, and whether the wallet holds every index up to {@link XPUB_GAP_LIMIT} after the used one and up to
 * its last one, so a top-up adds nothing. The gap goes back with a replaced payment and the addresses stay, so an index
 * missing among them (left to another wallet of the account) counts wherever it is. An address counts as used
 * only once it is visible to the account (synced after the account first asked for it, as `POST account` answers it):
 * rows another account's watch brought earlier tell this account nothing, so the number of addresses never tells whether
 * someone else watches the key. It walks the unique index of chain and index: down over the unused end to the last used
 * one, and once over the entries of the chain to count them; it reads no other table.
 */
async function chainGaps(
  runner: Queryable,
  walletId: string,
): Promise<{ chain: AddressChain; used: number; last: number; full: boolean }[]> {
  return runner.query(
    `SELECT c."chain", u."index" AS "used", h."last", h."count" = GREATEST(u."index" + $2::int, h."last") + 1 AS "full"
     FROM (VALUES (0), (1)) AS c("chain")
     CROSS JOIN LATERAL (
       SELECT count(*) AS "count", COALESCE(max(f."derivation_index"), -1) AS "last" FROM "account_wallet_address" f
       WHERE f."wallet_id" = $1 AND f."chain" = c."chain") h
     CROSS JOIN LATERAL (
       SELECT COALESCE((SELECT f."derivation_index" FROM "account_wallet_address" f
                        WHERE f."wallet_id" = $1 AND f."chain" = c."chain" AND f."used"
                        ORDER BY f."derivation_index" DESC LIMIT 1), -1) AS "index") u
     ORDER BY c."chain"`,
    [walletId, XPUB_GAP_LIMIT],
  );
}

/** Whether the `xpub` wallet holds every address of its gap ({@link chainGaps}), so a top-up adds nothing. */
export async function isGapFull(runner: Queryable, walletId: string): Promise<boolean> {
  return (await chainGaps(runner, walletId)).every((gap) => gap.full);
}

/**
 * {@link topUpXpubWallet} in a transaction of its own; none, and no lock, for a wallet whose gap is full
 * ({@link chainGaps}), as almost every request finds it.
 */
export async function fillXpubGap(
  dataSource: DataSource,
  walletAccountId: string,
  walletId: string,
  cap: number,
  request?: RequestAddresses,
): Promise<TopUp> {
  if (await isGapFull(dataSource, walletId)) {
    return 0;
  }
  return dataSource.transaction((manager) => topUpXpubWallet(manager, walletAccountId, walletId, cap, request));
}

/**
 * A wallet of `account_wallet`: an `xpub` wallet, `partial` while the job `.gaps` still adds addresses of it a top-up left
 * out ({@link RequestAddresses.cut}), or the fixed addresses of one of another kind.
 */
export type AccountWallet = { xpub: XpubWallet; partial?: boolean } | { fixed: string[] };

/** Whether an answer from the wallet's addresses may miss coins, because the job `.gaps` still adds some. */
export const isPartial = (wallet: AccountWallet | null): boolean =>
  wallet !== null && 'xpub' in wallet && wallet.partial === true;

/**
 * What the account view and the balance history answer for a wallet of `account_wallet` of the account: the `xpub`
 * wallet, topped up first ({@link topUpXpubWallet}), or the fixed addresses of an address or private-key wallet
 * (`ChainStore.fixedAddresses`); null for any other wallet. 409 `TooManyAddresses` when the account's cap of requested
 * addresses stops the top-up, 404 `DescriptorNotRegistered` for such a wallet without an address of the blockchain (or
 * of the script type).
 */
export async function accountWallet(
  store: ChainStore,
  blockchain: string,
  walletAccountId: string,
  wallet: WalletSelector,
): Promise<AccountWallet | null> {
  // The passkey wallet has no fixed addresses.
  const id = wallet.importId;
  if (id === null) {
    return null;
  }
  const request = new RequestAddresses();
  const added = await fillXpubGap(
    store.dataSource(),
    walletAccountId,
    id,
    MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
    request,
  );
  if (added === 'too-many-addresses') {
    // Coins on the addresses it cannot derive would be missing: no answer that looks complete.
    throw walletError(409, 'TooManyAddresses');
  }
  const xpub = await store.xpubWallet(walletAccountId, id);
  if (xpub) {
    if (xpub.blockchain !== blockchain || (wallet.scriptType ?? xpub.scriptType) !== xpub.scriptType) {
      throw walletError(404, 'DescriptorNotRegistered');
    }
    return { xpub, partial: request.cut.has(id) };
  }
  const fixed = await store.fixedAddresses(blockchain, walletAccountId, { ...wallet, importId: id });
  if (fixed === undefined) {
    return null;
  }
  if (fixed.length === 0) {
    throw walletError(404, 'DescriptorNotRegistered');
  }
  return { fixed };
}

/**
 * The reads of `account` and `balance-history` on the snapshot of `chain`: of an `xpub` wallet, of given or fixed
 * addresses (`given`, with those not synced since the account first asked for them in `fresh`), or of the descriptors of
 * the wallet; 404 `DescriptorNotRegistered` without one.
 */
export async function walletReads(
  chain: ChainStore,
  blockchain: string,
  walletAccountId: string,
  wallet: WalletSelector,
  from: { stored: AccountWallet | null; given: readonly string[] | null; fresh: ReadonlySet<string> },
): Promise<WalletReads> {
  if (from.stored && 'xpub' in from.stored) {
    const reads = await chain.xpubReads(walletAccountId, from.stored.xpub);
    // Without an address of its own the wallet was deleted meanwhile, or other wallets of the account hold all of them.
    if (reads.addresses.length === 0 && !(await chain.xpubWallet(walletAccountId, wallet.importId as string))) {
      throw walletError(404, 'DescriptorNotRegistered');
    }
    return reads;
  }
  if (from.given) {
    return chain.addressReads(blockchain, from.given, from.fresh);
  }
  if ((await chain.countDescriptors(blockchain, walletAccountId, wallet)) === 0) {
    throw walletError(404, 'DescriptorNotRegistered');
  }
  const addresses = await chain.descriptorAddresses(blockchain, walletAccountId, wallet);
  return chain.addressReads(blockchain, addresses, from.fresh);
}
