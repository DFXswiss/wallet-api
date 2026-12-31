import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { storeKeyAddresses } from '../bitcoin/chain/account-key-address';
import { refusedForHistory } from '../bitcoin/chain/address-request';
import {
  CHAIN_DESCRIPTOR_ADVISORY_LOCK,
  MULTISIG_DESCRIPTOR_PREFIX,
  newAddressRequests,
  requestWatchedAddresses,
} from '../bitcoin/chain/chain.store';
import { spendWallet } from '../bitcoin/bitcoin-send.store';
import { BoundKey, bindDeviceAccount, releaseForeignPrepares, releaseKey } from '../bitcoin/chain/device-account';
import { RequestAddresses, fillXpubGap, lockWallets, topUpXpubWallet } from '../bitcoin/chain/xpub-wallet';
import { BITCOIN_PREPARE_ADVISORY_LOCK, spendLockedTransaction } from '../bitcoin/spend-lock';
import { readSnapshot } from '../database/read-snapshot';
import { WALLET_GAPS_CHANNEL } from '../migrations/1799470000000-DeviceAccounts';
import type { FixedAddress } from './wallet-keys';

/** Kinds of `account_wallet`; the passkey wallet and the imported seeds have tables of their own. */
export type StoredWalletKind = 'private-key' | 'xpub' | 'address';

/** One row of `account_wallet`; `descriptor` is the account descriptor of an `xpub` wallet, else null. */
export type WalletRow = {
  id: string;
  kind: StoredWalletKind;
  blockchain: string;
  descriptor: string | null;
  createdAt: Date;
  /** The name of an `xpub` or `address` wallet (feature `walletNames`), else null. */
  name: string | null;
  /** When the first scan of an `xpub` wallet ended; null before that and for the other kinds. */
  scannedAt: Date | null;
  /** True for an `xpub` wallet a proof of its key bound to the account (`account_wallet_binding`). */
  bound: boolean;
};

/** An `xpub` wallet of the account as its proof needs it. */
export type XpubWalletRow = { id: string; blockchain: string; descriptor: string; accountKey: string };

/** An open challenge of a proof; a client signs the message made of its nonce. */
export type ProofChallenge = { id: string; nonce: string; expiresAt: Date };

/** Open challenges one wallet account may hold. */
export const MAX_OPEN_PROOF_CHALLENGES = 5;

/** A registered descriptor of the account (passkey wallet or imported seed) with the sync state of its addresses. */
export type WalletDescriptorRow = {
  id: string;
  /** The imported seed it belongs to; null for the passkey wallet. */
  wallet: string | null;
  blockchain: string;
  descriptor: string;
  scannedAt: Date | null;
  /** Its derived addresses that are not synced (`pending` or `error`), and those in `error`. */
  unsynced: number;
  errors: number;
};

/** A fixed address of a wallet of the account with the sync state its account sees. */
export type WalletAddressRow = FixedAddress & {
  wallet: string;
  blockchain: string;
  /** Receive (0) or change (1) and the index of an address derived for an `xpub` wallet; null otherwise. */
  chain: number | null;
  index: number | null;
  /** `pending`, `synced`, or `error` of the watch row; null when the sync service has no row for it (yet). */
  status: 'pending' | 'synced' | 'error' | null;
  /** True once the sync service synced it after the account first asked for it (README, `POST account`). */
  visible: boolean;
  /**
   * True when the sync service refused the address for its long history (`refusedForHistory`, as the portfolio reads
   * it): it reads the address no more, also when it synced it before, so its wallet answers `error` instead of
   * `syncing` for good. The refusal is a property of the address that every account asking for it gets, so it tells
   * nothing about another account; a failure of another kind stays `syncing` until the address is visible.
   */
  refused: boolean;
  /** True when it is visible and has a transaction, in the mempool or in a block. */
  used: boolean;
};

/** What the account sees of one candidate's addresses (`WalletsStore.candidateStates`); amounts in satoshis. */
export type CandidateState = {
  syncing: boolean;
  /** One of its addresses was refused for its long history: in use, though its transactions are not kept. */
  refused: boolean;
  txCount: number;
  confirmed: number;
  unconfirmed: number;
};

/** Addresses this service derived, and the id of the account key they come from (`accountKeyId`). */
export type DerivedByKey = { keyId: string; addresses: readonly string[] };

/** An `xpub` wallet an address of a removed wallet comes to, with one address it holds itself, if any. */
export type Heir = { id: string; blockchain: string; address: string | null };

/** Why a write stored nothing. */
export type WalletRefusal = 'too-many' | 'too-many-addresses' | 'address-in-wallet' | 'registered-in-account';

