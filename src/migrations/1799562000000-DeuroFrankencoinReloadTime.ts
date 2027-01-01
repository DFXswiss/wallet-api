import { MigrationInterface, QueryRunner } from 'typeorm';
import {
  DEURO_FRANKENCOIN_RELOAD_TABLE,
  RELOADS_PER_MINUTE,
  RELOAD_ASKED_FUNCTION,
} from './1799555000000-DeuroFrankencoinReload';

/**
 * The time of a reload request names it (`RELOAD_KEY`), so no two rows of `deuro_frankencoin_reload` may share one. Until
 * now wallet-api let the requests of all accounts write one after the other for that, under one advisory lock. Now the
 * database keeps the times apart, and no account waits for another one:
 *
 * - The trigger first decides on the budget of the account, whose row the statement has locked. A refused request ends
 *   there.
 * - Then it reserves a microsecond for the transaction with an advisory lock it only tries: when another transaction
 *   holds that microsecond, or a row has it, it takes the next one. It never waits, and gives up after
 *   `RELOAD_TIME_TRIES` with the SQLSTATE of a lock that is not free (55P03).
 * - A unique index guards the result. Alone it would not do: a second request with the time of one that has not committed
 *   yet would wait for that commit and then fail.
 *
 * Fits the wallet-api and wallet-sync of before, which run beside it during a rollout: their statements and their rights
 * stay as they are. The trigger gives also their requests a time of their own; the advisory lock the old wallet-api takes
 * is one no other code takes any more.
 */
export const RELOAD_TIME_INDEX = 'UQ_deuro_frankencoin_reload_requested_at';
/** Microseconds a request tries before it gives up: many times the connections of wallet-api that could hold one. */
export const RELOAD_TIME_TRIES = 100;

const TABLE = `"${DEURO_FRANKENCOIN_RELOAD_TABLE}"`;

/** The function of `1799555000000-DeuroFrankencoinReload`, with what it does between the budget and the write. */
const askedFunction = (reserveTime: string): string => `CREATE OR REPLACE FUNCTION "${RELOAD_ASKED_FUNCTION}"()
    RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "asked" timestamptz := clock_timestamp();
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
        ${reserveTime}
        NEW."requested_at" := "asked";
        NEW."done_at" := NULL;
        NEW."accepted_at" := "recent" || "asked";
        RETURN NEW;
      END
    $$`;

// Two statements, not one condition: the second one gets its snapshot only once the lock is held, so it sees the row of
// a transaction that held the microsecond before.
const RESERVE_TIME = `FOR "try" IN 1..${RELOAD_TIME_TRIES} LOOP
          IF pg_try_advisory_xact_lock((extract(epoch FROM "asked") * 1000000)::bigint) THEN
            PERFORM 1 FROM ${TABLE} WHERE "requested_at" = "asked";
            EXIT WHEN NOT FOUND;
          END IF;
          IF "try" = ${RELOAD_TIME_TRIES} THEN
            RAISE EXCEPTION 'no free time for a reload request' USING ERRCODE = 'lock_not_available';
          END IF;
          "asked" := greatest(clock_timestamp(), "asked" + interval '1 microsecond');
        END LOOP;`;

export class DeuroFrankencoinReloadTime1799562000000 implements MigrationInterface {
  name = 'DeuroFrankencoinReloadTime1799562000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // No request may write between the look for equal times and the commit of the index. The build would lock out writes
    // anyway, reads go on, and the table has at most one small row per account: this takes milliseconds.
    await queryRunner.query(`LOCK TABLE ${TABLE} IN SHARE ROW EXCLUSIVE MODE`);
    // Equal times are possible where the clock was set back. All rows but one move to the next free microsecond: a pending
    // one stays if there is one, because a run of the sync job may know it by its name. The trigger is off meanwhile, as
    // it would take each move for a request.
    await queryRunner.query(`ALTER TABLE ${TABLE} DISABLE TRIGGER "${RELOAD_ASKED_FUNCTION}"`);
    await queryRunner.query(`DO $$
      DECLARE
        "twin" record;
        "free" timestamptz;
      BEGIN
        FOR "twin" IN
          SELECT "wallet_account_id", "requested_at" FROM (
            SELECT "wallet_account_id", "requested_at", row_number() OVER (
              PARTITION BY "requested_at" ORDER BY "done_at" DESC NULLS FIRST, "wallet_account_id"
            ) AS "position" FROM ${TABLE}
          ) AS "r" WHERE "position" > 1
        LOOP
          "free" := "twin"."requested_at";
          LOOP
            "free" := "free" + interval '1 microsecond';
            PERFORM 1 FROM ${TABLE} WHERE "requested_at" = "free";
            EXIT WHEN NOT FOUND;
          END LOOP;
          UPDATE ${TABLE} SET "requested_at" = "free" WHERE "wallet_account_id" = "twin"."wallet_account_id";
        END LOOP;
      END
    $$`);
    await queryRunner.query(`ALTER TABLE ${TABLE} ENABLE TRIGGER "${RELOAD_ASKED_FUNCTION}"`);
    await queryRunner.query(`CREATE UNIQUE INDEX "${RELOAD_TIME_INDEX}" ON ${TABLE} ("requested_at")`);
    await queryRunner.query(askedFunction(RESERVE_TIME));
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(askedFunction(''));
    await queryRunner.query(`DROP INDEX "${RELOAD_TIME_INDEX}"`);
  }
}
