import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { BITCOIN_PREPARE_ADVISORY_LOCK } from '../bitcoin/bitcoin-send.store';
import {
  CHAIN_DESCRIPTOR_ADVISORY_LOCK,
  CHAIN_DESCRIPTOR_KEY_ADVISORY_LOCK,
  ChainStore,
  requestWatchedAddresses,
} from '../bitcoin/chain/chain.store';
import type { FixedAddress } from './wallet-keys';

/** Kinds of `account_wallet`; the passkey wallet and the imported seeds have tables of their own. */
export type StoredWalletKind = 'private-key' | 'xpub' | 'address';

/** One row of `account_wallet`. */
export type WalletRow = { id: string; kind: StoredWalletKind; blockchain: string; createdAt: Date };

/** A registered descriptor of the account with the sync state of its addresses. */
export type WalletDescriptorRow = {
  id: string;
  /** The imported seed or `xpub` wallet it belongs to; null for the passkey wallet. */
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
  /** `pending`, `synced`, or `error` of the watch row; null when the sync service has no row for it (yet). */
  status: 'pending' | 'synced' | 'error' | null;
  /** True once the sync service synced it after the account first asked for it (README, `POST account`). */
  visible: boolean;
};

/** Why a write stored nothing. */
export type WalletRefusal =
  'too-many' | 'too-many-addresses' | 'address-in-wallet' | 'registered-elsewhere' | 'registered-in-account';

const UNIQUE_VIOLATION = '23505';

/** Ends a transaction of this store with a refusal, so nothing it wrote stays. */
class Refused extends Error {
  constructor(readonly refusal: WalletRefusal) {
    super(refusal);
  }
}

/**
 * The wallets of a wallet account in the database of this service (README, section "Wallets"): the rows of
 * `account_wallet` and `account_wallet_address`, the descriptors of `xpub` wallets, and the reads of the wallet list.
 * It reaches nothing but the database; the sync service watches the addresses and derives those of the descriptors.
 */
@Injectable()
export class WalletsStore {
  constructor(private readonly dataSource: DataSource) {}

