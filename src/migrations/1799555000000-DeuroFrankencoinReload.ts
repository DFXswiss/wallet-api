import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/**
 * The reload of the contract state of the feature `dEUROFrankencoin` (README.md, "Reload of the contract state"): one row
 * per account that asked for a fresh comparison with the chain.
 *
 * - `requested_at`: when the comparison was asked for. wallet-api asks by writing it and sends `NOTIFY
 *   deuro_frankencoin_reload`, which wakes the sync service. The database sets the value: the time of the request, or
 *   that of the reload that still runs, which the request joins.
 * - `done_at`: null until a run of the sync job that began after the request has stored the state. Only the sync service
 *   may write it. The database itself clears it with every accepted request, so wallet-api needs no right on it: a column
 *   grant could not limit that right to null, and wallet-api could then report a reload as done that never ran.
 * - `accepted_at`: the times of the requests accepted within the last 60 seconds. Only the database writes it. An account
 *   with 10 of them is refused: the trigger skips the row, so nothing changes and the statement returns no row. The row
 *   is locked while the trigger counts, so the budget holds for all instances of wallet-api together, and over a restart.
 *
 * Live event (README.md, "Live events"): every accepted request and the end of a reload send `NOTIFY
 * wallet_account_changed, '<account id>:deuroFrankencoin'` in their transaction, to the account that asked. The event
 * names no state: `done_at` alone tells whether the reload still runs. A refused request sends nothing.
 */
export const DEURO_FRANKENCOIN_RELOAD_TABLE = 'deuro_frankencoin_reload';
export const DEURO_FRANKENCOIN_RELOAD_CHANNEL = 'deuro_frankencoin_reload';
export const RELOAD_ASKED_FUNCTION = 'deuro_frankencoin_reload_asked';
export const RELOAD_CHANGED_FUNCTION = 'deuro_frankencoin_reload_changed';
/** Reloads an account may ask for within 60 seconds: each one may cost a request to the node. */
export const RELOADS_PER_MINUTE = 10;

const TABLE = `"${DEURO_FRANKENCOIN_RELOAD_TABLE}"`;

export class DeuroFrankencoinReload1799555000000 implements MigrationInterface {
  name = 'DeuroFrankencoinReload1799555000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "deuro_frankencoin_reload" (
      "wallet_account_id" uuid PRIMARY KEY REFERENCES "wallet_account"("id") ON DELETE CASCADE,
      "requested_at" timestamptz NOT NULL,
      "done_at" timestamptz,
      "accepted_at" timestamptz[] NOT NULL
    )`);
    // Every run of the sync job looks for the newest pending request.
    await queryRunner.query(
      `CREATE INDEX "IDX_deuro_frankencoin_reload_pending" ON ${TABLE} ("requested_at") WHERE "done_at" IS NULL`,
    );
    await queryRunner.query(`CREATE FUNCTION "${RELOAD_ASKED_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "asked" timestamptz := clock_timestamp();
        "recent" timestamptz[] := '{}';
      BEGIN
        NEW."requested_at" := "asked";
        IF TG_OP = 'UPDATE' THEN
          "recent" := ARRAY(
            SELECT "at" FROM unnest(OLD."accepted_at") AS "at" WHERE "at" > "asked" - interval '60 seconds'
          );
          IF cardinality("recent") >= ${RELOADS_PER_MINUTE} THEN
            RETURN NULL;
          END IF;
          IF OLD."done_at" IS NULL THEN
            NEW."requested_at" := OLD."requested_at";
          END IF;
        END IF;
        NEW."done_at" := NULL;
        NEW."accepted_at" := "recent" || "asked";
        RETURN NEW;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${RELOAD_ASKED_FUNCTION}"() FROM PUBLIC`);
    await queryRunner.query(
      `CREATE TRIGGER "${RELOAD_ASKED_FUNCTION}" BEFORE INSERT OR UPDATE OF "requested_at" ON ${TABLE} FOR EACH ROW
       EXECUTE FUNCTION "${RELOAD_ASKED_FUNCTION}"()`,
    );
    await queryRunner.query(`CREATE FUNCTION "${RELOAD_CHANGED_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':deuroFrankencoin');
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${RELOAD_CHANGED_FUNCTION}"() FROM PUBLIC`);
    // After the write, not before it: the trigger before an insert also runs for a request the budget then refuses.
    await queryRunner.query(
      `CREATE TRIGGER "${RELOAD_CHANGED_FUNCTION}_first" AFTER INSERT ON ${TABLE} FOR EACH ROW
       EXECUTE FUNCTION "${RELOAD_CHANGED_FUNCTION}"()`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "${RELOAD_CHANGED_FUNCTION}" AFTER UPDATE ON ${TABLE} FOR EACH ROW
       WHEN (OLD."accepted_at" IS DISTINCT FROM NEW."accepted_at" OR (OLD."done_at" IS NULL AND NEW."done_at" IS NOT NULL))
       EXECUTE FUNCTION "${RELOAD_CHANGED_FUNCTION}"()`,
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
    await queryRunner.query(`DROP FUNCTION "${RELOAD_CHANGED_FUNCTION}"(), "${RELOAD_ASKED_FUNCTION}"()`);
  }
}