const UNIQUE_VIOLATION = '23505';

/** Ends a transaction of this store with a refusal, so nothing it wrote stays. */
class Refused extends Error {
  constructor(readonly refusal: WalletRefusal) {
    super(refusal);
  }
}

const REFUSALS: ReadonlySet<string> = new Set<WalletRefusal>([
  'too-many',
  'too-many-addresses',
  'address-in-wallet',
  'registered-in-account',
]);

function isRefusal(value: string): value is WalletRefusal {
  return REFUSALS.has(value);
}

/**
 * The wallets of a wallet account in the database of this service (README, section "Wallets"): the rows of
 * `account_wallet` and `account_wallet_address`, and the reads of the wallet list. It reaches nothing but the database;
 * the sync service watches the addresses.
 */
@Injectable()
export class WalletsStore {
  constructor(private readonly dataSource: DataSource) {}

  /** The account's rows of `account_wallet`, oldest first. */
  async wallets(walletAccountId: string): Promise<WalletRow[]> {
    return this.dataSource.query(
      `SELECT a."id", a."kind", a."blockchain", a."descriptor", a."created_at" AS "createdAt", a."name",
         a."scanned_at" AS "scannedAt",
         EXISTS (SELECT 1 FROM "account_wallet_binding" b WHERE b."wallet_id" = a."id") AS "bound"
       FROM "account_wallet" a WHERE a."wallet_account_id" = $1 ORDER BY a."created_at", a."id"`,
      [walletAccountId],
    );
  }

  /** When the wallet account, and so its passkey wallet, was created. */
  async accountCreatedAt(walletAccountId: string): Promise<Date> {
    const [row] = await this.dataSource.query(
      `SELECT "created_at" AS "createdAt" FROM "wallet_account" WHERE "id" = $1`,
      [walletAccountId],
    );
    return row.createdAt;
  }

  /**
   * Every registered descriptor of the account's passkey wallet and imported seeds, oldest first, with the counts of its
   * unsynced addresses. A DFX Ultra descriptor (`wsh(`, `src/bitcoin/ultra/`) is a wallet of its own, not of this list:
   * it has no encrypted secret either, but it is not the passkey wallet's.
   */
  async descriptors(walletAccountId: string): Promise<WalletDescriptorRow[]> {
    const rows = await this.dataSource.query(
      `SELECT d."id", d."encrypted_secret_id" AS "wallet", d."blockchain", d."descriptor", d."scanned_at" AS "scannedAt",
         count(w."address") FILTER (WHERE w."status" <> 'synced') AS "unsynced",
         count(w."address") FILTER (WHERE w."status" = 'error') AS "errors"
       FROM "btc_wallet_descriptor" d
       LEFT JOIN "btc_watched_address" w ON w."descriptor_id" = d."id"
       WHERE d."wallet_account_id" = $1 AND d."descriptor" NOT LIKE '${MULTISIG_DESCRIPTOR_PREFIX}'
       GROUP BY d."id" ORDER BY d."created_at", d."id"`,
      [walletAccountId],
    );
    return rows.map((row: WalletDescriptorRow) => ({
      ...row,
      unsynced: Number(row.unsynced),
      errors: Number(row.errors),
    }));
  }

