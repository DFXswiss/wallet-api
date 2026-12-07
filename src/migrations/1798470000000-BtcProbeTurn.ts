import { MigrationInterface, QueryRunner } from 'typeorm';
import { SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The last turn of each wallet account on probation (`btc_probe_turn`): the time the probe of the sync service last
 * read an address on that account's turn (`BitcoinStore.probationAddresses`). Within a turn the accounts are taken by
 * when their turn came due: an account's request, or its last read if that was later. So an account whose address was
 * just read goes behind the accounts that waited in the lists of all later rounds, and from the first probe round that
 * starts after a newer first address is due, a backlog of older requests of many accounts holds it back for at most one
 * read of each (a round already underway first finishes the list it took at its start). Only the sync service reads
 * and writes it; the row goes with its wallet account.
 */
export class BtcProbeTurn1798470000000 implements MigrationInterface {
  name = 'BtcProbeTurn1798470000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "btc_probe_turn" (
      "blockchain" text NOT NULL,
      "wallet_account_id" uuid NOT NULL,
      "taken_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_btc_probe_turn" PRIMARY KEY ("blockchain", "wallet_account_id"),
      CONSTRAINT "FK_btc_probe_turn_wallet_account" FOREIGN KEY ("wallet_account_id")
        REFERENCES "wallet_account"("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "btc_probe_turn" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "btc_probe_turn"`);
  }
}
