import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/**
 * The reload of the contract state of the feature `dEUROFrankencoin` (README.md, "Reload of the contract state"): one row
 * per account that asked for a fresh comparison with the chain.
 *
 * - `requested_at`: when the comparison was asked for. wallet-api writes it and sends `NOTIFY deuro_frankencoin_reload`,
 *   which wakes the sync service.
 * - `done_at`: null until a run of the sync job that began after the request has stored the state. Only the sync service
 *   may write it. The database itself clears it with every write of `requested_at`, so wallet-api needs no right on it: a
 *   column grant could not limit that right to null, and wallet-api could then report a reload as done that never ran.
 *
 * Live event (README.md, "Live events"): the end of a reload sends `NOTIFY wallet_account_changed,
 * '<account id>:deuroFrankencoin'` in the same transaction, to the account that asked, also when no value changed.
 */
export const DEURO_FRANKENCOIN_RELOAD_TABLE = 'deuro_frankencoin_reload';
export const DEURO_FRANKENCOIN_RELOAD_CHANNEL = 'deuro_frankencoin_reload';
export const RELOAD_ASKED_FUNCTION = 'deuro_frankencoin_reload_asked';
export const RELOAD_DONE_FUNCTION = 'deuro_frankencoin_reload_done';

const TABLE = `"${DEURO_FRANKENCOIN_RELOAD_TABLE}"`;

export class DeuroFrankencoinReload1799555000000 implements MigrationInterface {
  name = 'DeuroFrankencoinReload1799555000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "deuro_frankencoin_reload" (
      "wallet_account_id" uuid PRIMARY KEY REFERENCES "wallet_account"("id") ON DELETE CASCADE,
      "requested_at" timestamptz NOT NULL,
      "done_at" timestamptz
    )`);
    // Every run of the sync job looks for the newest pending request.
    await queryRunner.query(
      `CREATE INDEX "IDX_deuro_frankencoin_reload_pending" ON ${TABLE} ("requested_at") WHERE "done_at" IS NULL`,
    );
    await queryRunner.query(`CREATE FUNCTION "${RELOAD_ASKED_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW."done_at" := NULL;
        RETURN NEW;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${RELOAD_ASKED_FUNCTION}"() FROM PUBLIC`);
    await queryRunner.query(
      `CREATE TRIGGER "${RELOAD_ASKED_FUNCTION}" BEFORE INSERT OR UPDATE OF "requested_at" ON ${TABLE} FOR EACH ROW
       EXECUTE FUNCTION "${RELOAD_ASKED_FUNCTION}"()`,
    );
    await queryRunner.query(`CREATE FUNCTION "${RELOAD_DONE_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':deuroFrankencoin');
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${RELOAD_DONE_FUNCTION}"() FROM PUBLIC`);
    await queryRunner.query(
      `CREATE TRIGGER "${RELOAD_DONE_FUNCTION}" AFTER UPDATE ON ${TABLE} FOR EACH ROW
       WHEN (OLD."done_at" IS NULL AND NEW."done_at" IS NOT NULL) EXECUTE FUNCTION "${RELOAD_DONE_FUNCTION}"()`,
    );
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(
      `GRANT SELECT, INSERT ("wallet_account_id", "requested_at"), UPDATE ("requested_at")
       ON ${TABLE} TO "${API_ROLE}"`,
    );
    await queryRunner.query(`GRANT SELECT, UPDATE ("done_at") ON ${TABLE} TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE ${TABLE}`);
    await queryRunner.query(`DROP FUNCTION "${RELOAD_DONE_FUNCTION}"(), "${RELOAD_ASKED_FUNCTION}"()`);
  }
}
