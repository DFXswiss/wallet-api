import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { walletError } from '../common/wallet-error';
import type { Queryable } from '../database/read-snapshot';
import type { ContactAddressFamily, ContactAddressKind, RecognisedAddress } from './contact-addresses';

/** First key of the advisory lock of the contact writes of one account (the cap, the owner of an address). */
export const CONTACTS_ADVISORY_LOCK = 481201040;

/** The most contacts of one account. */
export const MAX_CONTACTS = 500;

export type StoredAddress = {
  id: string;
  address: string;
  kind: ContactAddressKind;
  family: ContactAddressFamily;
  network: string;
  /** When this address was stored. */
  created: Date;
};
export type StoredContact = { id: string; name: string; created: Date; updated: Date; addresses: StoredAddress[] };

type Row = Omit<StoredContact, 'addresses'> &
  Omit<StoredAddress, 'id' | 'created'> & { addressId: string; addressCreated: Date };

/** What an address keeps when a change of its contact names it again; the time as the database writes it, unrounded. */
type Kept = { id: string; created: string };

/** Reads contacts with their addresses in one statement, so a concurrent change is seen whole or not at all. */
const READ = `SELECT c."id", c."name", c."created_at" AS "created", c."updated_at" AS "updated",
  a."id" AS "addressId", a."address", a."kind", a."family", a."network", a."created_at" AS "addressCreated"
FROM "wallet_contact" c
JOIN "wallet_contact_address" a ON a."wallet_account_id" = c."wallet_account_id" AND a."contact_id" = c."id"
WHERE c."wallet_account_id" = $1`;
export const READ_CONTACTS_SQL = `${READ} ORDER BY c."id", a."position"`;
export const READ_CONTACT_SQL = `${READ} AND c."id" = $2 ORDER BY a."position"`;

/**
 * Inserts the addresses of a contact in their order and answers those it stored. An address another contact of the
 * account holds is left out instead of failing the statement: the unique constraint decides, and the database writes no
 * error with the address into its log.
 */
export const INSERT_ADDRESSES_SQL = `INSERT INTO "wallet_contact_address"
  ("wallet_account_id", "contact_id", "position", "id", "kind", "family", "network", "address", "created_at")
SELECT $1::uuid, $2::uuid, n."position" - 1, n."id", n."kind", n."family", n."network", n."address",
  COALESCE(n."created_at", now())
FROM unnest($3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::timestamptz[])
  WITH ORDINALITY AS n("id", "kind", "family", "network", "address", "created_at", "position")
ON CONFLICT ("wallet_account_id", "address") DO NOTHING
RETURNING "address"`;

/**
 * The version of a contact: a text that is another one whenever its name or its addresses, in their order, are other
 * ones. A client hands it back with a change, which is then made only while the contact still is the one the client
 * saw (`ContactsStore.change`). It is computed from what is stored, so it needs no column, and a contact that is
 * changed and changed back has its first version again. A deletion takes it in the same way (`ContactsStore.delete`).
 */
export function contactVersion({ name, addresses }: Pick<StoredContact, 'name' | 'addresses'>): string {
  return createHash('sha256')
    .update(JSON.stringify([name, addresses.map(({ address }) => address)]))
    .digest('hex')
    .slice(0, 32);
}

function contactsOf(rows: readonly Row[]): StoredContact[] {
  const contacts = new Map<string, StoredContact>();
  for (const { id, name, created, updated, addressId, addressCreated, ...address } of rows) {
    const contact = contacts.get(id) ?? { id, name, created, updated, addresses: [] };
    contact.addresses.push({ ...address, id: addressId, created: addressCreated });
    contacts.set(id, contact);
  }
  return [...contacts.values()];
}

/**
 * The contacts of a wallet account in the database of this service (README.md, "Contacts"). Every statement names the
 * account, so no id reaches a contact of another one. Every write is one transaction under the advisory lock of its
 * account: concurrent writes run one after the other, so none passes the cap on a count another one outdated; the
 * constraints of the tables hold the rest. A refusal rolls the whole write back.
 */
@Injectable()
export class ContactsStore {
  constructor(private readonly dataSource: DataSource) {}

  async list(walletAccountId: string): Promise<StoredContact[]> {
    return contactsOf(await this.dataSource.query(READ_CONTACTS_SQL, [walletAccountId]));
  }

  /** Adds a contact. 409 `ContactLimit` for an account that holds {@link MAX_CONTACTS}. */
  async create(walletAccountId: string, name: string, addresses: readonly RecognisedAddress[]): Promise<StoredContact> {
    return this.write(walletAccountId, async (manager) => {
      const [{ count }] = await manager.query(
        `SELECT count(*)::int AS "count" FROM "wallet_contact" WHERE "wallet_account_id" = $1`,
        [walletAccountId],
      );
      if (count >= MAX_CONTACTS) {
        throw walletError(409, 'ContactLimit');
      }
      const id = randomUUID();
      await manager.query(`INSERT INTO "wallet_contact" ("wallet_account_id", "id", "name") VALUES ($1, $2, $3)`, [
        walletAccountId,
        id,
        name,
      ]);
      await this.insertAddresses(manager, walletAccountId, id, addresses, new Map());
      return this.read(manager, walletAccountId, id);
    });
  }

