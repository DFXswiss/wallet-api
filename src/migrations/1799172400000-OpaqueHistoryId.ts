import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The opaque ids of the merged history (feature `opaqueHistoryIds`, README.md "History ids").
 *
 * `wallet_history_id`: per wallet account and internal key of an entry one random id. The internal key is the id the
 * sync service gives the entry (`d-<DFX uid>`, `c-<network id>-<txid>`, `f-<hash>`); a chain transaction has its key
 * `c-<network id>-<txid>` also before the sync service matched it and after it became part of a DFX entry, so the rows
 * of the Bitcoin account routes and the answers of the submit routes name the same id as the history. `id` is `h-` and
 * 16 random bytes in base64url, drawn by wallet-api, never derived from the key: it does not reveal the txid, and two
 * accounts never share one. The routes add the row of a key the first time they answer it and never change or delete
 * it; a deleted account takes its rows with it.
 *
 * Grants: wallet-api reads and adds rows; the sync service has no access.
 */
export class OpaqueHistoryId1799172400000 implements MigrationInterface {
  name = 'OpaqueHistoryId1799172400000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(`CREATE TABLE "wallet_history_id" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "entry_key" text NOT NULL CHECK ("entry_key" ~ '^[a-z]-[A-Za-z0-9_-]{1,200}$'),
      "id" text NOT NULL CHECK ("id" ~ '^h-[A-Za-z0-9_-]{22}$'),
      "created_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_wallet_history_id" PRIMARY KEY ("wallet_account_id", "entry_key"),
      CONSTRAINT "UQ_wallet_history_id_id" UNIQUE ("id")
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT ON "wallet_history_id" TO "${API_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "wallet_history_id"`);
  }
}
