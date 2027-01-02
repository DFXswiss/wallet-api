import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { BITCOIN_PREPARE_ADVISORY_LOCK } from '../bitcoin/bitcoin-send.store';
import { LOCK_ACCOUNT_REQUESTS, LOCK_DESCRIPTOR_LINKS } from '../bitcoin/chain/address-request';
import { STATEMENT_TIME } from '../bitcoin/in-flight';
import { SeedProtection } from '../entities/wallet-account.entity';
import {
  ENCRYPTED_SECRET_ALG,
  ENCRYPTED_SECRET_FORMAT_VERSION,
  EncryptedSecretPurpose,
  ParsedPayload,
  ParsedSlot,
  SlotKind,
} from './encrypted-secret.format';

/** One key slot as the routes answer it; binary fields base64url. */
export type StoredSlot = {
  v: 1;
  id: string;
  kind: SlotKind;
  /** The WebAuthn credential id of a `passkey-prf` slot; null for other kinds. */
  credentialId: string | null;
  kdf: Record<string, unknown> | null;
  nonce: string;
  wrappedKey: string;
  createdAt: string;
};

/** One encrypted secret as the routes answer it; binary fields base64url. */
export type StoredSecret = {
  id: string;
  createdAt: string;
  updatedAt: string;
  payload: { v: 1; alg: 'A256GCM'; nonce: string; ciphertext: string };
  slots: StoredSlot[];
};

/** Why a write stored nothing. */
export type SecretRefusal =
  | 'id-taken'
  | 'too-many'
  | 'credential-not-owned'
  | 'not-found'
  | 'slot-exists'
  | 'too-many-slots'
  | 'slot-not-found'
  | 'last-slot'
  | 'payment-pending'
  /** A wallet seed for an account whose seed protection is not `password`. */
  | 'protection-mismatch'
  /** A password change that does not name exactly the account's secrets with a passphrase slot. */
  | 'passphrase-mismatch';

/** What a password change does besides its slots, in its transaction ({@link EncryptedSecretStore.replacePassphraseSlots}). */
export type PasswordChangeHooks<R extends string> = {
  /** Runs first under the account's lock; a refusal it answers ends the change before anything is written. */
  before?: (manager: EntityManager) => Promise<R | undefined>;
  /** Runs once the slots are replaced. */
  after?: (manager: EntityManager) => Promise<void>;
};

const UNIQUE_VIOLATION = '23505';

/** First key of the advisory lock that serialises the stores of one wallet account (the 20-import limit). */
export const ENCRYPTED_SECRET_ADVISORY_LOCK = 481201010;

type SecretRow = {
  id: string;
  nonce: Buffer;
  ciphertext: Buffer;
  created_at: Date;
  updated_at: Date;
};

type SlotRow = {
  id: string;
  encrypted_secret_id: string;
  kind: SlotKind;
  credential: string | null;
  kdf: Record<string, unknown> | null;
  nonce: Buffer;
  wrapped_key: Buffer;
  created_at: Date;
};

/**
 * The key derivation of a slot in its canonical field order (`name, version, memoryKiB, iterations, parallelism, salt`),
 * the order the device binds into the associated data (README, "Password wallet"). `jsonb` keeps no key order, so the
 * stored object is rebuilt here; null for a `passkey-prf` slot.
 */
function kdfView(kdf: Record<string, unknown> | null): Record<string, unknown> | null {
  return kdf === null
    ? null
    : {
        name: kdf.name,
        version: kdf.version,
        memoryKiB: kdf.memoryKiB,
        iterations: kdf.iterations,
        parallelism: kdf.parallelism,
        salt: kdf.salt,
      };
}

function slotView(row: SlotRow): StoredSlot {
  return {
    v: 1,
    id: row.id,
    kind: row.kind,
    credentialId: row.credential,
    kdf: kdfView(row.kdf),
    nonce: row.nonce.toString('base64url'),
    wrappedKey: row.wrapped_key.toString('base64url'),
    createdAt: row.created_at.toISOString(),
  };
}

