import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** Columns wallet-api writes when an account asks for an address; it updates only the two request times. */
export const ADDRESS_REQUEST_API_COLUMNS = [
  'blockchain',
  'wallet_account_id',
  'address',
  'first_requested_at',
  'last_requested_at',
];

/** Columns wallet-api writes when an account is the first to ask for an address. */
export const ADDRESS_OWNER_API_COLUMNS = ['blockchain', 'address', 'wallet_account_id'];

/**
 * The requests of each wallet account for addresses to watch (`btc_address_request`), so the cap of
 * `MAX_REQUESTED_ADDRESSES_PER_ACCOUNT` counts the account's own requests, whether or not another account or a
 * descriptor already has an address watched; the answers of `account` and `balance-history` then no longer tell
 * whether someone else watches it (prepare still answers 403 `AddressNotOwned` for an address another account owns).
 * The existing requests (the addresses without descriptor, by the account that added them, and the addresses of the
 * prepared payments of each account) are carried over.
 *
 * The owner of an address (`btc_address_owner`): the account that asked for it first. Prepare spends an address
 * without descriptor only for its owner. The row stays when the sync service stops watching the address, so ownership
 * survives the expiry of the watch row; it goes only with its wallet account. The owners of the watched addresses are
 * carried over from `btc_watched_address.wallet_account_id`.
 *
 * The sync service stops watching an address without descriptor that nobody asked for within the window (a longer one
 * for an address with activity): it deletes the row of `btc_watched_address` and the expired requests of it.
 */
export class BtcAddressRequest1798450000000 implements MigrationInterface {
  name = 'BtcAddressRequest1798450000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "btc_address_request" (
      "blockchain" text NOT NULL,
      "wallet_account_id" uuid NOT NULL,
      "address" text NOT NULL,
      "first_requested_at" timestamptz NOT NULL DEFAULT now(),
      "last_requested_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_btc_address_request" PRIMARY KEY ("blockchain", "wallet_account_id", "address"),
      CONSTRAINT "FK_btc_address_request_wallet_account" FOREIGN KEY ("wallet_account_id")
        REFERENCES "wallet_account"("id") ON DELETE CASCADE
    )`);
    // The sync service looks up the requests of an address, and the requests newer than a time.
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_address_request_address" ON "btc_address_request" ("blockchain", "address")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_address_request_first" ON "btc_address_request" ("blockchain", "first_requested_at")`,
    );
    await queryRunner.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at")
       SELECT "blockchain", "wallet_account_id", "address", "first_requested_at",
         COALESCE("last_requested_at", "first_requested_at")
       FROM "btc_watched_address" WHERE "descriptor_id" IS NULL AND "wallet_account_id" IS NOT NULL`,
    );
    // Other accounts known to use an address: the inputs and change outputs of their prepared payments (kept for a
    // day). Their requests date from the first prepare, so the addresses answer them at once after the deploy.
    await queryRunner.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at")
       SELECT p."blockchain", p."wallet_account_id", e->>'address', min(p."created_at"), max(p."created_at")
       FROM "bitcoin_prepared_payment" p,
         jsonb_array_elements(p."inputs" || COALESCE(
           (SELECT jsonb_agg(o) FROM jsonb_array_elements(p."outputs") o WHERE o->>'kind' = 'change'), '[]'::jsonb)) e
       WHERE e->>'address' IS NOT NULL
         AND EXISTS (SELECT 1 FROM "btc_watched_address" w
                     WHERE w."blockchain" = p."blockchain" AND w."address" = e->>'address' AND w."descriptor_id" IS NULL)
       GROUP BY p."blockchain", p."wallet_account_id", e->>'address'
       ON CONFLICT DO NOTHING`,
    );

    await queryRunner.query(`CREATE TABLE "btc_address_owner" (
      "blockchain" text NOT NULL,
      "address" text NOT NULL,
      "wallet_account_id" uuid NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_btc_address_owner" PRIMARY KEY ("blockchain", "address"),
      CONSTRAINT "FK_btc_address_owner_wallet_account" FOREIGN KEY ("wallet_account_id")
        REFERENCES "wallet_account"("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id", "created_at")
       SELECT w."blockchain", w."address", w."wallet_account_id", COALESCE(w."first_requested_at", now())
       FROM "btc_watched_address" w
       WHERE EXISTS (SELECT 1 FROM "wallet_account" a WHERE a."id" = w."wallet_account_id")`,
    );

    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    const columns = ADDRESS_REQUEST_API_COLUMNS.map((column) => `"${column}"`).join(', ');
    await queryRunner.query(
      // A renewal updates the last request, and the first one when the request had expired.
      `GRANT SELECT, INSERT (${columns}), UPDATE ("first_requested_at", "last_requested_at") ` +
        `ON "btc_address_request" TO "${API_ROLE}"`,
    );
    await queryRunner.query(`GRANT SELECT, DELETE ON "btc_address_request" TO "${SYNC_ROLE}"`);
    // An owner is written once by wallet-api and never changed; the sync service only reads it.
    const ownerColumns = ADDRESS_OWNER_API_COLUMNS.map((column) => `"${column}"`).join(', ');
    await queryRunner.query(`GRANT SELECT, INSERT (${ownerColumns}) ON "btc_address_owner" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT ON "btc_address_owner" TO "${SYNC_ROLE}"`);
    // The sync service stops watching expired requested addresses.
    await queryRunner.query(`GRANT DELETE ON "btc_watched_address" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`REVOKE DELETE ON "btc_watched_address" FROM "${SYNC_ROLE}"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "btc_address_owner"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "btc_address_request"`);
  }
}
