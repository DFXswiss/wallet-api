import { MigrationInterface, QueryRunner } from 'typeorm';
import { SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The earlier transactions of a welcome grant (`1799270000000-WaystoneWelcomeGrant`). A grant whose reserve output another
 * transaction spent in a block is signed anew (docs/sync-service.md, "A refusal"). The transaction it had before is never
 * forgotten: should a reorg bring it into a block after all, that block confirms the grant.
 *
 * - `waystone_grant_earlier`: one row per earlier transaction, with its bytes and the reserve outputs it spends
 *   (`txid:vout`). The rows of `waystone_grant_input` that only an earlier transaction spends are held no longer.
 *
 * The roles that run the shared sync job read it and add to it, each by its name: `wallet_sync`, and the role of an isolated
 * worker, found as in `1799578260000-WaystoneScanRights` by its `DELETE` on `waystone_chain_block`. A worker role that
 * gets its rights later needs these from the host as well.
 */
export class WaystoneGrantEarlier1799578270000 implements MigrationInterface {
  name = 'WaystoneGrantEarlier1799578270000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "waystone_grant_earlier" (
      "txid" text NOT NULL,
      "grant_id" uuid NOT NULL REFERENCES "waystone_grant" ("id") ON DELETE CASCADE,
      "signed_tx" text NOT NULL,
      "inputs" text[] NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_waystone_grant_earlier" PRIMARY KEY ("txid")
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_waystone_grant_earlier_grant" ON "waystone_grant_earlier" ("grant_id")`);
    const workers: { role: string }[] = await queryRunner.query(
      `SELECT DISTINCT quote_ident(r.rolname) AS "role"
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
        WHERE c.oid = to_regclass('waystone_chain_block') AND a.privilege_type = 'DELETE' AND a.grantee <> c.relowner`,
    );
    for (const role of new Set([SYNC_ROLE, ...workers.map((worker) => worker.role)])) {
      await queryRunner.query(`GRANT SELECT, INSERT ON "waystone_grant_earlier" TO ${role}`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Only regtest play data is lost.
    await queryRunner.query(`DROP TABLE IF EXISTS "waystone_grant_earlier"`);
  }
}
