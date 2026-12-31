import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/** The longest name of a contact, in characters. */
export const MAX_CONTACT_NAME_LENGTH = 64;
/** The most addresses one contact holds; the positions of the table are 0 up to one less. */
export const MAX_ADDRESSES_PER_CONTACT = 10;
/** The longest address of a contact: a Lightning address of 64 characters before and 255 after its `@`. */
export const MAX_CONTACT_ADDRESS_LENGTH = 320;
/** What an address of a contact can be: the reusable destinations the wallet pays. */
export const CONTACT_ADDRESS_KINDS = ['bitcoinAddress', 'sparkAddress', 'lightningAddress'] as const;

/**
 * The contact book of a wallet account (README.md "Contacts"):
 *
 * - `wallet_contact`: a contact of the account with its name, readable like the name of a watch-only wallet, since the
 *   service checks it. The key starts with the account, so every statement of a route reads only rows of its account.
 * - `wallet_contact_address`: the addresses of a contact in their order (`position`), each with its kind, its wallet
 *   family, the wallet network it was saved for and the time it was stored. The three are text: the check of `kind`
 *   alone names its values, so a later kind widens that one constraint, and the service writes the family and the
 *   network the destination check gives it. `address` is the form the send routes store, and the index of its unique
 *   constraint finds the contact of a payment by account and address. An address belongs to one contact of an account at most
 *   (`UQ_wallet_contact_address_address`, across all networks: one address is one entry of the book), and the positions
 *   hold the cap of addresses per contact. The foreign key names the account as well, so an address never belongs to a
 *   contact of another account.
 *
 * Both go with their account, the addresses also with their contact.
 *
 * Grants: the endpoints read, insert and delete both and update only the name and the time of a contact (an address is
 * never changed, only replaced). The sync service has no access.
 */
export class WalletContacts1799492160000 implements MigrationInterface {
  name = 'WalletContacts1799492160000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    const kinds = CONTACT_ADDRESS_KINDS.map((kind) => `'${kind}'`).join(', ');
    await queryRunner.query(`CREATE TABLE "wallet_contact" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "id" uuid NOT NULL,
      "name" text NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_wallet_contact" PRIMARY KEY ("wallet_account_id", "id"),
      CONSTRAINT "CHK_wallet_contact_name" CHECK (char_length("name") BETWEEN 1 AND ${MAX_CONTACT_NAME_LENGTH})
    )`);
    await queryRunner.query(`CREATE TABLE "wallet_contact_address" (
      "wallet_account_id" uuid NOT NULL,
      "contact_id" uuid NOT NULL,
      "position" smallint NOT NULL,
      "id" uuid NOT NULL,
      "kind" text NOT NULL,
      "family" text NOT NULL,
      "network" text NOT NULL,
      "address" text NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_wallet_contact_address" PRIMARY KEY ("wallet_account_id", "contact_id", "position"),
      CONSTRAINT "UQ_wallet_contact_address_address" UNIQUE ("wallet_account_id", "address"),
      CONSTRAINT "FK_wallet_contact_address_contact" FOREIGN KEY ("wallet_account_id", "contact_id")
        REFERENCES "wallet_contact" ("wallet_account_id", "id") ON DELETE CASCADE,
      CONSTRAINT "CHK_wallet_contact_address_position"
        CHECK ("position" BETWEEN 0 AND ${MAX_ADDRESSES_PER_CONTACT - 1}),
      CONSTRAINT "CHK_wallet_contact_address_kind" CHECK ("kind" IN (${kinds})),
      CONSTRAINT "CHK_wallet_contact_address_address"
        CHECK (char_length("address") BETWEEN 1 AND ${MAX_CONTACT_ADDRESS_LENGTH})
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "wallet_contact" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT UPDATE ("name", "updated_at") ON "wallet_contact" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "wallet_contact_address" TO "${API_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The contacts are lost.
    await queryRunner.query(`DROP TABLE IF EXISTS "wallet_contact_address"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "wallet_contact"`);
  }
}