  /**
   * Changes the name, the addresses, or both; what is undefined stays. The new list replaces the old one, and an address
   * in both keeps its id and its time. 404 `ContactNotFound` for an id that is no contact of the account.
   *
   * `version`: the version of the contact the change was made from ({@link contactVersion}). The contact is compared
   * with it under the lock of the write, so no other change comes between the comparison and this one. When the contact
   * is another one by now, nothing is written: 409 `ContactChanged`, unless it already has every value the change
   * names, which is the answer to a request that is repeated after its first answer was lost. Without a version the
   * change is made whatever the contact is now.
   */
  async change(
    walletAccountId: string,
    id: string,
    name: string | undefined,
    addresses: readonly RecognisedAddress[] | undefined,
    version?: string,
  ): Promise<StoredContact> {
    return this.write(walletAccountId, async (manager) => {
      if (version !== undefined) {
        const current: StoredContact | undefined = await this.read(manager, walletAccountId, id);
        if (!current) {
          throw walletError(404, 'ContactNotFound');
        }
        if (contactVersion(current) !== version) {
          const made =
            (name === undefined || name === current.name) &&
            (addresses === undefined ||
              (addresses.length === current.addresses.length &&
                addresses.every(({ address }, position) => address === current.addresses[position].address)));
          if (made) {
            return current;
          }
          throw walletError(409, 'ContactChanged');
        }
      }
      // TypeORM answers an UPDATE and a DELETE as [rows, count].
      const [, changed] = await manager.query(
        `UPDATE "wallet_contact" SET "name" = COALESCE($3::text, "name"), "updated_at" = now()
         WHERE "wallet_account_id" = $1 AND "id" = $2`,
        [walletAccountId, id, name ?? null],
      );
      if (changed === 0) {
        throw walletError(404, 'ContactNotFound');
      }
      if (addresses) {
        const [removed] = (await manager.query(
          `DELETE FROM "wallet_contact_address" WHERE "wallet_account_id" = $1 AND "contact_id" = $2
           RETURNING "id", "address", "created_at"::text AS "created"`,
          [walletAccountId, id],
        )) as [(Kept & { address: string })[], number];
        const kept = new Map(removed.map((row) => [row.address, row]));
        await this.insertAddresses(manager, walletAccountId, id, addresses, kept);
      }
      return this.read(manager, walletAccountId, id);
    });
  }

  /**
   * Deletes a contact with its addresses. 404 `ContactNotFound` for an id that is no contact of the account.
   *
   * `version`: the version of the contact the user decided to delete ({@link contactVersion}), compared under the lock
   * of the write as in {@link change}. When the contact is another one by now, nothing is deleted: 409
   * `ContactChanged`. A request that is repeated after its first answer was lost finds no contact and answers 404, with
   * and without a version. Without a version the contact is deleted whatever it is now. The two are two routes
   * (`ContactsService.delete` and `deleteUnchanged`), so a process that does not know the version cannot drop it.
   *
   * Every row a write of this store changes notifies the open wallets of the account in the transaction of the write
   * (the triggers of `1799561300000-ContactLiveEvents`): a refusal here writes no row and sends nothing.
   */
  async delete(walletAccountId: string, id: string, version?: string): Promise<void> {
    await this.write(walletAccountId, async (manager) => {
      if (version !== undefined) {
        const current: StoredContact | undefined = await this.read(manager, walletAccountId, id);
        if (!current) {
          throw walletError(404, 'ContactNotFound');
        }
        if (contactVersion(current) !== version) {
          throw walletError(409, 'ContactChanged');
        }
      }
      const [, deleted] = await manager.query(
        `DELETE FROM "wallet_contact" WHERE "wallet_account_id" = $1 AND "id" = $2`,
        [walletAccountId, id],
      );
      if (deleted === 0) {
        throw walletError(404, 'ContactNotFound');
      }
    });
  }

  private write<T>(walletAccountId: string, run: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))`, [
        CONTACTS_ADVISORY_LOCK,
        walletAccountId,
      ]);
      return run(manager);
    });
  }

  private async read(runner: Queryable, walletAccountId: string, id: string): Promise<StoredContact> {
    return contactsOf(await runner.query(READ_CONTACT_SQL, [walletAccountId, id]))[0];
  }

  /**
   * Inserts the addresses, each with its id and time of `kept` or new ones. 409 `ContactAddressDuplicate` with the position of
   * the first address another contact of the account holds, and that contact.
   */
  private async insertAddresses(
    runner: Queryable,
    walletAccountId: string,
    contactId: string,
    addresses: readonly RecognisedAddress[],
    kept: ReadonlyMap<string, Kept>,
  ): Promise<void> {
    const rows: { address: string }[] = await runner.query(INSERT_ADDRESSES_SQL, [
      walletAccountId,
      contactId,
      addresses.map(({ address }) => kept.get(address)?.id ?? randomUUID()),
      addresses.map(({ kind }) => kind),
      addresses.map(({ family }) => family),
      addresses.map(({ network }) => network),
      addresses.map(({ address }) => address),
      addresses.map(({ address }) => kept.get(address)?.created ?? null),
    ]);
    const stored = new Set(rows.map((row) => row.address));
    const index = addresses.findIndex(({ address }) => !stored.has(address));
    if (index < 0) {
      return;
    }
    const [contact] = await runner.query(
      `SELECT c."id", c."name" FROM "wallet_contact_address" a
       JOIN "wallet_contact" c ON c."wallet_account_id" = a."wallet_account_id" AND c."id" = a."contact_id"
       WHERE a."wallet_account_id" = $1 AND a."address" = $2`,
      [walletAccountId, addresses[index].address],
    );
    throw walletError(409, 'ContactAddressDuplicate', { index, contact });
  }
}