  /**
   * Every fixed address of the account's wallets, with the state its account sees: visible once synced after the
   * account's first request of it, as in `POST account` (an address the account's own descriptor derives is visible at
   * once, like there). An address of a private-key wallet that an own descriptor of the account derives (the passkey
   * wallet or a seed registered after the private key) belongs to that descriptor's wallet, as it spends there
   * (`spendWallet`), and is left out. What the account sees of a synced address of an `xpub` wallet is stored with it
   * (`sync_state`, `used`), so a device account of thousands of addresses is read from one table. Every other address
   * takes one primary-key lookup in each table: `LIMIT 1` keeps the planner from reading a whole table.
   */
  async addresses(walletAccountId: string): Promise<WalletAddressRow[]> {
    const rows: WalletAddressRow[] = await this.dataSource.query(
      `SELECT f."wallet_id" AS "wallet", f."blockchain", f."address", f."script_type" AS "scriptType", f."descriptor",
         f."chain", f."derivation_index" AS "index", f."sync_state" AS "status", true AS "visible", false AS "refused",
         f."used"
       FROM "account_wallet_address" f WHERE f."wallet_account_id" = $1 AND f."sync_state" = 'synced'
       UNION ALL
       SELECT f."wallet_id" AS "wallet", f."blockchain", f."address", f."script_type" AS "scriptType", f."descriptor",
         f."chain", f."derivation_index" AS "index", w."status",
         (COALESCE(w."synced_at" >= r."first_requested_at", false) OR w."own_descriptor") IS TRUE AS "visible",
         COALESCE(${refusedForHistory('w')}, false) AS "refused", t."used" IS NOT NULL AS "used"
       FROM "account_wallet_address" f
       JOIN "account_wallet" a ON a."id" = f."wallet_id"
       LEFT JOIN LATERAL (
         SELECT s."status", s."last_error", s."synced_at",
           (SELECT d."wallet_account_id" FROM "btc_wallet_descriptor" d WHERE d."id" = s."descriptor_id")
             = f."wallet_account_id" AS "own_descriptor"
         FROM "btc_watched_address" s
         WHERE s."blockchain" = f."blockchain" AND s."address" = f."address" LIMIT 1) w ON true
       LEFT JOIN LATERAL (
         SELECT s."first_requested_at" FROM "btc_address_request" s
         WHERE s."blockchain" = f."blockchain" AND s."wallet_account_id" = f."wallet_account_id"
           AND s."address" = f."address" LIMIT 1) r ON true
       LEFT JOIN LATERAL (
         SELECT true AS "used" FROM "btc_address_transaction" s
         WHERE s."blockchain" = f."blockchain" AND s."address" = f."address" LIMIT 1) t ON true
       WHERE f."wallet_account_id" = $1 AND f."sync_state" <> 'synced'
         AND NOT (a."kind" = 'private-key' AND w."own_descriptor" IS TRUE)
       ORDER BY "wallet", "blockchain", "chain" NULLS FIRST, "index", "address"`,
      [walletAccountId],
    );
    // What another account's watch brought before the account sees the address tells it nothing.
    return rows.map((row) => ({ ...row, used: row.used && row.visible }));
  }

  /** Stores that the first scan of these `xpub` wallets ended; an earlier mark stays. */
  async markScanned(walletAccountId: string, ids: readonly string[]): Promise<void> {
    await this.dataSource.query(
      `UPDATE "account_wallet" SET "scanned_at" = now()
       WHERE "wallet_account_id" = $1 AND "id" = ANY($2::uuid[]) AND "scanned_at" IS NULL`,
      [walletAccountId, ids],
    );
  }

  /** The `xpub` wallet of the account with that id, or undefined (also for another account's id). */
  async xpubWallet(walletAccountId: string, id: string): Promise<XpubWalletRow | undefined> {
    const [row] = await this.dataSource.query(
      `SELECT "id", "blockchain", "descriptor", "account_key" AS "accountKey" FROM "account_wallet"
       WHERE "id" = $1 AND "wallet_account_id" = $2 AND "kind" = 'xpub'`,
      [id, walletAccountId],
    );
    return row;
  }

  /**
   * Stores a new challenge for a proof of the registration `descriptor`, valid for `lifetimeSeconds` by the database
   * clock. With {@link MAX_OPEN_PROOF_CHALLENGES} open ones it stores nothing and answers the seconds until the first of
   * them expires. Under the account's lock of its wallets, so parallel requests cannot pass the limit.
   */
  async createProofChallenge(
    walletAccountId: string,
    blockchain: string,
    descriptor: string,
    lifetimeSeconds: number,
  ): Promise<ProofChallenge | { retryAfter: number }> {
    return this.dataSource.transaction(async (manager) => {
      await lockWallets(manager, walletAccountId);
      await manager.query(
        `DELETE FROM "key_proof_challenge" WHERE "wallet_account_id" = $1 AND "expires_at" <= clock_timestamp()`,
        [walletAccountId],
      );
      const [open]: { count: number; seconds: number }[] = await manager.query(
        `SELECT count(*)::int AS "count",
           ceil(extract(epoch FROM min("expires_at") - clock_timestamp()))::int AS "seconds"
         FROM "key_proof_challenge" WHERE "wallet_account_id" = $1`,
        [walletAccountId],
      );
      if (open.count >= MAX_OPEN_PROOF_CHALLENGES) {
        return { retryAfter: Math.max(1, open.seconds) };
      }
      const [row]: ProofChallenge[] = await manager.query(
        `INSERT INTO "key_proof_challenge" ("wallet_account_id", "blockchain", "descriptor", "nonce", "expires_at")
         VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(secs => $5::int))
         RETURNING "id", "nonce", "expires_at" AS "expiresAt"`,
        [walletAccountId, blockchain, descriptor, randomBytes(16).toString('hex'), lifetimeSeconds],
      );
      return row;
    });
  }