function secretView(row: SecretRow, slots: SlotRow[]): StoredSecret {
  return {
    id: row.id,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    payload: {
      v: ENCRYPTED_SECRET_FORMAT_VERSION,
      alg: ENCRYPTED_SECRET_ALG,
      nonce: row.nonce.toString('base64url'),
      ciphertext: row.ciphertext.toString('base64url'),
    },
    slots: slots.filter((slot) => slot.encrypted_secret_id === row.id).map(slotView),
  };
}

/** Ends the transaction of `create` with a refusal of its `within` step. */
class RolledBack extends Error {
  constructor(readonly refusal: string) {
    super(refusal);
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown })?.code === UNIQUE_VIOLATION;
}

const SLOT_COLUMNS = `s."id", s."encrypted_secret_id", s."kind", c."credential_id" AS "credential", s."kdf", s."nonce",
  s."wrapped_key", s."created_at"`;

/**
 * The encrypted secrets of a wallet account in the database of this service, generic over `purpose` (M-03 part B,
 * E-32): the imported seeds, and the wallet seed of a password account with its `passphrase` slot. Only bytes and
 * public key-derivation parameters go in and out; nothing here can open them.
 */
@Injectable()
export class EncryptedSecretStore {
  constructor(private readonly dataSource: DataSource) {}

  /** The account's secrets of `purpose`, oldest first, with their slots. */
  async list(walletAccountId: string, purpose: EncryptedSecretPurpose): Promise<StoredSecret[]> {
    const secrets: SecretRow[] = await this.dataSource.query(
      `SELECT "id", "nonce", "ciphertext", "created_at", "updated_at" FROM "encrypted_secret"
       WHERE "wallet_account_id" = $1 AND "purpose" = $2 ORDER BY "created_at", "id"`,
      [walletAccountId, purpose],
    );
    if (secrets.length === 0) {
      return [];
    }
    const slots: SlotRow[] = await this.dataSource.query(
      `SELECT ${SLOT_COLUMNS} FROM "encrypted_secret_slot" s
       LEFT JOIN "passkey_credential" c ON c."id" = s."credential_id"
       WHERE s."encrypted_secret_id" = ANY($1::uuid[]) ORDER BY s."created_at", s."id"`,
      [secrets.map((secret) => secret.id)],
    );
    return secrets.map((secret) => secretView(secret, slots));
  }

  /** The seed protection of the account (`prf` or `password`); undefined when the account does not exist. */
  async seedProtection(walletAccountId: string): Promise<SeedProtection | undefined> {
    const [row]: { seed_protection: SeedProtection }[] = await this.dataSource.query(
      `SELECT "seed_protection" FROM "wallet_account" WHERE "id" = $1`,
      [walletAccountId],
    );
    return row?.seed_protection;
  }

