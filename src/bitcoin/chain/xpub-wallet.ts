import { walletError } from '../../common/wallet-error';
import { Queryable } from '../../database/read-snapshot';
import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT } from '../bitcoin-limits';
import { bitcoinNetwork } from '../bitcoin-network';
import { ChainStore, WalletSelector, requestWatchedAddresses } from './chain.store';
import { claimBoundAddresses, lockBinding } from './device-account';
import { AddressChain, DESCRIPTOR_SCRIPT_TYPES, deriveAddress, parseWalletDescriptor } from './wallet-descriptor';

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

/**
 * Adds the missing addresses of an `xpub` wallet of the account, inside the caller's transaction and under the
 * account's wallet lock: on each chain (receive 0, change 1) up to {@link XPUB_GAP_LIMIT} unused ones after the last one
 * with a transaction visible to the account (from index 0 on), also when another wallet of the account holds that one.
 * New addresses are requested for the account (`requestWatchedAddresses`); answers `too-many-addresses` and adds
 * nothing when that would pass `cap` or the waiting-request cap (also as soon as more indexes are missing than `cap`),
 * else the number added. An address another wallet of the account holds is left to that wallet
 * and added by the next top-up after that wallet is deleted (every missing index up to the target is derived).
 * A wallet that is not an `xpub` wallet of the account adds nothing. The addresses of a bound device account are not
 * capped, and the account owns each of them, also one another wallet of the account holds (`claimBoundAddresses`).
 */
