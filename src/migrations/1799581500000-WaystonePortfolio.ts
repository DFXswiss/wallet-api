import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** The channel that tells the portfolio of the sync service that a Waystone balance, or its state, changed. */
export const WAYSTONE_PORTFOLIO_CHANNEL = 'waystone_portfolio';

/** The functions the portfolio reads, with the roles that may call each; no other role may. */
export const WAYSTONE_PORTFOLIO_READS: readonly (readonly [signature: string, roles: readonly string[]])[] = [
  ['waystone_portfolio_wallets(uuid, smallint)', [API_ROLE, SYNC_ROLE]],
  ['waystone_portfolio_state(uuid, smallint)', [SYNC_ROLE]],
  ['waystone_portfolio_changes(uuid, smallint)', [SYNC_ROLE]],
  ['waystone_portfolio_current(smallint)', [SYNC_ROLE]],
];

/** The functions of the triggers: no role calls them. */
export const WAYSTONE_PORTFOLIO_TRIGGER_FUNCTIONS = [
  'waystone_portfolio_outputs()',
  'waystone_portfolio_address()',
  'waystone_portfolio_proof()',
  'waystone_portfolio_node()',
  'waystone_portfolio_scan()',
] as const;

/** Every trigger with its table. */
export const WAYSTONE_PORTFOLIO_TRIGGERS: readonly (readonly [table: string, trigger: string])[] = [
  ['waystone_utxo', 'waystone_portfolio_outputs_insert'],
  ['waystone_utxo', 'waystone_portfolio_outputs_delete'],
  ['waystone_live_address', 'waystone_portfolio_address'],
  ['waystone_address_scan', 'waystone_portfolio_proof'],
  ['waystone_node_state', 'waystone_portfolio_node'],
  ['sync_job_state', 'waystone_portfolio_scan'],
];

const SCAN_STATE_ROW = 'waystone.utxos';
/** The age up to which wallet-api takes the state of the node and the last scan for current. */
const FRESH = `interval '60 seconds'`;

/** Whether the last check of this row of `waystone_node_state` found a usable node. */
const foundUsable = (row: string) => `(${row}."status" = 'ok' AND ${row}."rules_checked_at" = ${row}."checked_at")`;

/**
 * The balance of the Waystone test network for the stored portfolio (README.md, "Portfolio"; docs/sync-service.md,
 * "Portfolio", source `waystone`): what the portfolio reads, and the event for each change of it.
 *
 * - `waystone_balance_change`: how much the outputs of a script changed in one transaction of the sync service, and when.
 *   The outputs hold no time and the ones that were spent are gone, so this is the only record of the history of a
 *   balance. The trigger on `waystone_utxo` writes it in the transaction that changes the outputs, in both modes alike:
 *   a payment with change, whose output goes and comes back smaller, is one change by what it cost. The changes of a
 *   script add up to its stored outputs. Each stored balance starts with one change at the time of this migration. No
 *   role reads or writes the table itself.
 * - `waystone_portfolio_wallets(account, rules)`: the live address of the account, or of every account with null, in a
 *   rules generation, as its registration (migration `1799561400000-WaystoneAddressScan`), which another address of the
 *   account does not share and the same address registered again keeps.
 * - `waystone_portfolio_state(account, rules)`: the sum of its stored outputs, whether a scan read the address, and since
 *   when the sum is known at least: null while no scan read the address and no output of it is stored, because then
 *   nothing says that the balance is 0.
 * - `waystone_portfolio_changes(account, rules)`: the changes of its script.
 * - `waystone_portfolio_current(rules)`: whether the node and the last scan of all live addresses are current, by the
 *   rule of `balanceStale` of `GET live/account`, when that scan ended, and whether both count apart from their age
 *   (`usable`), which only a write changes, so the sync service can tell a lost event from the passing of time.
 * - The triggers send `NOTIFY waystone_portfolio` without a payload, in the transaction of the write, when a write changes
 *   one of these answers: an output, the address, the proof of its scan, whether the node is usable, and whether the last
 *   scan counts. A check or a scan that ends as the one before sends nothing. The sync service that computes the
 *   portfolio listens, also when an isolated worker runs the Waystone job.
 *
 * The functions that read an account, and the one that records a change, run with the rights of the schema owner
 * (`SECURITY DEFINER`, a fixed `search_path` that ends with `pg_temp`): the sync role may not read which account an
 * address belongs to, and the role of an isolated worker neither that nor the balances. `EXECUTE` is revoked from
 * `PUBLIC` and granted to the roles of `WAYSTONE_PORTFOLIO_READS`, so a worker gets no new right and needs none: revoking
 * it stops a direct call, never a trigger.
 */