  /**
   * Stores a secret with its first slots, inside one transaction under an advisory lock of the wallet account, so parallel
   * requests of one account can neither pass `max` together nor store one id twice. The ids are the device's; an id
   * that exists anywhere (another account's included) is refused, never overwritten. Every `passkey-prf` slot must name
   * an active passkey of this account; the passkeys are locked against a parallel revocation until the commit. A
   * `wallet-seed` is stored only for an account whose seed protection is `password`. `within` writes more in the same
   * transaction after the secret is stored (the rows of a private-key wallet); a refusal it answers rolls everything
   * back and is answered instead.
   */
  async create<R extends string = never>(
    walletAccountId: string,
    purpose: EncryptedSecretPurpose,
    id: string,
    payload: ParsedPayload,
    slots: ParsedSlot[],
    max: number,
    within?: (manager: EntityManager) => Promise<R | undefined>,
  ): Promise<StoredSecret | SecretRefusal | R> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        // An advisory lock of the account, not a row lock: a row lock of the account here would queue behind every
        // revocation (which holds the account row FOR NO KEY UPDATE until it commits), and it could deadlock with a
        // login, which holds its credential FOR UPDATE and then inserts a session (FOR KEY SHARE on the account) while
        // this store would hold the account and wait for the credential (FOR SHARE in ownCredentials).
        await manager.query(`SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))`, [
          ENCRYPTED_SECRET_ADVISORY_LOCK,
          walletAccountId,
        ]);
        if (purpose === 'wallet-seed') {
          const [account]: { seed_protection: SeedProtection }[] = await manager.query(
            `SELECT "seed_protection" FROM "wallet_account" WHERE "id" = $1`,
            [walletAccountId],
          );
          if (account?.seed_protection !== 'password') {
            return 'protection-mismatch';
          }
        }
        if (await this.idsTaken(manager, id, slots)) {
          return 'id-taken';
        }
        const [{ count }] = await manager.query(
          `SELECT count(*)::int AS "count" FROM "encrypted_secret" WHERE "wallet_account_id" = $1 AND "purpose" = $2`,
          [walletAccountId, purpose],
        );
        if (count >= max) {
          return 'too-many';
        }
        const credentials = await this.ownCredentials(manager, walletAccountId, slots);
        if (!credentials) {
          return 'credential-not-owned';
        }
        await manager.query(
          `INSERT INTO "encrypted_secret" ("id", "wallet_account_id", "purpose", "format_version", "alg", "nonce",
             "ciphertext") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            id,
            walletAccountId,
            purpose,
            ENCRYPTED_SECRET_FORMAT_VERSION,
            ENCRYPTED_SECRET_ALG,
            payload.nonce,
            payload.ciphertext,
          ],
        );
        for (const slot of slots) {
          await this.insertSlot(manager, id, slot, credentials);
        }
        const refusal = within ? await within(manager) : undefined;
        if (refusal !== undefined) {
          throw new RolledBack(refusal);
        }
        return this.read(manager, walletAccountId, purpose, id);
      });
    } catch (error) {
      if (error instanceof RolledBack) {
        return error.refusal as R;
      }
      // A parallel request of another account stored the same id between the check and the insert.
      if (isUniqueViolation(error)) {
        return 'id-taken';
      }
      throw error;
    }
  }

  /**
   * Adds a slot to a secret of the account (for example for another passkey of the same account, or the one
   * `passphrase` slot).
   */
  async addSlot(
    walletAccountId: string,
    purpose: EncryptedSecretPurpose,
    id: string,
    slot: ParsedSlot,
    maxSlots: number,
  ): Promise<StoredSlot | SecretRefusal> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        if (!(await this.lockSecret(manager, walletAccountId, purpose, id))) {
          return 'not-found';
        }
        if (await this.idsTaken(manager, undefined, [slot])) {
          return 'id-taken';
        }
        const credentials = await this.ownCredentials(manager, walletAccountId, [slot]);
        if (!credentials) {
          return 'credential-not-owned';
        }
        // A passphrase slot has no passkey (null), so a second one finds the first.
        const credential = slot.credentialId === null ? null : (credentials.get(slot.credentialId) as string);
        const existing: { credential_id: string | null }[] = await manager.query(
          `SELECT "credential_id" FROM "encrypted_secret_slot" WHERE "encrypted_secret_id" = $1`,
          [id],
        );
        if (existing.some((row) => row.credential_id === credential)) {
          return 'slot-exists';
        }
        if (existing.length >= maxSlots) {
          return 'too-many-slots';
        }
        await this.insertSlot(manager, id, slot, credentials);
        await manager.query(`UPDATE "encrypted_secret" SET "updated_at" = now() WHERE "id" = $1`, [id]);
        const [row]: SlotRow[] = await manager.query(
          `SELECT ${SLOT_COLUMNS} FROM "encrypted_secret_slot" s
           LEFT JOIN "passkey_credential" c ON c."id" = s."credential_id" WHERE s."id" = $1`,
          [slot.id],
        );
        return slotView(row);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return 'id-taken';
      }
      throw error;
    }
  }

  /**
   * Deletes a secret of the account with its slots and, by the cascade, the descriptors of an imported seed with their
   * watched addresses, except the fixed addresses of wallets, which stay watched without descriptor. Refused
   * (`payment-pending`) while a payment of the secret is live: an outgoing transaction that
   * is `queued` or `broadcast`, whose status follows the chain through the watched addresses the delete would take with
   * it. A prepared payment that was never submitted is no payment yet: the delete releases it (its `expires_at` becomes
   * the time of the release, as `POST prepare/:prepareId/cancel` does), so its inputs are free and a later submit
   * of it answers 410 `PrepareExpired`. Under the prepare lock of the account, which prepare and submit hold, so no
   * payment of the secret starts or is queued while it is deleted.
   */
  async remove(walletAccountId: string, purpose: EncryptedSecretPurpose, id: string): Promise<true | SecretRefusal> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2))', [
        BITCOIN_PREPARE_ADVISORY_LOCK,
        walletAccountId,
      ]);
      // Nothing is written for an id that is no secret of this purpose: the release of prepared payments below goes by
      // the id alone, and a private-key wallet's id must not lose its payments to a delete of an imported seed. The row
      // stays locked until the commit, so the delete at the end finds it; a parallel delete waits and finds none.
      const found: unknown[] = await manager.query(
        `SELECT 1 FROM "encrypted_secret" WHERE "id" = $1 AND "wallet_account_id" = $2 AND "purpose" = $3 FOR UPDATE`,
        [id, walletAccountId, purpose],
      );
      if (found.length === 0) {
        return 'not-found';
      }
      const pending: unknown[] = await manager.query(
        `SELECT 1 FROM "encrypted_secret" s
         WHERE s."id" = $1 AND s."wallet_account_id" = $2 AND s."purpose" = $3
           AND EXISTS (SELECT 1 FROM "btc_outgoing_transaction" o
                       WHERE o."encrypted_secret_id" = s."id" AND o."status" IN ('queued', 'broadcast'))`,
        [id, walletAccountId, purpose],
      );
      if (pending.length > 0) {
        return 'payment-pending';
      }
      // A fixed address of a wallet (`account_wallet_address`, of any account, README "Wallets") that a descriptor of
      // this seed derived stays watched with its history: its watch row is detached from the descriptor first instead
      // of going with it, so the wallet that holds the address sees no change. The lock of each descriptor's watch rows
      // waits for the sync service's links in progress and keeps new ones out until the commit (they then fail on the
      // deleted descriptor). The account's request locks of the descriptors' blockchains come next, before any row lock,
      // in the order `requestWatchedAddresses` takes them. Then every watch row of the descriptors is locked, in address
      // order as the expiry of the sync service locks them: a wallet write that requested one of them
      // (`requestWatchedAddresses` locks the row before it inserts the fixed address) has committed by then, so the
      // detach, a statement of its own that reads after the locks, sees its fixed address; a wallet write that comes
      // later waits for this commit and watches its address again if the cascade took it.
      const descriptors: { id: string; blockchain: string }[] = await manager.query(
        `SELECT "id", "blockchain" FROM "btc_wallet_descriptor"
         WHERE "encrypted_secret_id" = $1 AND "wallet_account_id" = $2 ORDER BY "id"`,
        [id, walletAccountId],
      );
      for (const descriptor of descriptors) {
        await manager.query(LOCK_DESCRIPTOR_LINKS, [descriptor.id]);
      }
      for (const blockchain of [...new Set(descriptors.map((descriptor) => descriptor.blockchain))].sort()) {
        await manager.query(LOCK_ACCOUNT_REQUESTS, [blockchain, walletAccountId]);
      }
      await manager.query(
        `SELECT 1 FROM "btc_watched_address" k JOIN "btc_wallet_descriptor" d ON d."id" = k."descriptor_id"
         WHERE d."encrypted_secret_id" = $1 AND d."wallet_account_id" = $2
         ORDER BY k."blockchain", k."address" FOR UPDATE OF k`,
        [id, walletAccountId],
      );
      // The prepared payments only after the watch rows, and in the order of their ids: a wallet write that ends the
      // payments of others (`src/bitcoin/chain/device-account.ts`), which another account may run at the same moment,
      // locks both in this order, so the two never wait for each other in a circle. The watch rows that go with the seed
      // take no ownership along: which key derives an address stays stored (`account_key_address`). By the clock, not by
      // `now()`, the start of this transaction before it waited for its locks: one that ended meanwhile keeps its time
      // and its reason (`canEnd` in src/bitcoin/bitcoin-send.store.ts).
      await manager.query(
        `UPDATE "bitcoin_prepared_payment" SET "expires_at" = ${STATEMENT_TIME}, "end_reason" = 'released' WHERE "id" IN (
           SELECT p."id" FROM "bitcoin_prepared_payment" p
           WHERE p."encrypted_secret_id" = $1 AND p."wallet_account_id" = $2 AND p."submitted_at" IS NULL
             AND p."end_reason" IS NULL AND p."expires_at" > ${STATEMENT_TIME}
           ORDER BY p."id" FOR UPDATE)`,
        [id, walletAccountId],
      );
      // A fixed address of a wallet of this account had no request while the account's own descriptor derived it
      // (`requestWatchedAddresses` asks for none): it gets one now, as of the address's last sync, so it stays visible
      // and is kept like every fixed address. Another account's fixed address has its request already.
      await manager.query(
        `WITH "detached" AS (
           UPDATE "btc_watched_address" w SET "descriptor_id" = NULL, "chain" = NULL, "derivation_index" = NULL
           FROM "btc_wallet_descriptor" d
           WHERE d."id" = w."descriptor_id" AND d."encrypted_secret_id" = $1 AND d."wallet_account_id" = $2
             AND EXISTS (SELECT 1 FROM "account_wallet_address" f
                         WHERE f."blockchain" = w."blockchain" AND f."address" = w."address")
           RETURNING w."blockchain", w."address", w."synced_at")
         INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
           "last_requested_at")
         SELECT x."blockchain", $2::uuid, x."address", COALESCE(x."synced_at", now()), now() FROM "detached" x
         WHERE EXISTS (SELECT 1 FROM "account_wallet_address" f
                       WHERE f."blockchain" = x."blockchain" AND f."address" = x."address"
                         AND f."wallet_account_id" = $2::uuid)
         ORDER BY x."blockchain", x."address"
         ON CONFLICT ("blockchain", "wallet_account_id", "address") DO NOTHING`,
        [id, walletAccountId],
      );
      // The row is locked since the check above, so this deletes it.
      await manager.query(
        `DELETE FROM "encrypted_secret" WHERE "id" = $1 AND "wallet_account_id" = $2 AND "purpose" = $3`,
        [id, walletAccountId, purpose],
      );
      return true;
    });
  }

  /** Deletes one slot of a secret of the account; the last slot stays (delete the secret instead). */
  async removeSlot(
    walletAccountId: string,
    purpose: EncryptedSecretPurpose,
    id: string,
    slotId: string,
  ): Promise<true | SecretRefusal> {
    return this.dataSource.transaction(async (manager) => {
      if (!(await this.lockSecret(manager, walletAccountId, purpose, id))) {
        return 'not-found';
      }
      const slots: { id: string }[] = await manager.query(
        `SELECT "id" FROM "encrypted_secret_slot" WHERE "encrypted_secret_id" = $1`,
        [id],
      );
      if (!slots.some((slot) => slot.id === slotId)) {
        return 'slot-not-found';
      }
      if (slots.length === 1) {
        return 'last-slot';
      }
      await manager.query(`DELETE FROM "encrypted_secret_slot" WHERE "id" = $1`, [slotId]);
      await manager.query(`UPDATE "encrypted_secret" SET "updated_at" = now() WHERE "id" = $1`, [id]);
      return true;
    });
  }

  /**
   * Deletes every slot of a passkey, inside the caller's transaction: the revocation of the passkey (a soft delete of
   * its row) takes its key slots with it. A secret that loses its last slot stays stored but no device can open it.
   */
  static async removeSlotsOfCredential(manager: EntityManager, passkeyCredentialId: string): Promise<void> {
    await manager
      .createQueryBuilder()
      .delete()
      .from('encrypted_secret_slot')
      .where('credential_id = :credential', { credential: passkeyCredentialId })
      .execute();
  }

  private async lockSecret(
    manager: EntityManager,
    walletAccountId: string,
    purpose: EncryptedSecretPurpose,
    id: string,
  ): Promise<boolean> {
    const rows: unknown[] = await manager.query(
      `SELECT 1 FROM "encrypted_secret" WHERE "id" = $1 AND "wallet_account_id" = $2 AND "purpose" = $3 FOR UPDATE`,
      [id, walletAccountId, purpose],
    );
    return rows.length > 0;
  }

  private async idsTaken(manager: EntityManager, secretId: string | undefined, slots: ParsedSlot[]): Promise<boolean> {
    if (secretId !== undefined) {
      const secrets: unknown[] = await manager.query(`SELECT 1 FROM "encrypted_secret" WHERE "id" = $1`, [secretId]);
      if (secrets.length > 0) {
        return true;
      }
    }
    const taken: unknown[] = await manager.query(`SELECT 1 FROM "encrypted_secret_slot" WHERE "id" = ANY($1::uuid[])`, [
      slots.map((slot) => slot.id),
    ]);
    return taken.length > 0;
  }

  /**
   * The row ids of the slots' passkeys, by WebAuthn credential id, when every one is an active passkey of the account;
   * undefined otherwise. The rows stay locked (FOR SHARE) until the commit, so a parallel revocation waits.
   */
  private async ownCredentials(
    manager: EntityManager,
    walletAccountId: string,
    slots: ParsedSlot[],
  ): Promise<Map<string, string> | undefined> {
    // Passphrase slots name no passkey.
    const wanted = [...new Set(slots.flatMap((slot) => (slot.credentialId === null ? [] : [slot.credentialId])))];
    const rows: { id: string; credential_id: string }[] = await manager.query(
      `SELECT "id", "credential_id" FROM "passkey_credential"
       WHERE "wallet_account_id" = $1 AND "credential_id" = ANY($2::text[]) AND "revoked_at" IS NULL FOR SHARE`,
      [walletAccountId, wanted],
    );
    if (rows.length !== wanted.length) {
      return undefined;
    }
    return new Map(rows.map((row) => [row.credential_id, row.id]));
  }

  /** Inserts a slot; `credentials` maps the WebAuthn credential id of a `passkey-prf` slot to its row id. */
  private async insertSlot(
    manager: EntityManager,
    secretId: string,
    slot: ParsedSlot,
    credentials: Map<string, string>,
  ) {
    await manager.query(
      `INSERT INTO "encrypted_secret_slot" ("id", "encrypted_secret_id", "kind", "credential_id", "kdf", "nonce",
         "wrapped_key") VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [
        slot.id,
        secretId,
        slot.kind,
        slot.credentialId === null ? null : credentials.get(slot.credentialId),
        slot.kdf === null ? null : JSON.stringify(slot.kdf),
        slot.nonce,
        slot.wrappedKey,
      ],
    );
  }

  /**
   * A password change (the same data keys, wrapped under the new password): replaces the `passphrase` slot of every
   * secret of the account that has one (the wallet seed, the imports, and the private-key wallets) in one transaction;
   * no payload is touched.
   * `entries` must name exactly those secrets, else `passphrase-mismatch` and nothing changes, so no secret is left
   * under the old password. Under the account's advisory lock and a row lock of each of its secrets, so no secret
   * gets or loses a passphrase slot meanwhile. `id-taken` when a new slot id exists anywhere.
   *
   * `hooks` run in the same transaction (the password change of an e-mail account, README "E-mail login"): `before`
   * right after the account's lock, before anything is read or written, may refuse the change (its refusal is
   * answered and nothing changes); `after` once the slots are replaced, for the writes that belong to the same change.
   */
  async replacePassphraseSlots<R extends string = never>(
    walletAccountId: string,
    entries: { secretId: string; slot: ParsedSlot }[],
    hooks: PasswordChangeHooks<R> = {},
  ): Promise<{ secretId: string; slot: StoredSlot }[] | SecretRefusal | R> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        await manager.query(`SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))`, [
          ENCRYPTED_SECRET_ADVISORY_LOCK,
          walletAccountId,
        ]);
        const refusal = hooks.before ? await hooks.before(manager) : undefined;
        if (refusal !== undefined) {
          return refusal;
        }
        await manager.query(`SELECT "id" FROM "encrypted_secret" WHERE "wallet_account_id" = $1 FOR UPDATE`, [
          walletAccountId,
        ]);
        const protectedSecrets: { id: string }[] = await manager.query(
          `SELECT DISTINCT s."id" FROM "encrypted_secret" s
           JOIN "encrypted_secret_slot" k ON k."encrypted_secret_id" = s."id" AND k."kind" = 'passphrase'
           WHERE s."wallet_account_id" = $1`,
          [walletAccountId],
        );
        const named = new Set(entries.map((entry) => entry.secretId));
        if (protectedSecrets.length !== named.size || protectedSecrets.some((secret) => !named.has(secret.id))) {
          return 'passphrase-mismatch';
        }
        if (
          await this.idsTaken(
            manager,
            undefined,
            entries.map((entry) => entry.slot),
          )
        ) {
          return 'id-taken';
        }
        const ids = entries.map((entry) => entry.secretId);
        await manager.query(
          `DELETE FROM "encrypted_secret_slot" WHERE "encrypted_secret_id" = ANY($1::uuid[]) AND "kind" = 'passphrase'`,
          [ids],
        );
        for (const entry of entries) {
          await this.insertSlot(manager, entry.secretId, entry.slot, new Map());
        }
        await manager.query(`UPDATE "encrypted_secret" SET "updated_at" = now() WHERE "id" = ANY($1::uuid[])`, [ids]);
        if (hooks.after) {
          await hooks.after(manager);
        }
        const rows: SlotRow[] = await manager.query(
          `SELECT ${SLOT_COLUMNS} FROM "encrypted_secret_slot" s
           LEFT JOIN "passkey_credential" c ON c."id" = s."credential_id" WHERE s."id" = ANY($1::uuid[])`,
          [entries.map((entry) => entry.slot.id)],
        );
        const views = new Map(rows.map((row) => [row.id, slotView(row)]));
        return entries.map((entry) => ({ secretId: entry.secretId, slot: views.get(entry.slot.id) as StoredSlot }));
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return 'id-taken';
      }
      throw error;
    }
  }

  private async read(
    manager: EntityManager,
    walletAccountId: string,
    purpose: EncryptedSecretPurpose,
    id: string,
  ): Promise<StoredSecret> {
    // Called right after the insert in the same transaction: the row is there.
    const [secret]: SecretRow[] = await manager.query(
      `SELECT "id", "nonce", "ciphertext", "created_at", "updated_at" FROM "encrypted_secret"
       WHERE "id" = $1 AND "wallet_account_id" = $2 AND "purpose" = $3`,
      [id, walletAccountId, purpose],
    );
    const slots: SlotRow[] = await manager.query(
      `SELECT ${SLOT_COLUMNS} FROM "encrypted_secret_slot" s
       LEFT JOIN "passkey_credential" c ON c."id" = s."credential_id"
       WHERE s."encrypted_secret_id" = $1 ORDER BY s."created_at", s."id"`,
      [id],
    );
    return secretView(secret, slots);
  }
}
