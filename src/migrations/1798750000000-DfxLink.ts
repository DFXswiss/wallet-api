import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The link of a wallet account to its DFX account: the read-only credential the DFX API issued to this wallet after
 * the DFX login, with which the sync service reads the account's DFX data (its fiat balances; its business history).
 * wallet-api stores, renews, and deletes it (the link routes); the sync service only reads it. Deleting the link
 * deletes everything synced with it (`ON DELETE CASCADE` of the tables that refer to it).
 *
 * `state`: `linked`, `failing` (the DFX API refused the credential or failed; kept until the wallet links again or
 * unlinks), or `revoked` (the wallet unlinked on the DFX side; nothing is synced with it).
 */
export class DfxLink1798750000000 implements MigrationInterface {
  name = 'DfxLink1798750000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "dfx_link" (
      "wallet_account_id" uuid NOT NULL,
      "credential" text NOT NULL CHECK (length("credential") BETWEEN 1 AND 4096),
      "state" text NOT NULL DEFAULT 'linked' CHECK ("state" IN ('linked', 'failing', 'revoked')),
      "linked_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_dfx_link" PRIMARY KEY ("wallet_account_id"),
      CONSTRAINT "FK_dfx_link_wallet_account" FOREIGN KEY ("wallet_account_id")
        REFERENCES "wallet_account"("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "dfx_link" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT ON "dfx_link" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "dfx_link"`);
  }
}
