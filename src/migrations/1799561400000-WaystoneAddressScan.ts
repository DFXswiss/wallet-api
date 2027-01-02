import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/** The row of `sync_job_state` that says how the last scan of the live addresses ended (`WAYSTONE_UTXO_STATE`). */
export const SCAN_STATE_ROW = 'waystone.utxos';

/** The age in seconds up to which a scan that got through is current (`NODE_STATE_MAX_AGE_SECONDS` of wallet-api). */
export const SCAN_FRESH_SECONDS = 60;

/** The functions the sync service calls in the transaction of a scan. */
export const ADDRESS_SCAN_FUNCTIONS = [
  'waystone_scan_covered(text[])',
  'waystone_scan_uncovered(text[])',
  'waystone_scan_forget()',
];

/** The functions of the triggers: no role calls them. */
export const ADDRESS_SCAN_TRIGGER_FUNCTIONS = ['waystone_registration_set()', 'waystone_scan_state_changed()'];

/**
 * The proof that a scan read a live address, and the push of every change of `balanceStale` (README.md, "Live regtest
 * path"; docs/sync-service.md, "Shared mode", step 4).
 *
 * A scan reads the scripts that were live addresses when it chose them. An address registered after that is in no
 * answer of that scan, so its empty `waystone_utxo` says nothing about its coins, although the scan of "all live
 * addresses" got through. wallet-api therefore answers a balance as current only with a row here for the registration
 * it shows:
 *
 * - `waystone_live_address.registration`: the identity of one registration of one script by one account. The trigger
 *   `waystone_registration_set` gives a new one on every insert and whenever the script of the row changes, so a proof
 *   never passes to another address of the account, also not to the same address registered again later. Existing rows
 *   get one without a proof: they count as read after the first scan of the new code.
 * - `waystone_address_scan`: one row per registration a scan read (`registration`, and when first). Written only by
 *   `waystone_scan_covered`, removed only by `waystone_scan_forget`; wallet-api reads it.
 * - `waystone_scan_covered(scripts)`: called by the sync service in the transaction of a scan, right after it stored
 *   the answer for `scripts`. It records the registrations of these scripts that have no proof yet, as that statement
 *   sees them, and tells the open app of each such account (`NOTIFY wallet_account_changed, '<account>:chain'`): its
 *   balance is current from the commit on. Answers how many it recorded.
 * - `waystone_scan_uncovered(scripts)`: the opposite, for scripts a scan had to leave out because their own outputs are
 *   more than one answer of the node takes. It removes the proofs of their registrations and tells each such account:
 *   its balance is old from the commit on, while every other address stays current. Answers how many it removed.
 * - `waystone_scan_forget()`: removes the proofs of registrations that are gone; the scan calls it once per run.
 * - `waystone_scan_state_changed`: a trigger on the row `waystone.utxos` of `sync_job_state`. When a write of it
 *   changes whether the last scan counts as current (a scan missed after one that got through, or one that gets through
 *   after a missed or an old one), every account with a live address is told in the same transaction, so the
 *   notification arrives exactly at the commit and never for a run that rolls back. A scan that ends as the one before
 *   sends nothing.
 *
 * The balance needs the node as well. A write of `waystone_node_state` that changes whether the node is usable is told
 * to every open wallet by the trigger `waystone_node_changed` of the migration `1799561961000-WaystoneRulesVersion`,
 * so this migration adds none for it.
 *
 * The three functions of the scan and the trigger of the scan state run with the rights of the owner of the schema
 * (`SECURITY DEFINER`, a fixed `search_path` that ends with `pg_temp`, so no temporary object of a session stands in): the role of the sync service and the narrower role of an isolated Waystone
 * worker read only the scripts of the live addresses and no account, and stay so; no role gets a new right on a table,
 * and a worker role the infrastructure set up before this migration keeps working without a change. `EXECUTE` of the
 * three scan functions stays with `PUBLIC`, as for every function of the schema without a `REVOKE`: they take scripts
 * and answer a number, change no balance and no output, and can only say of a live address that a scan read it or left it out. The
 * trigger functions are revoked from `PUBLIC`, which does not stop a trigger, only a direct call.
 *
 * A sync service that is stopped sends nothing: after `SCAN_FRESH_SECONDS` without a scan wallet-api answers
 * `balanceStale` at the next request, and `balanceSyncedAt` tells the client from when on that is.
 */
