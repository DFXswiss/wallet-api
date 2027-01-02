import { MigrationInterface, QueryRunner } from 'typeorm';
import { SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { ADDRESS_SCAN_FUNCTIONS } from './1799561400000-WaystoneAddressScan';

/**
 * Who may call the three functions of a Waystone scan (`1799561400000-WaystoneAddressScan`). They run with the rights of
 * the owner of the schema, and `EXECUTE` was open to `PUBLIC`: any role of the database could mark a live address as read
 * or as left out. Now only the roles that run the shared sync job may, each by its name:
 *
 * - `wallet_sync`;
 * - the role of an isolated worker (docs/sync-service.md, "Isolated worker"). The host creates it and chooses its name, so
 *   no migration knows it. It is found by a right only this job needs and the host has granted it already: `DELETE` on
 *   `waystone_chain_block`. So a worker that runs when this migration comes goes on without a change of the host. A role
 *   that gets its rights later needs `EXECUTE` from the host as well.
 *
 * The owner keeps its right. `down` opens the functions to `PUBLIC` again and takes back what was granted by name.
 */
export class WaystoneScanRights1799578260000 implements MigrationInterface {
  name = 'WaystoneScanRights1799578260000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    const workers: { role: string }[] = await queryRunner.query(
      `SELECT DISTINCT quote_ident(r.rolname) AS "role"
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
        WHERE c.oid = to_regclass('waystone_chain_block') AND a.privilege_type = 'DELETE' AND a.grantee <> c.relowner`,
    );
    const roles = new Set([SYNC_ROLE, ...workers.map(({ role }) => role)]);
    for (const fn of ADDRESS_SCAN_FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`);
      for (const role of roles) {
        await queryRunner.query(`GRANT EXECUTE ON FUNCTION ${fn} TO ${role}`);
      }
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const fn of ADDRESS_SCAN_FUNCTIONS) {
      const named: { role: string }[] = await queryRunner.query(
        `SELECT DISTINCT quote_ident(r.rolname) AS "role"
           FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
          WHERE p.oid = to_regprocedure($1) AND a.grantee <> p.proowner`,
        [fn],
      );
      for (const { role } of named) {
        await queryRunner.query(`REVOKE ALL ON FUNCTION ${fn} FROM ${role}`);
      }
      await queryRunner.query(`GRANT EXECUTE ON FUNCTION ${fn} TO PUBLIC`);
    }
  }
}