export class WaystonePortfolio1799581500000 implements MigrationInterface {
  name = 'WaystonePortfolio1799581500000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));

    await queryRunner.query(`CREATE TABLE "waystone_balance_change" (
      "rules_version" smallint NOT NULL,
      "script_pubkey" text NOT NULL,
      "changed_at" timestamptz NOT NULL,
      "amount_sats" bigint NOT NULL,
      CONSTRAINT "PK_waystone_balance_change" PRIMARY KEY ("rules_version", "script_pubkey", "changed_at")
    )`);
    await queryRunner.query(`INSERT INTO "waystone_balance_change"
      SELECT "rules_version", "script_pubkey", now(), sum("amount_sats") FROM "waystone_utxo" GROUP BY 1, 2`);

    await this.createReads(queryRunner);
    await this.createEvents(queryRunner);
  }

  private async createReads(queryRunner: QueryRunner): Promise<void> {
    const definer = `SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp`;
    // Two statements, so the one of a single account is planned with the key of the account.
    const wallets = `SELECT l."wallet_account_id", l."registration", l."script_pubkey"
          FROM "waystone_live_address" l WHERE l."rules_version" = "rules"`;
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_wallets"("of_account" uuid, "rules" smallint)
      RETURNS TABLE ("account" uuid, "registration" uuid, "script" text) LANGUAGE plpgsql STABLE ${definer} AS $$
      BEGIN
        IF "of_account" IS NULL THEN
          RETURN QUERY ${wallets};
        ELSE
          RETURN QUERY ${wallets} AND l."wallet_account_id" = "of_account";
        END IF;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_state"("of_account" uuid, "rules" smallint)
      RETURNS TABLE ("account" uuid, "balance_sats" bigint, "scanned" boolean, "known_at" timestamptz)
      LANGUAGE sql STABLE ${definer} AS $$
        SELECT b."account", b."sats", b."scanned_at" IS NOT NULL, CASE
            WHEN b."scanned_at" IS NOT NULL THEN b."scanned_at"
            WHEN b."sats" > 0 THEN (SELECT max(c."changed_at") FROM "waystone_balance_change" c
              WHERE c."rules_version" = "rules" AND c."script_pubkey" = b."script")
          END
        FROM (
          SELECT w."account", w."script",
            (SELECT coalesce(sum(u."amount_sats"), 0)::bigint FROM "waystone_utxo" u
              WHERE u."script_pubkey" = w."script" AND u."rules_version" = "rules") AS "sats",
            (SELECT s."scanned_at" FROM "waystone_address_scan" s
              WHERE s."registration" = w."registration") AS "scanned_at"
          FROM "waystone_portfolio_wallets"("of_account", "rules") w
        ) b
    $$`);
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_changes"("of_account" uuid, "rules" smallint)
      RETURNS TABLE ("account" uuid, "changed_at" timestamptz, "amount_sats" bigint)
      LANGUAGE sql STABLE ${definer} AS $$
        SELECT w."account", c."changed_at", c."amount_sats"
        FROM "waystone_portfolio_wallets"("of_account", "rules") w JOIN "waystone_balance_change" c
          ON c."rules_version" = "rules" AND c."script_pubkey" = w."script"
        WHERE c."amount_sats" <> 0
    $$`);
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_current"("rules" smallint)
      RETURNS TABLE ("current" boolean, "scanned_at" timestamptz, "usable" boolean) LANGUAGE sql AS $$
        SELECT EXISTS (SELECT 1 FROM "waystone_node_state" n WHERE n."id" = 1 AND n."rules_version" = "rules"
              AND ${foundUsable('n')} AND n."checked_at" > clock_timestamp() - ${FRESH})
            AND EXISTS (SELECT 1 FROM "sync_job_state" s WHERE s."job" = '${SCAN_STATE_ROW}' AND s."last_error" IS NULL
              AND s."last_success_at" > clock_timestamp() - ${FRESH} AND s."last_success_at" <= clock_timestamp()),
          (SELECT s."last_success_at" FROM "sync_job_state" s WHERE s."job" = '${SCAN_STATE_ROW}'),
          EXISTS (SELECT 1 FROM "waystone_node_state" n WHERE n."id" = 1 AND n."rules_version" = "rules"
              AND ${foundUsable('n')})
            AND EXISTS (SELECT 1 FROM "sync_job_state" s WHERE s."job" = '${SCAN_STATE_ROW}' AND s."last_error" IS NULL)
    $$`);
    for (const [signature, roles] of WAYSTONE_PORTFOLIO_READS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`);
      for (const role of roles) {
        await queryRunner.query(`GRANT EXECUTE ON FUNCTION ${signature} TO "${role}"`);
      }
    }
  }

  private async createEvents(queryRunner: QueryRunner): Promise<void> {
    const notify = `PERFORM pg_notify('${WAYSTONE_PORTFOLIO_CHANNEL}', '');`;
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_outputs"() RETURNS trigger LANGUAGE plpgsql
      SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        INSERT INTO "waystone_balance_change" AS c ("rules_version", "script_pubkey", "changed_at", "amount_sats")
        SELECT r."rules_version", r."script_pubkey", now(),
          sum(CASE WHEN TG_OP = 'INSERT' THEN r."amount_sats" ELSE -r."amount_sats" END)
        FROM "changed_rows" r GROUP BY 1, 2
        ON CONFLICT ("rules_version", "script_pubkey", "changed_at")
          DO UPDATE SET "amount_sats" = c."amount_sats" + EXCLUDED."amount_sats";
        IF FOUND THEN
          ${notify}
        END IF;
        RETURN NULL;
      END
    $$`);
    // The columns are compared in the functions and not in a WHEN of the trigger, which would bind the columns to it.
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_address"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'INSERT' OR OLD."registration" IS DISTINCT FROM NEW."registration"
          OR OLD."rules_version" IS DISTINCT FROM NEW."rules_version" THEN
          ${notify}
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_proof"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        ${notify}
        RETURN NULL;
      END
    $$`);
    // Usable now and not before or the other way round, also by a check that ends more than 60 s without one.
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_node"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'INSERT' OR ${foundUsable('OLD')} IS DISTINCT FROM ${foundUsable('NEW')}
          OR OLD."rules_version" IS DISTINCT FROM NEW."rules_version"
          OR (NEW."status" = 'ok' AND OLD."checked_at" <= clock_timestamp() - ${FRESH}) THEN
          ${notify}
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_scan"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'INSERT' OR (OLD."last_error" IS NULL) <> (NEW."last_error" IS NULL)
          OR (NEW."last_error" IS NULL AND coalesce(OLD."last_success_at" <= clock_timestamp() - ${FRESH}, true)) THEN
          ${notify}
        END IF;
        RETURN NULL;
      END
    $$`);
    for (const signature of WAYSTONE_PORTFOLIO_TRIGGER_FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`);
    }

    for (const [event, rows] of [
      ['insert', 'NEW'],
      ['delete', 'OLD'],
    ]) {
      await queryRunner.query(`CREATE TRIGGER "waystone_portfolio_outputs_${event}" AFTER ${event.toUpperCase()}
        ON "waystone_utxo" REFERENCING ${rows} TABLE AS "changed_rows"
        FOR EACH STATEMENT EXECUTE FUNCTION "waystone_portfolio_outputs"()`);
    }
    for (const [table, name, events, when] of [
      ['waystone_live_address', 'waystone_portfolio_address', 'INSERT OR UPDATE', ''],
      ['waystone_address_scan', 'waystone_portfolio_proof', 'INSERT OR DELETE', ''],
      ['waystone_node_state', 'waystone_portfolio_node', 'INSERT OR UPDATE', ''],
      ['sync_job_state', 'waystone_portfolio_scan', 'INSERT OR UPDATE', `WHEN (NEW."job" = '${SCAN_STATE_ROW}')`],
    ]) {
      await queryRunner.query(
        `CREATE TRIGGER "${name}" AFTER ${events} ON "${table}" FOR EACH ROW ${when} EXECUTE FUNCTION "${name}"()`,
      );
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Only the history of play coins is lost; the outputs stay, and `up` starts their history again.
    for (const [table, trigger] of WAYSTONE_PORTFOLIO_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${trigger}" ON "${table}"`);
    }
    for (const signature of [
      ...WAYSTONE_PORTFOLIO_TRIGGER_FUNCTIONS,
      ...WAYSTONE_PORTFOLIO_READS.map(([read]) => read),
    ]) {
      await queryRunner.query(`DROP FUNCTION ${signature}`);
    }
    await queryRunner.query(`DROP TABLE "waystone_balance_change"`);
  }
}
