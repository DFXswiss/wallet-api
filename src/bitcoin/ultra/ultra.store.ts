import { Inject, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { Queryable } from '../../database/read-snapshot';
import type { BitcoinPreparedInput, BitcoinPreparedOutput } from '../../entities/bitcoin-prepared-payment.entity';
import type { OutgoingRow } from '../bitcoin-send.store';
import { LOCK_ACCOUNT_REQUESTS } from '../chain/address-request';
import {
  AddressRow,
  CHAIN_DESCRIPTOR_ADVISORY_LOCK,
  CHAIN_DESCRIPTOR_KEY_ADVISORY_LOCK,
  MULTISIG_DESCRIPTOR_PREFIX,
} from '../chain/chain.store';
import { ProofChallenge, createProofChallenge, proofNonce, useProofChallenge } from '../chain/key-proof';
import { lockWallets } from '../chain/xpub-wallet';
import { spendLockedTransaction } from '../spend-lock';

/** A key set as a request names it: the text to store, the one form its proofs sign, and its identity. */
export type KeySet = { descriptor: string; canonical: string; accountKey: string; keyId: string };

/** A registered key set of a wallet account: a `wsh(sortedmulti(2,...))` row of `btc_wallet_descriptor`. */
export type UltraDescriptorRow = {
  id: string;
  walletAccountId: string | null;
  descriptor: string;
  scannedAt: Date | null;
  /** When the first scan ended; it stays when the gap grows later. */
  firstScannedAt: Date | null;
  /** True once proofs of its keys bound it to the account. */
  bound: boolean;
};

/** An address the sync service derived from a key set, with its sync state. */
export type UltraAddressRow = AddressRow & {
  chain: 0 | 1;
  index: number;
  /** False while the number of its transactions is not known: the sync that wrote them did not count them. */
  counted: boolean;
};

/** A prepared payment of a key set, with its stored PSBT. */
export type UltraPreparedRow = {
  id: string;
  walletAccountId: string;
  multisigDescriptorId: string;
  txid: string;
  psbt: string;
  inputs: BitcoinPreparedInput[];
  outputs: BitcoinPreparedOutput[];
  submittedAt: Date | null;
  live: boolean;
};

/** A prepared payment of the account view: not submitted, and it still can be. */
export type LivePreparedRow = {
  preparedId: string;
  expiresAt: Date;
  amount: string;
  fee: string;
  outputs: BitcoinPreparedOutput[];
};

/** Why a registration is refused; nothing is stored, and an open challenge stays usable. */
export type RegistrationRefusal = 'too-many' | 'elsewhere' | 'second-proof' | 'challenge-invalid';

const DESCRIPTOR_COLUMNS = `d."id", d."wallet_account_id" AS "walletAccountId", d."descriptor",
  d."scanned_at" AS "scannedAt", d."first_scanned_at" AS "firstScannedAt",
  EXISTS (SELECT 1 FROM "account_wallet_binding" b
          WHERE b."descriptor_id" = d."id" AND b."wallet_account_id" = d."wallet_account_id") AS "bound"`;

const OUTGOING_COLUMNS = `"txid", "prepare_id" AS "prepareId", "status", "attempts", "last_error" AS "lastError",
  "amount", "fee", "destination", "created_at" AS "createdAt", "broadcast_at" AS "broadcastAt",
  "confirmed_at" AS "confirmedAt", "block_height" AS "blockHeight"`;

/**
 * The database side of the DFX Ultra routes (README, "DFX Ultra"): the registration of a key set in
 * `btc_wallet_descriptor` and its binding in `account_wallet_binding`, the addresses the sync service derived from it,
 * its prepared payments and its outbox rows. Nothing here reaches anything but the database of wallet-api. The reads
 * take the runner of a read snapshot.
 */
@Injectable()
export class UltraStore {
  constructor(@Inject(DataSource) private readonly dataSource: DataSource) {}

  /** A challenge for proofs of the keys of exactly this key set ({@link createProofChallenge}). */
  createChallenge(
    walletAccountId: string,
    blockchain: string,
    keySet: KeySet,
    lifetimeSeconds: number,
  ): Promise<ProofChallenge | { retryAfter: number }> {
    return this.dataSource.transaction(async (manager) => {
      await lockWallets(manager, walletAccountId);
      const subject = { walletAccountId, blockchain, descriptor: keySet.canonical };
      return createProofChallenge(manager, subject, lifetimeSeconds);
    });
  }

  challengeNonce(
    walletAccountId: string,
    blockchain: string,
    keySet: KeySet,
    challengeId: string,
  ): Promise<string | undefined> {
    return proofNonce(this.dataSource, { walletAccountId, blockchain, descriptor: keySet.canonical }, challengeId);
  }

  /**
   * Registers a key set for the wallet account without a proof: watch-only, not bound. The same key set again, in any
   * order and spelling, answers the stored row; one another account holds is `elsewhere`, bound or not. A new one is
   * stored only while the account has fewer than `max` of the blockchain. Under the locks of the key set and then of the
   * account, in the order of the single-key registration.
   */
  registerDescriptor(
    blockchain: string,
    walletAccountId: string,
    keySet: KeySet,
    max: number,
  ): Promise<UltraDescriptorRow | RegistrationRefusal> {
    return this.dataSource.transaction(async (manager) => {
      const stored = await this.lockKeySet(manager, blockchain, walletAccountId, keySet);
      if (stored?.walletAccountId === walletAccountId) {
        return stored;
      }
      if (stored?.walletAccountId) {
        return 'elsewhere';
      }
      if (await this.hasMost(manager, blockchain, walletAccountId, max)) {
        return 'too-many';
      }
      return this.insertDescriptor(manager, blockchain, walletAccountId, keySet);
    });
  }

  /**
   * Registers a key set with `proof.keys` verified proofs of different keys and binds it to the account, all in one
   * transaction, which uses up the challenge. One proof binds a key set no account has bound, also one another account
   * stored without a proof; two move a bound one. The key set then leaves the other account: what it had prepared from it
   * is released, and what a submit had claimed of its addresses is gone. A key set the account has bound already stays as
   * it is.
   *
   * Under the account's prepare lock and the spend lock of the blockchain, so no payment of its addresses is prepared or
   * queued meanwhile, then the locks of {@link registerDescriptor}. 503 `SpendLockBusy`.
   */
  bindDescriptor(
    blockchain: string,
    walletAccountId: string,
    keySet: KeySet,
    proof: { challengeId: string; keys: number },
    max: number,
  ): Promise<UltraDescriptorRow | RegistrationRefusal> {
    return spendLockedTransaction(this.dataSource, blockchain, walletAccountId, async (manager) => {
      const stored = await this.lockKeySet(manager, blockchain, walletAccountId, keySet);
      const own = stored?.walletAccountId === walletAccountId;
      if (stored?.bound && !own && proof.keys < 2) {
        return 'second-proof';
      }
      if (!own && (await this.hasMost(manager, blockchain, walletAccountId, max))) {
        return 'too-many';
      }
      const subject = { walletAccountId, blockchain, descriptor: keySet.canonical };
      if (!(await useProofChallenge(manager, subject, proof.challengeId))) {
        return 'challenge-invalid';
      }
      if (own && stored.bound) {
        return stored;
      }
      const taken = stored?.walletAccountId ? stored : undefined;
      const { id } = taken ?? (await this.insertDescriptor(manager, blockchain, walletAccountId, keySet));
      if (taken) {
        await this.takeOver(manager, blockchain, taken, walletAccountId, keySet);
      }
      await manager.query(
        `INSERT INTO "account_wallet_binding" ("descriptor_id", "wallet_account_id", "blockchain", "key_id")
         VALUES ($1, $2, $3, $4)
         ON CONFLICT ("blockchain", "key_id") DO UPDATE
           SET "wallet_account_id" = EXCLUDED."wallet_account_id", "bound_at" = now()`,
        [id, walletAccountId, blockchain, keySet.keyId],
      );
      return this.findDescriptor(manager, id);
    });
  }

  /**
   * The stored key set becomes the account's, with the text of its request. What the earlier account prepared ends for
   * good, and a single address it watches as a wallet of its own stays watched.
   */
  private async takeOver(
    manager: EntityManager,
    blockchain: string,
    taken: UltraDescriptorRow,
    walletAccountId: string,
    keySet: KeySet,
  ): Promise<void> {
    await manager.query(
      `UPDATE "btc_wallet_descriptor" SET "wallet_account_id" = $2, "descriptor" = $3,
         "created_at" = CASE WHEN "wallet_account_id" = $2 THEN "created_at" ELSE now() END
       WHERE "id" = $1`,
      [taken.id, walletAccountId, keySet.descriptor],
    );
    if (taken.walletAccountId !== walletAccountId) {
      // Ended for good: they would be live again when the key set moves back within their lifetime.
      await manager.query(
        `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now()
         WHERE "wallet_account_id" = $1 AND "multisig_descriptor_id" = $2 AND "submitted_at" IS NULL
           AND "expires_at" > now()`,
        [taken.walletAccountId, taken.id],
      );
      await this.keepSingleAddresses(manager, blockchain, taken.walletAccountId, taken.id);
    }
    if (!taken.bound) {
      await this.dropOwners(manager, taken.id);
    }
  }

  /**
   * Removes a key set of the account with its binding and the ownership of its addresses; the row then belongs to no
   * account, and the sync service deletes it with its addresses (`src/sync/bitcoin/key-sets.ts`). `payment-pending` while
   * a payment of it is prepared and can still be submitted, or is queued; the locks are those of {@link bindDescriptor}.
   */
  remove(blockchain: string, walletAccountId: string, id: string): Promise<true | 'not-found' | 'payment-pending'> {
    return spendLockedTransaction(this.dataSource, blockchain, walletAccountId, async (manager) => {
      const found: unknown[] = await manager.query(
        `SELECT 1 FROM "btc_wallet_descriptor"
         WHERE "id" = $1 AND "wallet_account_id" = $2 AND "blockchain" = $3
           AND "descriptor" LIKE '${MULTISIG_DESCRIPTOR_PREFIX}' FOR UPDATE`,
        [id, walletAccountId, blockchain],
      );
      if (found.length === 0) {
        return 'not-found';
      }
      const [{ pending }]: { pending: boolean }[] = await manager.query(
        `SELECT EXISTS (SELECT 1 FROM "bitcoin_prepared_payment"
                        WHERE "wallet_account_id" = $2 AND "multisig_descriptor_id" = $1 AND "submitted_at" IS NULL
                          AND "expires_at" > clock_timestamp())
           OR EXISTS (SELECT 1 FROM "btc_outgoing_transaction"
                      WHERE "multisig_descriptor_id" = $1 AND "wallet_account_id" = $2 AND "status" = 'queued')
           AS "pending"`,
        [id, walletAccountId],
      );
      if (pending) {
        return 'payment-pending';
      }
      await this.keepSingleAddresses(manager, blockchain, walletAccountId, id);
      // TypeORM answers a DELETE on Postgres as [rows, count]. A bound key set has no other owners.
      const [, unbound]: [unknown[], number] = await manager.query(
        `DELETE FROM "account_wallet_binding" WHERE "descriptor_id" = $1`,
        [id],
      );
      if (unbound === 0) {
        await this.dropOwners(manager, id);
      }
      await manager.query(
        `UPDATE "btc_wallet_descriptor" SET "wallet_account_id" = NULL, "removed_at" = now() WHERE "id" = $1`,
        [id],
      );
      return true;
    });
  }

  /**
   * A single address of the key set the account watches as a wallet of its own had no request while the account's own
   * descriptor derived it: it gets one as of its last sync, so it stays watched and visible once the key set leaves the
   * account.
   */
  private async keepSingleAddresses(
    manager: EntityManager,
    blockchain: string,
    walletAccountId: string,
    id: string,
  ): Promise<void> {
    await manager.query(LOCK_ACCOUNT_REQUESTS, [blockchain, walletAccountId]);
    await manager.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at")
       SELECT w."blockchain", $2::uuid, w."address", COALESCE(w."synced_at", now()), now()
       FROM "account_wallet_address" f
       JOIN "btc_watched_address" w ON w."blockchain" = f."blockchain" AND w."address" = f."address"
       WHERE f."wallet_account_id" = $2::uuid AND f."blockchain" = $3 AND f."chain" IS NULL
         AND w."descriptor_id" = $1
       ORDER BY w."address"
       ON CONFLICT ("blockchain", "wallet_account_id", "address") DO NOTHING`,
      [id, walletAccountId, blockchain],
    );
  }

  /** Takes the locks of a registration and answers the stored key set, whoever holds it; a removed one has no account. */
  private async lockKeySet(
    manager: EntityManager,
    blockchain: string,
    walletAccountId: string,
    keySet: KeySet,
  ): Promise<UltraDescriptorRow | undefined> {
    const lock = `SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text || ':' || $3::text))`;
    await manager.query(lock, [CHAIN_DESCRIPTOR_KEY_ADVISORY_LOCK, blockchain, keySet.accountKey]);
    await manager.query(lock, [CHAIN_DESCRIPTOR_ADVISORY_LOCK, blockchain, walletAccountId]);
    const [row]: UltraDescriptorRow[] = await manager.query(
      `SELECT ${DESCRIPTOR_COLUMNS} FROM "btc_wallet_descriptor" d
       WHERE d."blockchain" = $1 AND d."account_key" = $2 FOR UPDATE OF d`,
      [blockchain, keySet.accountKey],
    );
    return row;
  }

  private async hasMost(
    manager: EntityManager,
    blockchain: string,
    walletAccountId: string,
    max: number,
  ): Promise<boolean> {
    const [{ count }]: { count: number }[] = await manager.query(
      `SELECT count(*)::int AS "count" FROM "btc_wallet_descriptor"
       WHERE "blockchain" = $1 AND "wallet_account_id" = $2 AND "descriptor" LIKE '${MULTISIG_DESCRIPTOR_PREFIX}'`,
      [blockchain, walletAccountId],
    );
    return count >= max;
  }

  /** A new row, or the one of the same keys whose removal the sync service has not finished, scanned from the start. */
  private async insertDescriptor(
    manager: EntityManager,
    blockchain: string,
    walletAccountId: string,
    keySet: KeySet,
  ): Promise<UltraDescriptorRow> {
    const [{ id }]: { id: string }[] = await manager.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ($1, $2, $3, $4)
       ON CONFLICT ("blockchain", "account_key") DO UPDATE SET "wallet_account_id" = EXCLUDED."wallet_account_id",
         "descriptor" = EXCLUDED."descriptor", "removed_at" = NULL, "created_at" = now(), "next_receive_index" = 0,
         "next_change_index" = 0, "scanned_at" = NULL, "first_scanned_at" = NULL, "last_error" = NULL
       RETURNING "id"`,
      [blockchain, walletAccountId, keySet.descriptor, keySet.accountKey],
    );
    return this.findDescriptor(manager, id);
  }

  private async findDescriptor(runner: Queryable, id: string): Promise<UltraDescriptorRow> {
    const [row]: UltraDescriptorRow[] = await runner.query(
      `SELECT ${DESCRIPTOR_COLUMNS} FROM "btc_wallet_descriptor" d WHERE d."id" = $1`,
      [id],
    );
    return row;
  }

  /** What submits of the key set had claimed before it was bound (`btc_address_owner`): the proof stands for all of it. */
  private async dropOwners(manager: EntityManager, id: string): Promise<void> {
    await manager.query(
      `DELETE FROM "btc_address_owner" o USING "btc_watched_address" w
       WHERE w."descriptor_id" = $1 AND o."blockchain" = w."blockchain" AND o."address" = w."address"`,
      [id],
    );
  }

  /** The account's key sets of the blockchain, in the order of registration; only `id` when given. */
  descriptors(
    runner: Queryable,
    blockchain: string,
    walletAccountId: string,
    id: string | null,
  ): Promise<UltraDescriptorRow[]> {
    return runner.query(
      `SELECT ${DESCRIPTOR_COLUMNS} FROM "btc_wallet_descriptor" d
       WHERE d."blockchain" = $1 AND d."wallet_account_id" = $2 AND d."descriptor" LIKE '${MULTISIG_DESCRIPTOR_PREFIX}'
         AND ($3::uuid IS NULL OR d."id" = $3::uuid)
       ORDER BY d."created_at", d."id"`,
      [blockchain, walletAccountId, id],
    );
  }

  /**
   * The addresses the sync service derived from the key set, receive first, then change, by index: each from its own row,
   * with the number of transactions the last sync counted. An address whose rows another image of the sync service wrote
   * is `pending` until the next sync or the job `.keys` counted them.
   */
  async addresses(runner: Queryable, descriptorId: string): Promise<UltraAddressRow[]> {
    const rows: Record<string, unknown>[] = await runner.query(
      `SELECT w."address", w."chain", w."derivation_index" AS "index", w."status",
         w."confirmed_balance" AS "confirmed", w."unconfirmed_balance" AS "unconfirmed", w."rows_tx_count" AS "txCount",
         w."synced_at" IS NULL OR COALESCE(w."rows_synced_at" = w."synced_at", false) AS "counted"
       FROM "btc_watched_address" w WHERE w."descriptor_id" = $1
       ORDER BY w."chain", w."derivation_index"`,
      [descriptorId],
    );
    return rows.map((row) => ({
      address: row.address as string,
      chain: row.chain as 0 | 1,
      index: row.index as number,
      status: row.counted || row.status === 'error' ? (row.status as AddressRow['status']) : 'pending',
      confirmedBalance: Number(row.confirmed),
      unconfirmedBalance: Number(row.unconfirmed),
      txCount: Number(row.txCount ?? 0),
      counted: row.counted as boolean,
    }));
  }

  /** Whether an address of the key set waits for its sync or its keys, and whether `address` is one of the key set. */
  async sendState(
    descriptorId: string,
    blockchain: string,
    address: string,
  ): Promise<{ waiting: boolean; own: boolean }> {
    const [row] = await this.dataSource.query(
      `SELECT EXISTS (SELECT 1 FROM "btc_watched_address" w
                      WHERE w."descriptor_id" = $1 AND w."multisig_waiting") AS "waiting",
         EXISTS (SELECT 1 FROM "btc_watched_address" w
                 WHERE w."blockchain" = $2 AND w."address" = $3 AND w."descriptor_id" = $1) AS "own"`,
      [descriptorId, blockchain, address],
    );
    return row;
  }

  /** The payments of the key set the account prepared and can still submit, newest first. */
  prepared(runner: Queryable, walletAccountId: string, descriptorId: string): Promise<LivePreparedRow[]> {
    return runner.query(
      `SELECT "id" AS "preparedId", "expires_at" AS "expiresAt", "amount", "fee", "outputs"
       FROM "bitcoin_prepared_payment"
       WHERE "wallet_account_id" = $1 AND "multisig_descriptor_id" = $2 AND "submitted_at" IS NULL
         AND "expires_at" > clock_timestamp()
       ORDER BY "created_at" DESC, "id"`,
      [walletAccountId, descriptorId],
    );
  }

  /**
   * The outbox rows of the key set that are not final yet, and those that became final within `recentMs`, newest first.
   */
  outgoing(
    runner: Queryable,
    walletAccountId: string,
    blockchain: string,
    descriptorId: string,
    recentMs: number,
    limit: number,
  ): Promise<OutgoingRow[]> {
    return runner.query(
      `SELECT ${OUTGOING_COLUMNS} FROM "btc_outgoing_transaction"
       WHERE "wallet_account_id" = $1 AND "blockchain" = $2 AND "multisig_descriptor_id" = $3
         AND ("status" IN ('queued', 'broadcast')
              OR "updated_at" > now() - make_interval(secs => $4::double precision / 1000))
       ORDER BY "created_at" DESC, "txid" LIMIT $5`,
      [walletAccountId, blockchain, descriptorId, recentMs, limit],
    );
  }

  /**
   * The account's prepared payment of a key set, with its stored PSBT. `live` is what is stored and nothing else: a move
   * writes the end of the payments it releases ({@link takeOver}), so no later change of the binding brings one back.
   */
  async findPrepared(id: string, walletAccountId: string, blockchain: string): Promise<UltraPreparedRow | undefined> {
    const [row] = await this.dataSource.query(
      `SELECT "id", "wallet_account_id" AS "walletAccountId", "multisig_descriptor_id" AS "multisigDescriptorId",
         "txid", "psbt", "inputs", "outputs", "submitted_at" AS "submittedAt", "expires_at" > clock_timestamp() AS "live"
       FROM "bitcoin_prepared_payment"
       WHERE "id" = $1 AND "wallet_account_id" = $2 AND "blockchain" = $3 AND "multisig_descriptor_id" IS NOT NULL`,
      [id, walletAccountId, blockchain],
    );
    return row;
  }
}