export class WaystoneAddressScan1799561400000 implements MigrationInterface {
  name = 'WaystoneAddressScan1799561400000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(
      `ALTER TABLE "waystone_live_address" ADD COLUMN "registration" uuid NOT NULL DEFAULT gen_random_uuid()`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_waystone_live_address_registration" ON "waystone_live_address" ("registration")`,
    );
    await queryRunner.query(`CREATE FUNCTION "waystone_registration_set"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'INSERT' OR NEW."script_pubkey" IS DISTINCT FROM OLD."script_pubkey" THEN
          NEW."registration" := gen_random_uuid();
        ELSE
          NEW."registration" := OLD."registration";
        END IF;
        RETURN NEW;
      END
    $$`);
    await queryRunner.query(
      `CREATE TRIGGER "waystone_registration_set" BEFORE INSERT OR UPDATE ON "waystone_live_address"
       FOR EACH ROW EXECUTE FUNCTION "waystone_registration_set"()`,
    );

    await queryRunner.query(`CREATE TABLE "waystone_address_scan" (
      "registration" uuid NOT NULL,
      "scanned_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT "PK_waystone_address_scan" PRIMARY KEY ("registration")
    )`);
    await queryRunner.query(`GRANT SELECT ON "waystone_address_scan" TO "${API_ROLE}"`);

    await queryRunner.query(`CREATE FUNCTION "waystone_scan_covered"("scripts" text[]) RETURNS integer
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE
        "fresh" uuid[];
      BEGIN
        WITH "covered" AS (
          INSERT INTO "waystone_address_scan" ("registration")
          SELECT a."registration" FROM "waystone_live_address" a
           WHERE a."script_pubkey" = ANY("scripts")
             AND NOT EXISTS (SELECT 1 FROM "waystone_address_scan" s WHERE s."registration" = a."registration")
          ON CONFLICT ("registration") DO NOTHING
          RETURNING "registration"
        )
        SELECT array_agg(c."registration") INTO "fresh" FROM "covered" c;
        IF "fresh" IS NULL THEN
          RETURN 0;
        END IF;
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."wallet_account_id"::text || ':chain')
          FROM "waystone_live_address" a WHERE a."registration" = ANY("fresh");
        RETURN cardinality("fresh");
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "waystone_scan_uncovered"("scripts" text[]) RETURNS integer
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE
        "gone" uuid[];
      BEGIN
        WITH "uncovered" AS (
          DELETE FROM "waystone_address_scan" s USING "waystone_live_address" a
           WHERE a."registration" = s."registration" AND a."script_pubkey" = ANY("scripts")
          RETURNING s."registration"
        )
        SELECT array_agg(u."registration") INTO "gone" FROM "uncovered" u;
        IF "gone" IS NULL THEN
          RETURN 0;
        END IF;
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."wallet_account_id"::text || ':chain')
          FROM "waystone_live_address" a WHERE a."registration" = ANY("gone");
        RETURN cardinality("gone");
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "waystone_scan_forget"() RETURNS integer
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE
        "gone" integer;
      BEGIN
        DELETE FROM "waystone_address_scan" s
         WHERE NOT EXISTS (SELECT 1 FROM "waystone_live_address" a WHERE a."registration" = s."registration");
        GET DIAGNOSTICS "gone" = ROW_COUNT;
        RETURN "gone";
      END
    $$`);

    // Current: no scan missed since, and the last one that got through is at most SCAN_FRESH_SECONDS old and not in the
    // future of the database clock. The same test wallet-api makes when it answers `balanceStale`.
    const current = (row: string) =>
      `(${row}."last_error" IS NULL AND ${row}."last_success_at" IS NOT NULL
        AND ${row}."last_success_at" > clock_timestamp() - make_interval(secs => ${SCAN_FRESH_SECONDS})
        AND ${row}."last_success_at" <= clock_timestamp())`;
    await queryRunner.query(`CREATE FUNCTION "waystone_scan_state_changed"() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE
        "was" boolean := false;
      BEGIN
        IF TG_OP = 'UPDATE' THEN
          "was" := ${current('OLD')};
        END IF;
        IF "was" IS DISTINCT FROM ${current('NEW')} THEN
          PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."wallet_account_id"::text || ':chain')
            FROM "waystone_live_address" a;
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(
      `CREATE TRIGGER "waystone_scan_state_changed" AFTER INSERT OR UPDATE ON "sync_job_state"
       FOR EACH ROW WHEN (NEW."job" = '${SCAN_STATE_ROW}') EXECUTE FUNCTION "waystone_scan_state_changed"()`,
    );
    for (const fn of ADDRESS_SCAN_TRIGGER_FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER IF EXISTS "waystone_scan_state_changed" ON "sync_job_state"`);
    await queryRunner.query(`DROP TRIGGER IF EXISTS "waystone_registration_set" ON "waystone_live_address"`);
    for (const fn of [...ADDRESS_SCAN_FUNCTIONS, ...ADDRESS_SCAN_TRIGGER_FUNCTIONS]) {
      await queryRunner.query(`DROP FUNCTION IF EXISTS ${fn}`);
    }
    await queryRunner.query(`DROP TABLE IF EXISTS "waystone_address_scan"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_waystone_live_address_registration"`);
    await queryRunner.query(`ALTER TABLE "waystone_live_address" DROP COLUMN IF EXISTS "registration"`);
  }
}