  /** The account's rows of `account_wallet`, oldest first. */
  async wallets(walletAccountId: string): Promise<WalletRow[]> {
    return this.dataSource.query(
      `SELECT "id", "kind", "blockchain", "created_at" AS "createdAt" FROM "account_wallet"
       WHERE "wallet_account_id" = $1 ORDER BY "created_at", "id"`,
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

  /** Every registered descriptor of the account, oldest first, with the counts of its unsynced addresses. */
  async descriptors(walletAccountId: string): Promise<WalletDescriptorRow[]> {
    const rows = await this.dataSource.query(
      `SELECT d."id", COALESCE(d."encrypted_secret_id", d."wallet_id") AS "wallet", d."blockchain", d."descriptor",
         d."scanned_at" AS "scannedAt",
         count(w."address") FILTER (WHERE w."status" <> 'synced') AS "unsynced",
         count(w."address") FILTER (WHERE w."status" = 'error') AS "errors"
       FROM "btc_wallet_descriptor" d
       LEFT JOIN "btc_watched_address" w ON w."descriptor_id" = d."id"
       WHERE d."wallet_account_id" = $1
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
   * once, like there).
   */
  async addresses(walletAccountId: string): Promise<WalletAddressRow[]> {
    return this.dataSource.query(
      `SELECT f."wallet_id" AS "wallet", f."blockchain", f."address", f."script_type" AS "scriptType", f."descriptor",
         w."status",
         (COALESCE(w."synced_at" >= r."first_requested_at", false)
           OR EXISTS (SELECT 1 FROM "btc_wallet_descriptor" d
                      WHERE d."id" = w."descriptor_id" AND d."wallet_account_id" = f."wallet_account_id")) AS "visible"
       FROM "account_wallet_address" f
       LEFT JOIN "btc_watched_address" w ON w."blockchain" = f."blockchain" AND w."address" = f."address"
       LEFT JOIN "btc_address_request" r
         ON r."blockchain" = f."blockchain" AND r."wallet_account_id" = f."wallet_account_id" AND r."address" = f."address"
       WHERE f."wallet_account_id" = $1
       ORDER BY f."wallet_id", f."blockchain", f."address"`,
      [walletAccountId],
    );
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
   * requests would pass `cap` or the waiting-request cap (`requestWatchedAddresses`).
   */
  private async insertFixed(
    manager: EntityManager,
    walletAccountId: string,
    wallet: { id?: string; kind: StoredWalletKind; blockchain: string; secretId?: string },
    addresses: readonly FixedAddress[],
    cap: number,
  ): Promise<string> {
    const [{ id }] = await manager.query(
      `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "encrypted_secret_id")
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5) RETURNING "id"`,
      [wallet.id ?? null, walletAccountId, wallet.kind, wallet.blockchain, wallet.secretId ?? null],
    );
    const taken: unknown[] = await manager.query(
      `SELECT 1 FROM "account_wallet_address"
       WHERE "wallet_account_id" = $1 AND "blockchain" = $2 AND "address" = ANY($3::text[])`,
      [walletAccountId, wallet.blockchain, addresses.map((entry) => entry.address)],
    );
    if (taken.length > 0) {
      throw new Refused('address-in-wallet');
    }
    for (const entry of addresses) {
      await manager.query(
        `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
           "descriptor") VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, walletAccountId, wallet.blockchain, entry.address, entry.scriptType, entry.descriptor],
      );
    }
    const requested = await requestWatchedAddresses(
      manager,
      wallet.blockchain,
      walletAccountId,
      addresses.map((entry) => entry.address),
      cap,
    );
    if (!requested) {
      throw new Refused('too-many-addresses');
    }
    return id;
  }

  /**
   * Adds an address wallet: its addresses, watched for the account like the given addresses of `POST account`, inside
   * one transaction under the account's advisory lock of its wallets, so parallel requests cannot pass `maxWallets`.
   */
  async createAddressWallet(
    walletAccountId: string,
    blockchain: string,
    addresses: readonly FixedAddress[],
    maxWallets: number,
    cap: number,
  ): Promise<string | WalletRefusal> {
    return this.run(async (manager) => {
      await this.lockWallets(manager, walletAccountId);
      if ((await this.countWatchWallets(manager, walletAccountId)) >= maxWallets) {
        return 'too-many';
      }
      return this.insertFixed(manager, walletAccountId, { kind: 'address', blockchain }, addresses, cap);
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
    await this.lockWallets(manager, walletAccountId);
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
   * Adds an `xpub` wallet with its account descriptor, which the sync service scans like any registered descriptor.
   * Under the locks of `ChainStore.registerDescriptor` (the account key of the blockchain, then the account), so a key
   * is stored once per blockchain: a key registered by another account answers `registered-elsewhere`, one that is a
   * wallet of this account already (the passkey wallet, an imported seed, or another `xpub` wallet) answers
   * `registered-in-account`.
   */
  async createXpubWallet(
    walletAccountId: string,
    blockchain: string,
    descriptor: string,
    accountKey: string,
    maxWallets: number,
  ): Promise<string | WalletRefusal> {
    return this.run(async (manager) => {
      const lock = `SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text || ':' || $3::text))`;
      await manager.query(lock, [CHAIN_DESCRIPTOR_KEY_ADVISORY_LOCK, blockchain, accountKey]);
      await manager.query(lock, [CHAIN_DESCRIPTOR_ADVISORY_LOCK, blockchain, walletAccountId]);
      await this.lockWallets(manager, walletAccountId);
      const existing = await new ChainStore(manager).findDescriptor(blockchain, accountKey);
      if (existing) {
        return existing.walletAccountId === walletAccountId ? 'registered-in-account' : 'registered-elsewhere';
      }
      if ((await this.countWatchWallets(manager, walletAccountId)) >= maxWallets) {
        return 'too-many';
      }
      const [{ id }] = await manager.query(
        `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'xpub', $2) RETURNING "id"`,
        [walletAccountId, blockchain],
      );
      await manager.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key", "wallet_id")
         VALUES ($1, $2, $3, $4, $5)`,
        [blockchain, walletAccountId, descriptor, accountKey, id],
      );
      return id;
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
   * Deletes a watch-only wallet of the account (`xpub` or `address`) with its addresses and its descriptor, and so,
   * by the cascade, the descriptor's watched addresses. Under the prepare lock of the account, like the delete of an
   * imported seed. The account's requests of the fixed addresses stay and expire as usual.
   */
  async removeWatchWallet(walletAccountId: string, id: string): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2))', [
        BITCOIN_PREPARE_ADVISORY_LOCK,
        walletAccountId,
      ]);
      // TypeORM answers a DELETE on Postgres as [rows, count].
      const [, count]: [unknown[], number] = await manager.query(
        `DELETE FROM "account_wallet" WHERE "id" = $1 AND "wallet_account_id" = $2 AND "kind" IN ('xpub', 'address')`,
        [id, walletAccountId],
      );
      return count > 0;
    });
  }

  /** Serialises the wallet writes of one account (the limits on the number of wallets). */
  private async lockWallets(manager: EntityManager, walletAccountId: string): Promise<void> {
    await manager.query(`SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))`, [
      WALLETS_ADVISORY_LOCK,
      walletAccountId,
    ]);
  }

  /** Runs `work` in a transaction; a refusal it throws or answers rolls everything back and is answered. */
  private async run(work: (manager: EntityManager) => Promise<string>): Promise<string | WalletRefusal> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const result = await work(manager);
        if (isRefusal(result)) {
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

/** First key of the advisory lock of the wallet writes of one account. */
export const WALLETS_ADVISORY_LOCK = 481201011;

const REFUSALS: ReadonlySet<string> = new Set<WalletRefusal>([
  'too-many',
  'too-many-addresses',
  'address-in-wallet',
  'registered-elsewhere',
  'registered-in-account',
]);

function isRefusal(value: string): value is WalletRefusal {
  return REFUSALS.has(value);
}
