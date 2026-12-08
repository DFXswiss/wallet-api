import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The link of a wallet account to its DFX account: the read-only credential the DFX API issued to this wallet after
 * the DFX login, with which the sync service reads the account's DFX data (its fiat balances; its business history).
 * wallet-api may store, renew, and delete it (for link routes, which this repository does not have yet) but may not
 * select the column `credential` (column grants: it reads only `wallet_account_id`, `state`, and `linked_at`); the sync
 * service only reads it. Deleting the link
 * deletes everything synced with it (`ON DELETE CASCADE` of the tables that refer to it).
 *
 * `state`: `linked`, `failing` (the DFX API refused the credential or failed; kept until the wallet links again or
 * unlinks), or `revoked` (the wallet unlinked on the DFX side; nothing is synced with it).
 */
export class DfxLink1798755000000 implements MigrationInterface {
  name = 'DfxLink1798755000000';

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
    // The credential is a customer credential: wallet-api writes it (link, renew, unlink) but can never read it back,
    // so no route, log, or query of the API role can answer it; only the sync service reads it. A renewal is therefore a
    // plain UPDATE: INSERT ... ON CONFLICT DO UPDATE reads the credential through EXCLUDED and is refused.
    await queryRunner.query(`GRANT INSERT, DELETE ON "dfx_link" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT ("wallet_account_id", "state", "linked_at") ON "dfx_link" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT UPDATE ("credential", "state", "linked_at") ON "dfx_link" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT ON "dfx_link" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "dfx_link"`);
  }
}