  /** The nonce of an open challenge of the account for exactly this registration, or undefined. */
  async proofNonce(walletAccountId: string, wallet: XpubWalletRow, challengeId: string): Promise<string | undefined> {
    const [row]: { nonce: string }[] = await this.dataSource.query(
      `SELECT "nonce" FROM "key_proof_challenge"
       WHERE "id" = $1 AND "wallet_account_id" = $2 AND "blockchain" = $3 AND "descriptor" = $4
         AND "expires_at" > clock_timestamp()`,
      [challengeId, walletAccountId, wallet.blockchain, wallet.descriptor],
    );
    return row?.nonce;
  }

  /**
   * Uses up the challenge of a verified proof and binds the wallet (`bindDeviceAccount`), in one transaction under the
   * account's prepare lock, the spend lock of the blockchain and the account's wallet lock, so no payment of its
   * addresses is prepared or queued meanwhile. `challenge-invalid` when the challenge was used or expired meanwhile,
   * `not-found` when the wallet was deleted meanwhile; neither changes anything. 503 `SpendLockBusy`.
   */
  async bindDevice(
    walletAccountId: string,
    wallet: XpubWalletRow,
    challengeId: string,
  ): Promise<true | 'challenge-invalid' | 'not-found'> {
    return spendLockedTransaction(this.dataSource, wallet.blockchain, walletAccountId, async (manager) => {
      await lockWallets(manager, walletAccountId);
      const found: unknown[] = await manager.query(
        `SELECT 1 FROM "account_wallet" WHERE "id" = $1 AND "wallet_account_id" = $2`,
        [wallet.id, walletAccountId],
      );
      if (found.length === 0) {
        return 'not-found';
      }
      // TypeORM answers a DELETE on Postgres as [rows, count].
      const [, used]: [unknown[], number] = await manager.query(
        `DELETE FROM "key_proof_challenge"
         WHERE "id" = $1 AND "wallet_account_id" = $2 AND "blockchain" = $3 AND "descriptor" = $4
           AND "expires_at" > clock_timestamp()`,
        [challengeId, walletAccountId, wallet.blockchain, wallet.descriptor],
      );
      if (used === 0) {
        return 'challenge-invalid';
      }
      await bindDeviceAccount(manager, { ...wallet, walletAccountId });
      return true;
    });
  }

