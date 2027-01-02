import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';
import { assetReloadKey } from '../prices/asset-reload-key';

/**
 * The reload of an asset (docs/asset-prices.md, "Reload"): one row per account, asset and part that the account asked a
 * fresh comparison with the source for. `part` is what is compared. This migration knows `price` alone, the price and the
 * history of `currency` and `period`; a later one may allow another part, which then uses the same row, budget, channel
 * and live event.
 *
 * - `requested_at`: when the comparison was last asked for. wallet-api asks by writing it. The database sets the value to
 *   the time of the request and gives every current request a time of its own. No account waits
 *   for another one for it: the trigger reserves a microsecond with an advisory lock it only tries, and takes the next
 *   one when another transaction holds it or a row has it, as the reload of the contract state does
 *   (`1799562000000-DeuroFrankencoinReloadTime`). It gives up after `ASSET_RELOAD_TIME_TRIES` with the SQLSTATE of a
 *   lock that is not free (55P03). A unique index guards the result.
 * - `request_id`: a random UUID the trigger sets with every accepted request, never one a request had before. It names
 *   the request, as in `1799577000000-DeuroFrankencoinReloadId`: the time cannot, because the time a row had before its
 *   account asked again is free, and another request may get it where the clock of the database stands or repeats. A run
 *   that began before would then end that other request with the result of the first. Neither role may write the column.
 * - `done_at`, `result`, `reason`: null until the sync service has compared. Only the sync service may write them. The
 *   database itself clears them with every accepted request, so wallet-api needs no right on them and can never report a
 *   comparison that did not run.
 * - `accepted_at`: the times of the requests of this row accepted within the last 24 hours. Only the database writes it.
 *   An account with 10 accepted requests in 60 seconds or 100 in 24 hours, over all its rows, is refused: the trigger
 *   skips the row, so nothing changes and the statement returns no row. It counts under an advisory lock of the account,
 *   so the limits hold for all instances of wallet-api together, and over a restart. Only another request of the same
 *   account can hold that lock, for the moment of its statement; the statement of wallet-api bounds the wait with a
 *   `lock_timeout` (`AssetReloadStore`).
 *
 * A request for the currency and period a comparison that still runs was asked for joins it: the row stays as it is, and
 * the request counts for no limit. With another currency or period it takes its place.
 *
 * Every accepted request sends `NOTIFY asset_reload, '<part>:<request_id>:<time of the request in microseconds>'`, which
 * wakes the sync service and names the request to it (`assetReloadKey`). Every
 * accepted request and every end send `NOTIFY wallet_account_changed, '<account id>:assetReload'` (README.md, "Live
 * events"), to the account that asked. The event names no state: the route of the reload tells it.
 *
 * `price_request_day.reloads` counts how many of the requests to the price source of a UTC day (`count`) a reload caused.
 */
export const ASSET_RELOAD_CHANNEL = 'asset_reload';
export const ASSET_RELOAD_ASKED_FUNCTION = 'asset_reload_asked';
export const ASSET_RELOAD_CHANGED_FUNCTION = 'asset_reload_changed';
/**
 * First key of the advisory transaction lock of the reload requests of one account, which counts its limits over all its
 * rows; the second key is `hashtext(account id)`.
 */
export const ASSET_RELOAD_ADVISORY_LOCK = 481201060;
export const ASSET_RELOAD_TIME_INDEX = 'UQ_asset_reload_requested_at';
/** Microseconds a request tries before it gives up: many times the connections of wallet-api that could hold one. */
export const ASSET_RELOAD_TIME_TRIES = 100;

