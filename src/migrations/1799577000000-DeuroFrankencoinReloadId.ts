import { MigrationInterface, QueryRunner } from 'typeorm';
import {
  DEURO_FRANKENCOIN_RELOAD_TABLE,
  RELOADS_PER_MINUTE,
  RELOAD_ASKED_FUNCTION,
  RELOAD_CHANGED_FUNCTION,
} from './1799555000000-DeuroFrankencoinReload';
import { RELOAD_TIME_TRIES } from './1799562000000-DeuroFrankencoinReloadTime';

/**
 * An ID for each accepted reload request. Its time cannot name it: the trigger of `1799562000000-DeuroFrankencoinReloadTime`
 * keeps the times of the current rows apart, but the time a row had before its account asked again is free, and another
 * account may get it. A run that began before that other account asked would then end its reload.
 *
 * - `request_id`: a random UUID the trigger sets with every accepted request, never one a request had before. Neither role
 *   may write it, and wallet-api needs no further right for it.
 * - Every accepted request sends `NOTIFY deuro_frankencoin_reload_named, '<request_id>:<time in microseconds>'` in its
 *   transaction (`RELOAD_KEY`), from a trigger after the write. It says nothing of the account.
 * - The functions of the table run with a fixed `search_path`, so no setting of a connection decides which function or
 *   table they use.
 *
 * Fits the wallet-api and wallet-sync of before, which run beside it during a rollout. That wallet-api writes the same
 * columns as now, and the database gives its requests an ID and announces them too. That wallet-sync names the requests by
 * their times and listens to `deuro_frankencoin_reload`, which wallet-api goes on sending; the trigger still keeps the times
 * of the current rows apart for it.
 */
export const RELOAD_NAMED_CHANNEL = 'deuro_frankencoin_reload_named';
export const RELOAD_NAMED_FUNCTION = 'deuro_frankencoin_reload_named';

const TABLE = `"${DEURO_FRANKENCOIN_RELOAD_TABLE}"`;
const SAFE_PATH = 'SET search_path = pg_catalog, pg_temp';

/** The function of `1799562000000-DeuroFrankencoinReloadTime` with this path, and with what else it sets. */
const askedFunction = (setId: string): string => `CREATE OR REPLACE FUNCTION "${RELOAD_ASKED_FUNCTION}"()
    RETURNS trigger LANGUAGE plpgsql ${SAFE_PATH} AS $$
      DECLARE
        "asked" timestamptz := pg_catalog.clock_timestamp();
        "recent" timestamptz[] := '{}';
      BEGIN
        IF TG_OP = 'UPDATE' THEN
          "recent" := ARRAY(
            SELECT "at" FROM unnest(OLD."accepted_at") AS "at" WHERE "at" > "asked" - interval '60 seconds'
          );
          IF cardinality("recent") >= ${RELOADS_PER_MINUTE} THEN
            RETURN NULL;
          END IF;
        END IF;
        FOR "try" IN 1..${RELOAD_TIME_TRIES} LOOP
          IF pg_try_advisory_xact_lock((extract(epoch FROM "asked") * 1000000)::bigint) THEN
            PERFORM 1 FROM "public".${TABLE} WHERE "requested_at" = "asked";
            EXIT WHEN NOT FOUND;
          END IF;
          IF "try" = ${RELOAD_TIME_TRIES} THEN
            RAISE EXCEPTION 'no free time for a reload request' USING ERRCODE = 'lock_not_available';
          END IF;
          "asked" := greatest(pg_catalog.clock_timestamp(), "asked" + interval '1 microsecond');
        END LOOP;
        ${setId}
        NEW."requested_at" := "asked";
        NEW."done_at" := NULL;
        NEW."accepted_at" := "recent" || "asked";
        RETURN NEW;
      END
    $$`;

export class DeuroFrankencoinReloadId1799577000000 implements MigrationInterface {
  name = 'DeuroFrankencoinReloadId1799577000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // The default gives each row that is there an ID of its own. It rewrites the table, which has at most one small row
    // per account; from then on the trigger alone sets the ID.
    await queryRunner.query(`ALTER TABLE ${TABLE} ADD COLUMN "request_id" uuid NOT NULL DEFAULT gen_random_uuid()`);
    await queryRunner.query(`ALTER TABLE ${TABLE} ALTER COLUMN "request_id" DROP DEFAULT`);
    await queryRunner.query(askedFunction('NEW."request_id" := pg_catalog.gen_random_uuid();'));
    await queryRunner.query(`ALTER FUNCTION "${RELOAD_CHANGED_FUNCTION}"() ${SAFE_PATH}`);
    await queryRunner.query(`CREATE FUNCTION "${RELOAD_NAMED_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql ${SAFE_PATH} AS $$
      BEGIN
        PERFORM pg_notify(
          '${RELOAD_NAMED_CHANNEL}',
          NEW."request_id"::text || ':' || (extract(epoch FROM NEW."requested_at") * 1000000)::bigint::text
        );
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${RELOAD_NAMED_FUNCTION}"() FROM PUBLIC`);
    // After the write, not before it: the trigger before an insert also runs for a request the budget then refuses.
    await queryRunner.query(
      `CREATE TRIGGER "${RELOAD_NAMED_FUNCTION}_first" AFTER INSERT ON ${TABLE} FOR EACH ROW
       EXECUTE FUNCTION "${RELOAD_NAMED_FUNCTION}"()`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "${RELOAD_NAMED_FUNCTION}" AFTER UPDATE ON ${TABLE} FOR EACH ROW
       WHEN (OLD."request_id" IS DISTINCT FROM NEW."request_id")
       EXECUTE FUNCTION "${RELOAD_NAMED_FUNCTION}"()`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP FUNCTION "${RELOAD_NAMED_FUNCTION}"() CASCADE`);
    await queryRunner.query(`ALTER FUNCTION "${RELOAD_CHANGED_FUNCTION}"() RESET search_path`);
    await queryRunner.query(askedFunction(''));
    await queryRunner.query(`ALTER TABLE ${TABLE} DROP COLUMN "request_id"`);
  }
}