export async function topUpXpubWallet(
  runner: Queryable,
  walletAccountId: string,
  walletId: string,
  cap: number,
): Promise<number | 'too-many-addresses'> {
  await lockWallets(runner, walletAccountId);
  const [wallet]: { blockchain: string; descriptor: string }[] = await runner.query(
    `SELECT "blockchain", "descriptor" FROM "account_wallet"
     WHERE "id" = $1 AND "wallet_account_id" = $2 AND "kind" = 'xpub'`,
    [walletId, walletAccountId],
  );
  if (!wallet) {
    return 0;
  }
  const bound = await lockBinding(runner, walletId);
  // An address counts as used only once it is visible to the account (synced after the account first asked for it,
  // as `POST account` answers it): rows another account's watch brought earlier tell this account nothing, so the
  // number of addresses never tells whether someone else watches the key.
  const chains: { chain: number; have: number[]; used: number | null }[] = await runner.query(
    `SELECT f."chain", array_agg(f."derivation_index") AS "have",
       max(f."derivation_index") FILTER (WHERE EXISTS (
         SELECT 1 FROM "btc_address_transaction" a WHERE a."blockchain" = f."blockchain" AND a."address" = f."address")
         AND EXISTS (
         SELECT 1 FROM "btc_watched_address" w
         JOIN "btc_address_request" r
           ON r."blockchain" = w."blockchain" AND r."address" = w."address" AND r."wallet_account_id" = f."wallet_account_id"
         WHERE w."blockchain" = f."blockchain" AND w."address" = f."address" AND w."synced_at" >= r."first_requested_at"))
         AS "used"
     FROM "account_wallet_address" f WHERE f."wallet_id" = $1 GROUP BY f."chain"`,
    [walletId],
  );
  // The descriptor was checked when the wallet was stored, on its blockchain; one of `POST wallets/descriptor` may
  // carry any origin path.
  const network = bitcoinNetwork(wallet.blockchain) as NonNullable<ReturnType<typeof bitcoinNetwork>>;
  const descriptor = parseWalletDescriptor(wallet.descriptor, network, DESCRIPTOR_SCRIPT_TYPES, { anyOrigin: true });
  const derived: { address: string; chain: AddressChain; index: number }[] = [];
  for (const chain of [0, 1] as const) {
    const row = chains.find((entry) => Number(entry.chain) === chain);
    // Every index up to the target the wallet lacks, also below its highest one: an index left to another wallet of
    // the account comes to this wallet once that wallet is gone, so no coins of the key are missed.
    const have = new Set((row?.have ?? []).map(Number));
    let used = row?.used === null || row?.used === undefined ? -1 : Number(row.used);
    const missing: { address: string; chain: AddressChain; index: number }[] = [];
    // Each index is derived and checked once: every round widens the window from where the last one ended.
    let next = 0;
    for (;;) {
      const fresh: { address: string; chain: AddressChain; index: number }[] = [];
      for (; next <= used + XPUB_GAP_LIMIT; next++) {
        if (!have.has(next)) {
          fresh.push({ address: deriveAddress(descriptor, chain, next).address, chain, index: next });
        }
      }
      missing.push(...fresh);
      // More missing addresses than the cap allows can never be added: refused at once, before more work, so the
      // answer is never one that would miss coins.
      if (!bound && missing.length > cap) {
        return 'too-many-addresses';
      }
      if (fresh.length === 0) {
        break;
      }
      // An index another wallet of the account holds counts as used as well once the account sees its transaction,
      // so the gap runs from the last used index of the key, whichever wallet holds it.
      const usedElsewhere = await visiblyUsed(runner, wallet.blockchain, walletAccountId, fresh);
      const highest = Math.max(used, ...fresh.filter((entry) => usedElsewhere.has(entry.address)).map((e) => e.index));
      if (highest === used) {
        break;
      }
      used = highest;
    }
    derived.push(...missing);
  }
  if (bound && derived.length > 0) {
    await claimBoundAddresses(
      runner,
      wallet.blockchain,
      walletAccountId,
      walletId,
      derived.map((entry) => entry.address),
    );
  }
  const free: { address: string }[] = await runner.query(
    `SELECT a."address" FROM unnest($3::text[]) AS a("address")
     WHERE NOT EXISTS (SELECT 1 FROM "account_wallet_address" f
                       WHERE f."wallet_account_id" = $1 AND f."blockchain" = $2 AND f."address" = a."address")`,
    [walletAccountId, wallet.blockchain, derived.map((entry) => entry.address)],
  );
  const adding = derived.filter((entry) => free.some((row) => row.address === entry.address));
  if (adding.length === 0) {
    return 0;
  }
  const requested = await requestWatchedAddresses(
    runner,
    wallet.blockchain,
    walletAccountId,
    adding.map((entry) => entry.address),
    bound ? null : cap,
  );
  if (!requested) {
    return 'too-many-addresses';
  }
  for (const entry of adding) {
    await runner.query(
      `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
         "descriptor", "chain", "derivation_index") VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        walletId,
        walletAccountId,
        wallet.blockchain,
        entry.address,
        descriptor.scriptType,
        wallet.descriptor,
        entry.chain,
        entry.index,
      ],
    );
  }
  return adding.length;
}

/**
 * The fixed addresses the account view and the balance history answer for a wallet of `account_wallet` of the account
 * (`ChainStore.fixedAddresses`; an `xpub` wallet is topped up first, see {@link topUpXpubWallet}), null for any other
 * wallet; 409 `TooManyAddresses` when the account's cap of requested addresses stops the top-up, 404
 * `DescriptorNotRegistered` for such a wallet without an address of the blockchain (or of the script type).
 */
export async function walletFixedAddresses(
  store: ChainStore,
  blockchain: string,
  walletAccountId: string,
  wallet: WalletSelector,
): Promise<string[] | null> {
  // The passkey wallet has no fixed addresses.
  const id = wallet.importId;
  if (id === null) {
    return null;
  }
  const added = await store.inTransaction((runner) =>
    topUpXpubWallet(runner, walletAccountId, id, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT),
  );
  if (added === 'too-many-addresses') {
    // Coins on the addresses it cannot derive would be missing: no answer that looks complete.
    throw walletError(409, 'TooManyAddresses');
  }
  const fixed = await store.fixedAddresses(blockchain, walletAccountId, { ...wallet, importId: id });
  if (fixed === undefined) {
    return null;
  }
  if (fixed.length === 0) {
    throw walletError(404, 'DescriptorNotRegistered');
  }
  return fixed;
}
