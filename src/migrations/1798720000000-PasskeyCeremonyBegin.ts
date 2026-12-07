import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The register and authenticate begins of each client and network that stored a challenge, kept until that challenge
 * would expire (`passkey_ceremony_begin`). The client and network limits of the begins count these rows instead of the
 * live challenges, so a challenge that a finish used or a full pool displaced still counts and the budget is not
 * renewed as fast as the pool turns over. The live challenges of known clients are carried over, so the limits hold
 * from the deploy on.
 */
export class PasskeyCeremonyBegin1798720000000 implements MigrationInterface {
  name = 'PasskeyCeremonyBegin1798720000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "passkey_ceremony_begin" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "client_key" text NOT NULL,
      "client_network_key" text NULL,
      "expires_at" timestamptz NOT NULL,
      CONSTRAINT "PK_passkey_ceremony_begin" PRIMARY KEY ("id")
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_passkey_ceremony_begin_client" ON "passkey_ceremony_begin" ("client_key", "expires_at")`,
    );
    await queryRunner.query(
      'CREATE INDEX "IDX_passkey_ceremony_begin_network" ON "passkey_ceremony_begin" ' +
        '("client_network_key", "expires_at")',
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_passkey_ceremony_begin_expires" ON "passkey_ceremony_begin" ("expires_at")`,
    );
    await queryRunner.query(
      `INSERT INTO "passkey_ceremony_begin" ("client_key", "client_network_key", "expires_at")
       SELECT "client_key", "client_network_key", "expires_at" FROM "passkey_challenge"
       WHERE "purpose" <> 'revoke' AND "client_key" IS NOT NULL AND "expires_at" > now()`,
    );
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "passkey_ceremony_begin" TO "${API_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "passkey_ceremony_begin"`);
  }
}
