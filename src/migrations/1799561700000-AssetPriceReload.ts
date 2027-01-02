import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/**
 * The reload of the current prices (docs/asset-prices.md, "Reload of the current prices"): one row per account that
 * asked for a fresh comparison of the current prices with their source. It works like the reload of the contract state
 * (`1799555000000-DeuroFrankencoinReload`), with a table, a channel and a budget of its own.
 *
 * - `requested_at`: when the comparison was last asked for. wallet-api asks by writing it and sends `NOTIFY
 *   asset_price_reload` with that time (`PRICE_RELOAD_KEY`), which wakes the sync service. The database sets the value
 *   to the time of the request, also of one that joins a reload that still runs.
 * - `done_at`: null until a request to the source that began after that time was answered and its prices are stored.
 *   Only the sync service may write it. The database itself clears it with every accepted request, so wallet-api needs
 *   no right on it and cannot report a reload as done that never ran.
 * - `accepted_at`: the times of the requests accepted within the last 60 seconds. Only the database writes it. An
 *   account with `PRICE_RELOADS_PER_MINUTE` of them is refused: the trigger skips the row, so nothing changes and the
 *   statement returns no row. The row is locked while the trigger counts, so the budget holds for all instances of
 *   wallet-api together, and over a restart.
 *
 * Live event (README.md, "Live events"): every accepted request and the end of a reload send `NOTIFY
 * wallet_account_changed, '<account id>:priceReload'` in their transaction, to the account that asked. The event names
 * no state: `done_at` alone tells whether the reload still runs. A refused request sends nothing.
 */
export const ASSET_PRICE_RELOAD_TABLE = 'asset_price_reload';
export const ASSET_PRICE_RELOAD_CHANNEL = 'asset_price_reload';
export const PRICE_RELOAD_ASKED_FUNCTION = 'asset_price_reload_asked';
export const PRICE_RELOAD_CHANGED_FUNCTION = 'asset_price_reload_changed';
/** Reloads an account may ask for within 60 seconds. What all accounts together cost the source is bounded apart. */
export const PRICE_RELOADS_PER_MINUTE = 4;

const TABLE = `"${ASSET_PRICE_RELOAD_TABLE}"`;

export class AssetPriceReload1799561700000 implements MigrationInterface {
  name = 'AssetPriceReload1799561700000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "asset_price_reload" (
      "wallet_account_id" uuid PRIMARY KEY REFERENCES "wallet_account"("id") ON DELETE CASCADE,
      "requested_at" timestamptz NOT NULL,
      "done_at" timestamptz,
      "accepted_at" timestamptz[] NOT NULL
    )`);
    // Every run of the quote job looks for the pending requests.
    await queryRunner.query(
      `CREATE INDEX "IDX_asset_price_reload_pending" ON ${TABLE} ("requested_at") WHERE "done_at" IS NULL`,
    );
    await queryRunner.query(`CREATE FUNCTION "${PRICE_RELOAD_ASKED_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        "asked" timestamptz := clock_timestamp();
        "recent" timestamptz[] := '{}';
      BEGIN
        NEW."requested_at" := "asked";
        IF TG_OP = 'UPDATE' THEN
          "recent" := ARRAY(
            SELECT "at" FROM unnest(OLD."accepted_at") AS "at" WHERE "at" > "asked" - interval '60 seconds'
          );
          IF cardinality("recent") >= ${PRICE_RELOADS_PER_MINUTE} THEN
            RETURN NULL;
          END IF;
        END IF;
        NEW."done_at" := NULL;
        NEW."accepted_at" := "recent" || "asked";
        RETURN NEW;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${PRICE_RELOAD_ASKED_FUNCTION}"() FROM PUBLIC`);
    await queryRunner.query(
      `CREATE TRIGGER "${PRICE_RELOAD_ASKED_FUNCTION}" BEFORE INSERT OR UPDATE OF "requested_at" ON ${TABLE} FOR EACH ROW
       EXECUTE FUNCTION "${PRICE_RELOAD_ASKED_FUNCTION}"()`,
    );
    await queryRunner.query(`CREATE FUNCTION "${PRICE_RELOAD_CHANGED_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':priceReload');
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${PRICE_RELOAD_CHANGED_FUNCTION}"() FROM PUBLIC`);
    // After the write, not before it: the trigger before an insert also runs for a request the budget then refuses.
    await queryRunner.query(
      `CREATE TRIGGER "${PRICE_RELOAD_CHANGED_FUNCTION}_first" AFTER INSERT ON ${TABLE} FOR EACH ROW
       EXECUTE FUNCTION "${PRICE_RELOAD_CHANGED_FUNCTION}"()`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "${PRICE_RELOAD_CHANGED_FUNCTION}" AFTER UPDATE ON ${TABLE} FOR EACH ROW
       WHEN (OLD."accepted_at" IS DISTINCT FROM NEW."accepted_at" OR (OLD."done_at" IS NULL AND NEW."done_at" IS NOT NULL))
       EXECUTE FUNCTION "${PRICE_RELOAD_CHANGED_FUNCTION}"()`,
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
    await queryRunner.query(`DROP FUNCTION "${PRICE_RELOAD_CHANGED_FUNCTION}"(), "${PRICE_RELOAD_ASKED_FUNCTION}"()`);
  }
}