  /**
   * Keeps the gap limit of every `xpub` wallet of the account (`fillXpubGap`), each in a transaction of its own,
   * as far as the account's cap of requested addresses allows: a wallet the cap stops keeps the addresses it has, and
   * its id is answered. What it derives stays in `derived` for the rest of the request. `only` names the wallets, all of
   * them when null.
   */
  async topUpXpubWallets(
    walletAccountId: string,
    cap: number,
    derived = new RequestAddresses(),
    only: readonly string[] | null = null,
  ): Promise<Set<string>> {
    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT "id" FROM "account_wallet" WHERE "wallet_account_id" = $1 AND "kind" = 'xpub'
         AND ($2::uuid[] IS NULL OR "id" = ANY($2)) ORDER BY "created_at", "id"`,
      [walletAccountId, only],
    );
    const stopped = new Set<string>();
    for (const { id } of rows) {
      const added = await fillXpubGap(this.dataSource, walletAccountId, id, cap, derived.of(id));
      if (added === 'too-many-addresses') {
        stopped.add(id);
      }
    }
    return stopped;
  }

  /**
   * The `xpub` wallets of the account whose key derives an address the wallet `id` holds as a given one (an address or a
   * private-key wallet), so it comes to them when that wallet goes. The key of a wallet is the one of any address it holds
   * (`address`, null for a wallet that holds none, which is answered as well).
   */
  async heirs(walletAccountId: string, id: string): Promise<Heir[]> {
    return this.dataSource.query(
      `SELECT a."id", a."blockchain", o."address" FROM "account_wallet" a
       LEFT JOIN LATERAL (
         SELECT g."address", k."key_id" FROM "account_wallet_address" g
         JOIN "account_key_address" k ON k."blockchain" = g."blockchain" AND k."address" = g."address"
         WHERE g."wallet_id" = a."id" AND g."chain" IS NOT NULL LIMIT 1) o ON true
       WHERE a."wallet_account_id" = $1 AND a."kind" = 'xpub' AND EXISTS (
         SELECT 1 FROM "account_wallet_address" f
         JOIN "account_key_address" k ON k."blockchain" = f."blockchain" AND k."address" = f."address"
         WHERE f."wallet_id" = $2 AND f."wallet_account_id" = $1 AND f."chain" IS NULL
           AND f."blockchain" = a."blockchain" AND (o."key_id" IS NULL OR k."key_id" = o."key_id"))`,
      [walletAccountId, id],
    );
  }

  /**
   * After the removal: has the `xpub` wallets ({@link heirs}) extended by the addresses that are free now. The job `.gaps`
   * of the sync service does it (`btc_watched_address.gaps_left`, migration `1799470000000-DeviceAccounts`), because such
   * a wallet can derive hundreds of addresses other wallets hold; a wallet without an address to mark is extended here.
   */
  async passOn(walletAccountId: string, heirs: readonly Heir[], cap: number): Promise<void> {
    const marked = heirs.filter((heir) => heir.address !== null);
    if (marked.length > 0) {
      await this.dataSource.query(
        `WITH "first" AS (
           SELECT w."blockchain", w."address" FROM "btc_watched_address" w
           JOIN unnest($1::text[], $2::text[]) AS h("blockchain", "address")
             ON h."blockchain" = w."blockchain" AND h."address" = w."address"
           ORDER BY w."blockchain", w."address" FOR NO KEY UPDATE OF w
         ), "marked" AS (
           UPDATE "btc_watched_address" w SET "gaps_left" = gen_random_uuid() FROM "first" f
           WHERE w."blockchain" = f."blockchain" AND w."address" = f."address" RETURNING w."blockchain")
         SELECT pg_notify($3, m."blockchain") FROM "marked" m`,
        [marked.map((heir) => heir.blockchain), marked.map((heir) => heir.address), WALLET_GAPS_CHANNEL],
      );
    }
    const empty = heirs.filter((heir) => heir.address === null).map((heir) => heir.id);
    if (empty.length > 0) {
      await this.topUpXpubWallets(walletAccountId, cap, undefined, empty);
    }
  }

  /**
   * Stores which key derives these addresses before the caller hands one of them out, for an address no row of the wallet
   * holds: the one after a transaction that came between the top-up and the read, or one another wallet of the account
   * holds. It is committed with the end of what others had prepared from them (`releaseForeignPrepares`), so the account
   * the key is bound to owns the address before anybody learns it. Nothing is written for addresses stored already.
   */
  async storeDerived(blockchain: string, { keyId, addresses }: DerivedByKey): Promise<void> {
    const missing: { address: string }[] = await this.dataSource.query(
      `SELECT a."address" FROM unnest($2::text[]) AS a("address")
       WHERE NOT EXISTS (SELECT 1 FROM "account_key_address" k
                         WHERE k."blockchain" = $1 AND k."address" = a."address")`,
      [blockchain, addresses],
    );
    if (missing.length === 0) {
      return;
    }
    const list = missing.map((row) => row.address);
    await this.dataSource.transaction(async (manager) => {
      await storeKeyAddresses(manager, blockchain, keyId, list);
      await releaseForeignPrepares(manager, blockchain, keyId, list);
    });
  }

  /** The number of the account's watch-only wallets (`xpub` and `address`), read in `manager`. */
  private async countWatchWallets(manager: EntityManager, walletAccountId: string): Promise<number> {
    const [row] = await manager.query(
      `SELECT count(*)::int AS "count" FROM "account_wallet"
       WHERE "wallet_account_id" = $1 AND "kind" IN ('xpub', 'address')`,
      [walletAccountId],
    );
    return row.count;
  }

  /**
   * Inserts the wallet row and its fixed addresses and asks the sync service to watch them, in `manager` (the caller's
   * transaction). Refuses (`Refused`) an address another wallet of the account holds already, and an account whose
   * requests would pass `cap` or the waiting-request cap (`requestWatchedAddresses`). A private-key wallet is also
   * refused an address the account's own descriptor derives (the passkey wallet or an imported seed): it would split
   * one wallet's coins into two. An earlier signed spend of the account from the address (`btc_address_owner`, which is
   * never deleted) does not refuse it: it proves only that the account holds the key, also when the spend was the
   * private-key wallet's own before it was deleted, and such an address spends for the private-key wallet
   * (`spendWallet`).
   */
  private async insertFixed(
    manager: EntityManager,
    walletAccountId: string,
    wallet: { id?: string; kind: StoredWalletKind; blockchain: string; secretId?: string; name?: string | null },
    addresses: readonly FixedAddress[],
    cap: number,
  ): Promise<string> {
    const list = addresses.map((entry) => entry.address);
    const [{ id }] = await manager.query(
      `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "encrypted_secret_id", "name")
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6) RETURNING "id"`,
      [
        wallet.id ?? null,
        walletAccountId,
        wallet.kind,
        wallet.blockchain,
        wallet.secretId ?? null,
        wallet.name ?? null,
      ],
    );
    const taken: unknown[] = await manager.query(
      `SELECT 1 FROM "account_wallet_address"
       WHERE "wallet_account_id" = $1 AND "blockchain" = $2 AND "address" = ANY($3::text[])
       UNION ALL
       SELECT 1 FROM "btc_watched_address" w JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
       WHERE $4::boolean AND d."wallet_account_id" = $1 AND w."blockchain" = $2 AND w."address" = ANY($3::text[])`,
      [walletAccountId, wallet.blockchain, list, wallet.kind === 'private-key'],
    );
    if (taken.length > 0) {
      throw new Refused('address-in-wallet');
    }
    // Requested first, so the new addresses count as new requests of the account.
    if (!(await requestWatchedAddresses(manager, wallet.blockchain, walletAccountId, list, cap))) {
      throw new Refused('too-many-addresses');
    }
    for (const entry of addresses) {
      await manager.query(
        `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
           "descriptor") VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, walletAccountId, wallet.blockchain, entry.address, entry.scriptType, entry.descriptor],
      );
    }
    return id;
  }

  /**
   * Adds an address wallet: its addresses, watched for the account like the given addresses of `POST account`, inside
   * one transaction under the account's advisory lock of its wallets, so parallel requests cannot pass `maxWallets`.
   * `name` is its checked name (feature `walletNames`), null for none.
   */
  async createAddressWallet(
    walletAccountId: string,
    blockchain: string,
    addresses: readonly FixedAddress[],
    maxWallets: number,
    cap: number,
    name: string | null = null,
  ): Promise<string | WalletRefusal> {
    return this.run(async (manager) => {
      await lockWallets(manager, walletAccountId);
      if ((await this.countWatchWallets(manager, walletAccountId)) >= maxWallets) {
        return 'too-many';
      }
      return this.insertFixed(manager, walletAccountId, { kind: 'address', blockchain, name }, addresses, cap);
    });
  }

  /**
   * The rows of a private-key wallet, inside the transaction that stores its encrypted secret
   * (`EncryptedSecretStore.create`): the wallet, with the id of the secret, and the addresses of its public key. Under
   * the account's lock of its wallets as well, so it never races an address wallet for an address.
   */
  async insertPrivateKeyWallet(
    manager: EntityManager,
    walletAccountId: string,
    secretId: string,
    blockchain: string,
    addresses: readonly FixedAddress[],
    cap: number,
  ): Promise<WalletRefusal | undefined> {
    await lockWallets(manager, walletAccountId);
    try {
      await this.insertFixed(
        manager,
        walletAccountId,
        { id: secretId, kind: 'private-key', blockchain, secretId },
        addresses,
        cap,
      );
      return undefined;
    } catch (error) {
      if (error instanceof Refused) {
        return error.refusal;
      }
      throw error;
    }
  }

  /**
   * Adds an `xpub` wallet: its account descriptor and the first addresses of each chain (`topUpXpubWallet`). It
   * registers no descriptor of `btc_wallet_descriptor`, so the key stays free for every other account and its holder.
   * A key that is an `xpub` wallet of this account on this blockchain with the same account descriptor already answers
   * that wallet's id with `created` false and this method writes nothing, so a device can register its account again and check its
   * addresses. A key that is another wallet of this account already, on this blockchain (the passkey wallet, an imported
   * seed, or an `xpub` wallet with another descriptor), answers `registered-in-account`; another account's use of the
   * key is neither checked nor told, so neither answer can name another account's wallet. `name` (feature
   * `walletNames`, null for none) is stored only with a new wallet: the existing one keeps its name. What it derives
   * stays in `derived` for the rest of the request.
   */
  async createXpubWallet(
    walletAccountId: string,
    blockchain: string,
    descriptor: string,
    accountKey: string,
    maxWallets: number,
    cap: number,
    name: string | null = null,
    derived = new RequestAddresses(),
  ): Promise<{ id: string; created: boolean } | WalletRefusal> {
    return this.run(async (manager) => {
      // The lock of the account's descriptors of the blockchain first, as `ChainStore.registerDescriptor` takes it, so
      // a key is never registered and watched in parallel.
      await manager.query(`SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text || ':' || $3::text))`, [
        CHAIN_DESCRIPTOR_ADVISORY_LOCK,
        blockchain,
        walletAccountId,
      ]);
      await lockWallets(manager, walletAccountId);
      // The account's own xpub wallet of exactly this key and descriptor: only rows of the caller's account are read.
      const [own]: { id: string }[] = await manager.query(
        `SELECT "id" FROM "account_wallet"
         WHERE "wallet_account_id" = $1 AND "blockchain" = $2 AND "account_key" = $3 AND "kind" = 'xpub'
           AND "descriptor" = $4`,
        [walletAccountId, blockchain, accountKey, descriptor],
      );
      if (own) {
        return { id: own.id, created: false };
      }
      const known: unknown[] = await manager.query(
        `SELECT 1 FROM "btc_wallet_descriptor" WHERE "wallet_account_id" = $1 AND "blockchain" = $2 AND "account_key" = $3
         UNION ALL
         SELECT 1 FROM "account_wallet" WHERE "wallet_account_id" = $1 AND "blockchain" = $2 AND "account_key" = $3`,
        [walletAccountId, blockchain, accountKey],
      );
      if (known.length > 0) {
        return 'registered-in-account';
      }
      if ((await this.countWatchWallets(manager, walletAccountId)) >= maxWallets) {
        return 'too-many';
      }
      const [{ id }] = await manager.query(
        `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain", "descriptor", "account_key", "name")
         VALUES ($1, 'xpub', $2, $3, $4, $5) RETURNING "id"`,
        [walletAccountId, blockchain, descriptor, accountKey, name],
      );
      const added = await topUpXpubWallet(manager, walletAccountId, id, cap, derived.of(id));
      return added === 'too-many-addresses' ? added : { id, created: true };
    });
  }

  /**
   * Whether requesting `addresses` for the account would add a request (`newAddressRequests`): false when the account
   * asked for all of them within the window already, or its own descriptor derives them. Read only.
   */
  async addsRequests(walletAccountId: string, blockchain: string, addresses: readonly string[]): Promise<boolean> {
    return (await newAddressRequests(this.dataSource, blockchain, walletAccountId, addresses)).length > 0;
  }

  /**
   * The state of each group of addresses (the candidates of `POST wallets/xpub/candidates`): all of them are first
   * requested for the account like the given addresses of `POST account` (`requestWatchedAddresses`, one transaction,
   * `too-many-addresses` and nothing written beyond `cap` or the waiting-request cap), then read on one snapshot. An
   * address the sync service has not synced since the account first asked for it counts as `syncing` and is not read,
   * whatever its rows hold, as in `POST account`; `txCount` counts each transaction of a group once. An address the sync
   * service refused for its long history (`refusedForHistory`, more history entries than it follows) is never synced
   * again and its transactions are deleted: it is no longer `syncing` and makes its group `refused` (used), whether it
   * was refused before or after the account saw it. The refusal is a property of the address that every account asking
   * for it gets, so it tells nothing about another account. `keys` names the groups whose key can be bound to an account:
   * which key derives their addresses is stored before they are requested (`storeKeyAddresses`), so they belong to that
   * account from now on, whoever asked for them, and what others had prepared from them ends.
   */
  async candidateStates(
    walletAccountId: string,
    blockchain: string,
    groups: readonly (readonly string[])[],
    cap: number,
    keys: readonly DerivedByKey[] = [],
  ): Promise<CandidateState[] | 'too-many-addresses'> {
    const all = [...new Set(groups.flat())];
    const requested = await this.dataSource.transaction(async (manager) => {
      for (const { keyId, addresses } of keys) {
        await storeKeyAddresses(manager, blockchain, keyId, addresses);
      }
      const rows = await requestWatchedAddresses(manager, blockchain, walletAccountId, all, cap);
      for (const { keyId, addresses } of keys) {
        await releaseForeignPrepares(manager, blockchain, keyId, addresses);
      }
      return rows;
    });
    if (!requested) {
      return 'too-many-addresses';
    }
    const visible = new Set(requested.filter((row) => row.visible).map((row) => row.address));
    return readSnapshot(this.dataSource, async (db) => {
      const states: CandidateState[] = [];
      for (const group of groups) {
        const read = group.filter((address) => visible.has(address));
        const refusedRows: { address: string }[] = await db.query(
          `SELECT w."address" FROM "btc_watched_address" w
           WHERE w."blockchain" = $1 AND w."address" = ANY($2::text[]) AND ${refusedForHistory('w')}`,
          [blockchain, group],
        );
        const refused = new Set(refusedRows.map((entry) => entry.address));
        const [row] = await db.query(
          `SELECT
             (SELECT COALESCE(sum(w."confirmed_balance"), 0) FROM "btc_watched_address" w
              WHERE w."blockchain" = $1 AND w."address" = ANY($2::text[])) AS "confirmed",
             (SELECT COALESCE(sum(w."unconfirmed_balance"), 0) FROM "btc_watched_address" w
              WHERE w."blockchain" = $1 AND w."address" = ANY($2::text[])) AS "unconfirmed",
             (SELECT count(DISTINCT a."txid") FROM "btc_address_transaction" a
              WHERE a."blockchain" = $1 AND a."address" = ANY($2::text[])) AS "txCount"`,
          [blockchain, read],
        );
        states.push({
          syncing: group.some((address) => !visible.has(address) && !refused.has(address)),
          refused: refused.size > 0,
          txCount: Number(row.txCount),
          confirmed: Number(row.confirmed),
          unconfirmed: Number(row.unconfirmed),
        });
      }
      return states;
    });
  }

  /** The kind of a wallet of the account in `account_wallet`, or undefined (also for another account's id). */
  async kind(walletAccountId: string, id: string): Promise<StoredWalletKind | undefined> {
    const [row] = await this.dataSource.query(
      `SELECT "kind" FROM "account_wallet" WHERE "id" = $1 AND "wallet_account_id" = $2`,
      [id, walletAccountId],
    );
    return row?.kind;
  }

  /**
   * Sets or clears (null) the name of a watch-only wallet of the account (`xpub` or `address`, feature `walletNames`).
   * False when the account has no such wallet with that id: another account's wallet, a private-key wallet, and an
   * unknown id change nothing.
   */
  async rename(walletAccountId: string, id: string, name: string | null): Promise<boolean> {
    // TypeORM answers an UPDATE on Postgres as [rows, count].
    const [, count]: [unknown[], number] = await this.dataSource.query(
      `UPDATE "account_wallet" SET "name" = $3
       WHERE "id" = $1 AND "wallet_account_id" = $2 AND "kind" IN ('xpub', 'address')`,
      [id, walletAccountId, name],
    );
    return count > 0;
  }

  /**
   * Deletes a watch-only wallet of the account (`xpub` or `address`) with its addresses, under the prepare lock of the
   * account, like the delete of an imported seed. The account's requests of the fixed addresses stay and expire as usual.
   * A bound device account goes with its binding and the ownership of its addresses, and is refused (`payment-pending`)
   * while a payment of it is prepared and can still be submitted, or is queued: one stored for it, or one the account
   * prepared from its addresses before the proof (`spendWallet`). What others had prepared from its addresses is ended
   * before the binding goes (`releaseKey`), so it stays ended without it. The row of the binding is locked, so
   * no other account moves the key away in between.
   */
  async removeWatchWallet(walletAccountId: string, id: string): Promise<boolean | 'payment-pending'> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2))', [
        BITCOIN_PREPARE_ADVISORY_LOCK,
        walletAccountId,
      ]);
      // The wallet lock as well, which a top-up of an xpub wallet holds while it adds addresses (no path takes the two
      // in the other order).
      await lockWallets(manager, walletAccountId);
      const [binding]: BoundKey[] = await manager.query(
        `SELECT "blockchain", "key_id" AS "keyId" FROM "account_wallet_binding"
         WHERE "wallet_id" = $1 AND "wallet_account_id" = $2 FOR UPDATE`,
        [id, walletAccountId],
      );
      if (binding) {
        const ofWallet = (payment: string) => `(${payment}."encrypted_secret_id" = $1::uuid OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(${payment}."inputs") i
          WHERE ${spendWallet('$3', '$2', `i->>'address'`)} = $1::text))`;
        const pending: unknown[] = await manager.query(
          `SELECT 1 FROM "bitcoin_prepared_payment" p
           WHERE p."wallet_account_id" = $2 AND p."blockchain" = $3 AND p."submitted_at" IS NULL
             AND p."expires_at" > clock_timestamp() AND ${ofWallet('p')}
           UNION ALL
           SELECT 1 FROM "btc_outgoing_transaction" o
           WHERE o."wallet_account_id" = $2 AND o."blockchain" = $3 AND o."status" = 'queued' AND ${ofWallet('o')}
           LIMIT 1`,
          [id, walletAccountId, binding.blockchain],
        );
        if (pending.length > 0) {
          return 'payment-pending';
        }
        await releaseKey(manager, binding, walletAccountId);
      }
      // TypeORM answers a DELETE on Postgres as [rows, count].
      const [, count]: [unknown[], number] = await manager.query(
        `DELETE FROM "account_wallet" WHERE "id" = $1 AND "wallet_account_id" = $2 AND "kind" IN ('xpub', 'address')`,
        [id, walletAccountId],
      );
      return count > 0;
    });
  }

  /** Runs `work` in a transaction; a refusal it throws or answers rolls everything back and is answered. */
  private async run<T>(work: (manager: EntityManager) => Promise<T | WalletRefusal>): Promise<T | WalletRefusal> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const result = await work(manager);
        if (typeof result === 'string' && isRefusal(result)) {
          throw new Refused(result);
        }
        return result;
      });
    } catch (error) {
      if (error instanceof Refused) {
        return error.refusal;
      }
      // Two wallets of one account that took the same address in parallel (the unique key of the account's addresses).
      if ((error as { code?: unknown })?.code === UNIQUE_VIOLATION) {
        return 'address-in-wallet';
      }
      throw error;
    }
  }
}