// Two statements, not one condition: the second one gets its snapshot only once the lock is held, so it sees the row of
// a transaction that held the microsecond before. The keys are those of the reload of the contract state: a microsecond
// one of the two holds is simply not free for the other.
const RESERVE_TIME = `FOR "try" IN 1..${ASSET_RELOAD_TIME_TRIES} LOOP
          IF pg_try_advisory_xact_lock((extract(epoch FROM "asked") * 1000000)::bigint) THEN
            PERFORM 1 FROM "asset_reload" AS t WHERE t."requested_at" = "asked";
            EXIT WHEN NOT FOUND;
          END IF;
          IF "try" = ${ASSET_RELOAD_TIME_TRIES} THEN
            RAISE EXCEPTION 'no free time for a reload request' USING ERRCODE = 'lock_not_available';
          END IF;
          "asked" := greatest(clock_timestamp(), "asked" + interval '1 microsecond');
        END LOOP;`;
/** Reloads an account may ask for, over all its assets. */
export const ASSET_RELOADS_PER_MINUTE = 10;
export const ASSET_RELOADS_PER_DAY = 100;

export class AssetReload1799561500000 implements MigrationInterface {
  name = 'AssetReload1799561500000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "asset_reload" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account"("id") ON DELETE CASCADE,
      "asset" text NOT NULL CHECK ("asset" ~ '^(test:)?[A-Za-z0-9][A-Za-z0-9.]{0,15}$'),
      "part" text NOT NULL CONSTRAINT "asset_reload_part" CHECK ("part" IN ('price')),
      "currency" text CHECK ("currency" IN ('chf', 'eur', 'usd')),
      "period" text CHECK ("period" IN ('1d', '1w', '1m', '1y', 'all')),
      "requested_at" timestamptz NOT NULL,
      "request_id" uuid NOT NULL,
      "done_at" timestamptz,
      "result" text CHECK ("result" IN ('unchanged', 'changed', 'failed')),
      "reason" text CHECK ("reason" ~ '^[a-z_]{1,32}$'),
      "accepted_at" timestamptz[] NOT NULL,
      PRIMARY KEY ("wallet_account_id", "asset", "part"),
      CHECK ("part" <> 'price' OR ("currency" IS NOT NULL AND "period" IS NOT NULL)),
      CHECK (("done_at" IS NULL) = ("result" IS NULL)),
      CHECK (("result" IS NOT DISTINCT FROM 'failed') = ("reason" IS NOT NULL))
    )`);
    // Every run of the sync job looks for the pending requests, in the order of their times, and ends them by their name.
    await queryRunner.query(
      `CREATE INDEX "IDX_asset_reload_pending" ON "asset_reload" ("part", "requested_at") WHERE "done_at" IS NULL`,
    );
    // No two requests share a time (`RESERVE_TIME`), and the look for a taken one reads this index.
    await queryRunner.query(`CREATE UNIQUE INDEX "${ASSET_RELOAD_TIME_INDEX}" ON "asset_reload" ("requested_at")`);
    // Before an insert as well: `INSERT … ON CONFLICT DO UPDATE` runs the trigger of the insert first, and then that of
    // the update, which decides again with what was committed meanwhile.
    await queryRunner.query(`CREATE FUNCTION "${ASSET_RELOAD_ASKED_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "asked" timestamptz;
        "minute" integer;
        "day" integer;
      BEGIN
        PERFORM pg_advisory_xact_lock(${ASSET_RELOAD_ADVISORY_LOCK}, hashtext(NEW."wallet_account_id"::text));
        "asked" := clock_timestamp();
        IF EXISTS (
          SELECT 1 FROM "asset_reload" AS r
          WHERE r."wallet_account_id" = NEW."wallet_account_id" AND r."asset" = NEW."asset" AND r."part" = NEW."part"
            AND r."done_at" IS NULL AND r."currency" IS NOT DISTINCT FROM NEW."currency"
            AND r."period" IS NOT DISTINCT FROM NEW."period"
        ) THEN
          IF TG_OP = 'UPDATE' THEN
            RETURN OLD;
          END IF;
          NEW."requested_at" := "asked";
          NEW."request_id" := gen_random_uuid();
          NEW."accepted_at" := ARRAY["asked"];
          RETURN NEW;
        END IF;
        SELECT count(*) FILTER (WHERE a."at" > "asked" - interval '60 seconds'), count(*) INTO "minute", "day"
        FROM "asset_reload" AS r CROSS JOIN unnest(r."accepted_at") AS a("at")
        WHERE r."wallet_account_id" = NEW."wallet_account_id" AND a."at" > "asked" - interval '24 hours';
        IF "minute" >= ${ASSET_RELOADS_PER_MINUTE} OR "day" >= ${ASSET_RELOADS_PER_DAY} THEN
          RETURN NULL;
        END IF;
        ${RESERVE_TIME}
        NEW."requested_at" := "asked";
        NEW."request_id" := gen_random_uuid();
        NEW."done_at" := NULL;
        NEW."result" := NULL;
        NEW."reason" := NULL;
        NEW."accepted_at" := ARRAY["asked"];
        IF TG_OP = 'UPDATE' THEN
          NEW."accepted_at" := ARRAY(
            SELECT a."at" FROM unnest(OLD."accepted_at") AS a("at") WHERE a."at" > "asked" - interval '24 hours'
          ) || "asked";
        END IF;
        RETURN NEW;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${ASSET_RELOAD_ASKED_FUNCTION}"() FROM PUBLIC`);
    await queryRunner.query(
      `CREATE TRIGGER "${ASSET_RELOAD_ASKED_FUNCTION}"
       BEFORE INSERT OR UPDATE OF "currency", "period", "requested_at" ON "asset_reload" FOR EACH ROW
       EXECUTE FUNCTION "${ASSET_RELOAD_ASKED_FUNCTION}"()`,
    );
    await queryRunner.query(`CREATE FUNCTION "${ASSET_RELOAD_CHANGED_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':assetReload');
        IF NEW."done_at" IS NULL THEN
          PERFORM pg_notify('${ASSET_RELOAD_CHANNEL}', NEW."part" || ':' || ${assetReloadKey('NEW')});
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${ASSET_RELOAD_CHANGED_FUNCTION}"() FROM PUBLIC`);
    // After the write, not before it: the trigger before an insert also runs for a request that is then refused.
    await queryRunner.query(
      `CREATE TRIGGER "${ASSET_RELOAD_CHANGED_FUNCTION}_first" AFTER INSERT ON "asset_reload" FOR EACH ROW
       EXECUTE FUNCTION "${ASSET_RELOAD_CHANGED_FUNCTION}"()`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "${ASSET_RELOAD_CHANGED_FUNCTION}" AFTER UPDATE ON "asset_reload" FOR EACH ROW
       WHEN (OLD."accepted_at" IS DISTINCT FROM NEW."accepted_at" OR (OLD."done_at" IS NULL AND NEW."done_at" IS NOT NULL))
       EXECUTE FUNCTION "${ASSET_RELOAD_CHANGED_FUNCTION}"()`,
    );
    // No statement of a build before this column names it, and the default holds for the days such a build counts.
    await queryRunner.query(
      `ALTER TABLE "price_request_day" ADD COLUMN "reloads" integer NOT NULL DEFAULT 0
         CONSTRAINT "price_request_day_reloads" CHECK ("reloads" BETWEEN 0 AND "count")`,
    );
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(
      `GRANT SELECT, INSERT ("wallet_account_id", "asset", "part", "currency", "period", "requested_at"),
         UPDATE ("currency", "period", "requested_at")
       ON "asset_reload" TO "${API_ROLE}"`,
    );
    await queryRunner.query(`GRANT SELECT, UPDATE ("done_at", "result", "reason") ON "asset_reload" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "price_request_day" DROP COLUMN "reloads"`);
    await queryRunner.query(`DROP TABLE "asset_reload"`);
    await queryRunner.query(`DROP FUNCTION "${ASSET_RELOAD_CHANGED_FUNCTION}"(), "${ASSET_RELOAD_ASKED_FUNCTION}"()`);
  }
}
