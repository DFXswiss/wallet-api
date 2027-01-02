import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The channel that tells the portfolio of the sync service that a Waystone balance, or its state, changed. The payload is
 * the number of the transaction that wrote it, which with the channel is the mark of the notification.
 */
export const WAYSTONE_PORTFOLIO_CHANNEL = 'waystone_portfolio';

/**
 * The channel that tells the sync service of every check of the node and every scan that changed none of it: the time at
 * which the balances become old has moved (`waystone_portfolio_current`). The payload is the number of the transaction here
 * too. A transaction can tell both, and each has a mark of its own: this one starts no run of the portfolio by itself, so it
 * must never stand for the other.
 */
export const WAYSTONE_PORTFOLIO_CHECK_CHANNEL = 'waystone_portfolio_check';

/** The functions the portfolio calls, with the roles that may call each; no other role may. */
export const WAYSTONE_PORTFOLIO_READS: readonly (readonly [signature: string, roles: readonly string[]])[] = [
  ['waystone_portfolio_wallets(uuid, smallint)', [API_ROLE, SYNC_ROLE]],
  ['waystone_portfolio_state(uuid, smallint)', [SYNC_ROLE]],
  ['waystone_portfolio_changes(uuid, smallint)', [SYNC_ROLE]],
  ['waystone_portfolio_current(smallint, timestamptz)', [SYNC_ROLE]],
  ['waystone_portfolio_marks()', [SYNC_ROLE]],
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

/**
 * The tables with a trigger, in the order a scan writes them, so `up` waits for a running scan and never in a circle with
 * it; the one of the addresses last, so nobody waits with a registration while `up` waits for a scan.
 */
export const WAYSTONE_PORTFOLIO_LOCKED = [
  'waystone_address_scan',
  'sync_job_state',
  'waystone_utxo',
  'waystone_node_state',
  'waystone_live_address',
] as const;

/**
 * The advisory lock every run of the Waystone job takes before it reads or writes anything (`WAYSTONE_RUN_LOCK` of
 * src/sync/waystone/waystone-store.ts). `down` takes it first.
 */
export const WAYSTONE_PORTFOLIO_RUN_LOCK = 7_249_000_002;

const LOCK_TABLES = `LOCK TABLE ${WAYSTONE_PORTFOLIO_LOCKED.map((table) => `"${table}"`).join(', ')} IN SHARE ROW EXCLUSIVE MODE`;

const SCAN_STATE_ROW = 'waystone.utxos';
/** The age up to which wallet-api takes the state of the node and the last scan for current. */
const FRESH = `interval '60 seconds'`;

/** Whether a time is at most that old and not in the future of the database clock, which may have been set back. */
const fresh = (time: string) => `${time} > clock_timestamp() - ${FRESH} AND ${time} <= clock_timestamp()`;

/** Whether the last check of this row of `waystone_node_state` found a usable node. */
const foundUsable = (row: string) => `(${row}."status" = 'ok' AND ${row}."rules_checked_at" = ${row}."checked_at")`;

/** Whether this row of `waystone_node_state` says that the node is usable now. */
const nodeCurrent = (row: string) => `(${foundUsable(row)} AND ${fresh(`${row}."checked_at"`)})`;

/** Whether this row of `sync_job_state` says that the last scan of all live addresses is current. */
const scanCurrent = (row: string) => `(${row}."last_error" IS NULL AND ${fresh(`${row}."last_success_at"`)})`;

/** How long a mark waits for a run of the portfolio; without one for that long, the next scan removes it. */
const MARK_KEPT = `interval '1 hour'`;

/** SQL: removes the marks `where` names, without waiting for one another transaction is removing. */
const dropMarksSql = (where = ''): string => `DELETE FROM "waystone_portfolio_mark" m
          WHERE (m."transaction", m."channel") IN (SELECT k."transaction", k."channel"
            FROM "waystone_portfolio_mark" k ${where} FOR UPDATE SKIP LOCKED)`;

/**
 * SQL: removes the changes of the scripts `scripts` names that are no live address any more and hold no stored output.
 * They add up to 0 and nobody can read them; the same address registered again starts with the outputs its scan stores.
 */
const dropChangesSql = (scripts: string): string => `DELETE FROM "waystone_balance_change" c
          USING (SELECT DISTINCT r."rules_version", r."script_pubkey" FROM "${scripts}" r) g
          WHERE c."rules_version" = g."rules_version" AND c."script_pubkey" = g."script_pubkey"
            AND NOT EXISTS (SELECT 1 FROM "waystone_live_address" l
              WHERE l."script_pubkey" = g."script_pubkey" AND l."rules_version" = g."rules_version")
            AND NOT EXISTS (SELECT 1 FROM "waystone_utxo" u
              WHERE u."script_pubkey" = g."script_pubkey" AND u."rules_version" = g."rules_version");`;

/** The function of `1799561400000-WaystoneAddressScan` a scan calls once per run, with what it removes first. */
const scanForgetFunction = (
  first: string,
): string => `CREATE OR REPLACE FUNCTION "waystone_scan_forget"() RETURNS integer
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE
        "gone" integer;
      BEGIN
        ${first}
        DELETE FROM "waystone_address_scan" s
         WHERE NOT EXISTS (SELECT 1 FROM "waystone_live_address" a WHERE a."registration" = s."registration");
        GET DIAGNOSTICS "gone" = ROW_COUNT;
        RETURN "gone";
      END
    $$`;

/**
 * The balance of the Waystone test network for the stored portfolio (README.md, "Portfolio"; docs/sync-service.md,
 * "Portfolio", source `waystone`): what the portfolio reads, and the event for each change of it.
 *
 * - `waystone_balance_change`: how much the outputs of a script changed in one transaction of the sync service, and when.
 *   The outputs hold no time and the ones that were spent are gone, so this is the only record of the history of a
 *   balance. The trigger on `waystone_utxo` writes it in the transaction that changes the outputs, in both modes alike:
 *   a payment with change, whose output goes and comes back smaller, is one change by what it cost. The changes of a
 *   script add up to its stored outputs. Each stored balance starts with one change at the time of this migration, which
 *   locks out the scans before it reads the outputs: none can change them between that and the trigger. The changes of a
 *   script go once it is no live address and holds no output: with its last output, or with the next scan of all
 *   addresses (`waystone_scan_forget`), so the table holds at most one row per change of an address that is still live.
 *   No role reads or writes the table itself.
 * - `waystone_address_read`: one row per registration a scan has read, and since when. Unlike its proof in
 *   `waystone_address_scan` it stays when a later scan leaves the address out, so its last balance is known to be one,
 *   also when it was 0. It goes with the registration, by `waystone_scan_forget`. No role reads or writes it.
 * - `waystone_portfolio_wallets(account, rules)`: the live address of the account, or of every account with null, in a
 *   rules generation, as its registration (migration `1799561400000-WaystoneAddressScan`), which another address of the
 *   account does not share and the same address registered again keeps. It does not answer the script.
 * - `waystone_portfolio_state(account, rules)`: the sum of its stored outputs, whether the last scan read the address, and
 *   since when the sum is known at least: null while no scan ever read this registration, also when outputs of its script
 *   are stored, which a scan for another account may have found: nothing says yet that they are all.
 * - `waystone_portfolio_changes(account, rules)`: the changes of its script.
 * - `waystone_portfolio_current(rules, at)`: whether the node and the last scan of all live addresses are current at that
 *   time, by the rule of `balanceStale` of `GET live/account`, when that scan ended, and when this answer changes next
 *   without any write: 60 s after the older of the two, null when it stays. The caller names the time, so several reads of
 *   one computation answer for the same one.
 * - The triggers send `NOTIFY waystone_portfolio` in the transaction of the write, when a write changes one of these
 *   answers: an output, the address, the proof of its scan, whether the node is usable, and whether the last scan counts.
 *   The sync service that computes the portfolio listens, also when an isolated worker runs the Waystone job.
 * - A check or a scan that ends as the one before sends `NOTIFY waystone_portfolio_check` instead: it changes no answer but
 *   the time the next one changes at, to which the sync service sets its timer
 *   (src/sync/waystone/waystone-portfolio-deadline.ts). Committed only after the one before had ended, it also makes the
 *   balances current again, which no trigger can know.
 * - `waystone_portfolio_mark`: one row for each notification a transaction sends, by its number and the channel. The
 *   notification names the same number on the same channel, so one that is lost is found whatever else is announced
 *   (`waystonePortfolioNet` of src/sync/waystone/waystone-portfolio-net.ts), also by the same transaction: a scan that
 *   stores outputs and only moves the end of the balances tells both, and leaves two marks. Neither the number nor the
 *   channel says anything of the account, the address or the amount.
 *   `waystone_portfolio_marks()` removes the marks and answers them, at each run of the portfolio. While none runs, the
 *   scan of all addresses removes those older than an hour (`waystone_scan_forget`). No role reads or writes the table.
 *
 * The functions that read an account or the marks, and the ones of the triggers, run with the rights of the schema owner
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

    // No scan may commit between the look at its rows and the triggers below: its change would be in no record. Creating
    // the triggers would lock out writes anyway, and reads go on. The lock lasts as long as the transaction, so `up` must
    // run in one, as the runner of the migrations does it: with the transaction mode `none` PostgreSQL refuses this
    // statement, and nothing has changed yet.
    await queryRunner.query(LOCK_TABLES);
    await queryRunner.query(`CREATE TABLE "waystone_balance_change" (
      "rules_version" smallint NOT NULL,
      "script_pubkey" text NOT NULL,
      "changed_at" timestamptz NOT NULL,
      "amount_sats" bigint NOT NULL,
      CONSTRAINT "PK_waystone_balance_change" PRIMARY KEY ("rules_version", "script_pubkey", "changed_at")
    )`);
    await queryRunner.query(`INSERT INTO "waystone_balance_change"
      SELECT "rules_version", "script_pubkey", now(), sum("amount_sats") FROM "waystone_utxo" GROUP BY 1, 2`);
    await queryRunner.query(`CREATE TABLE "waystone_address_read" (
      "registration" uuid NOT NULL,
      "rules_version" smallint NOT NULL,
      "script_pubkey" text NOT NULL,
      "scanned_at" timestamptz NOT NULL,
      CONSTRAINT "PK_waystone_address_read" PRIMARY KEY ("registration")
    )`);
    await queryRunner.query(`INSERT INTO "waystone_address_read"
      SELECT l."registration", l."rules_version", l."script_pubkey", s."scanned_at"
      FROM "waystone_address_scan" s JOIN "waystone_live_address" l ON l."registration" = s."registration"`);
    await queryRunner.query(`CREATE TABLE "waystone_portfolio_mark" (
      "transaction" bigint NOT NULL,
      "channel" text NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT "PK_waystone_portfolio_mark" PRIMARY KEY ("transaction", "channel")
    )`);
    await queryRunner.query(
      scanForgetFunction(`${dropMarksSql(`WHERE k."created_at" < clock_timestamp() - ${MARK_KEPT}`)};
        WITH "left" AS (
          DELETE FROM "waystone_address_read" r
           WHERE NOT EXISTS (SELECT 1 FROM "waystone_live_address" a WHERE a."registration" = r."registration")
          RETURNING r."rules_version", r."script_pubkey"
        )
        ${dropChangesSql('left')}`),
    );

    await this.createReads(queryRunner);
    await this.createEvents(queryRunner);
  }

  private async createReads(queryRunner: QueryRunner): Promise<void> {
    const definer = `SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp`;
    // Two statements, so the one of a single account is planned with the key of the account.
    const wallets = `SELECT l."wallet_account_id", l."registration"
          FROM "waystone_live_address" l WHERE l."rules_version" = "rules"`;
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_wallets"("of_account" uuid, "rules" smallint)
      RETURNS TABLE ("account" uuid, "registration" uuid) LANGUAGE plpgsql STABLE ${definer} AS $$
      BEGIN
        IF "of_account" IS NULL THEN
          RETURN QUERY ${wallets};
        ELSE
          RETURN QUERY ${wallets} AND l."wallet_account_id" = "of_account";
        END IF;
      END
    $$`);
    // The script of a registration, by its index: the planner does not know that one account has one row, and a plain join
    // would read every address for it. `LIMIT` keeps it from making one of this.
    const script = `CROSS JOIN LATERAL (SELECT a."script_pubkey" FROM "waystone_live_address" a
            WHERE a."registration" = w."registration" LIMIT 1) l`;
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_state"("of_account" uuid, "rules" smallint)
      RETURNS TABLE ("account" uuid, "balance_sats" bigint, "scanned" boolean, "known_at" timestamptz)
      LANGUAGE sql STABLE ${definer} AS $$
        SELECT b."account", b."sats", b."scanned_at" IS NOT NULL, CASE
            WHEN b."scanned_at" IS NOT NULL THEN b."scanned_at"
            WHEN b."read_at" IS NOT NULL THEN greatest(b."read_at",
              (SELECT max(c."changed_at") FROM "waystone_balance_change" c
                WHERE c."rules_version" = "rules" AND c."script_pubkey" = b."script"))
          END
        FROM (
          SELECT w."account", l."script_pubkey" AS "script",
            (SELECT coalesce(sum(u."amount_sats"), 0)::bigint FROM "waystone_utxo" u
              WHERE u."script_pubkey" = l."script_pubkey" AND u."rules_version" = "rules") AS "sats",
            (SELECT s."scanned_at" FROM "waystone_address_scan" s
              WHERE s."registration" = w."registration") AS "scanned_at",
            (SELECT r."scanned_at" FROM "waystone_address_read" r
              WHERE r."registration" = w."registration") AS "read_at"
          FROM "waystone_portfolio_wallets"("of_account", "rules") w ${script}
        ) b
    $$`);
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_changes"("of_account" uuid, "rules" smallint)
      RETURNS TABLE ("account" uuid, "changed_at" timestamptz, "amount_sats" bigint)
      LANGUAGE sql STABLE ${definer} AS $$
        SELECT w."account", c."changed_at", c."amount_sats"
        FROM "waystone_portfolio_wallets"("of_account", "rules") w ${script}
          JOIN "waystone_balance_change" c ON c."rules_version" = "rules" AND c."script_pubkey" = l."script_pubkey"
        WHERE c."amount_sats" <> 0
    $$`);
    // Without `ROWS 1` the planner takes 1000 rows for the one: joined with the accounts it then expects a million, and
    // compiles the statement (JIT) at every call, which takes hundreds of times as long as running it. `STABLE`: it reads
    // the rows its caller sees, so none is newer than the time the caller read after them. Both are current from the later
    // of the two times (a clock set back may leave one in its future) until 60 s after the earlier one.
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_current"("rules" smallint, "at" timestamptz)
      RETURNS TABLE ("current" boolean, "scanned_at" timestamptz, "changes_at" timestamptz)
      LANGUAGE sql STABLE ROWS 1 AS $$
        SELECT coalesce(w."usable" AND "at" >= w."begins" AND "at" < w."ends", false), w."last_scan",
          CASE WHEN w."usable" IS NOT TRUE OR w."begins" >= w."ends" THEN NULL
            WHEN "at" < w."begins" THEN w."begins"
            WHEN "at" < w."ends" THEN w."ends"
          END
        FROM (
          SELECT ${foundUsable('n')} AND n."rules_version" = "rules"
              AND s."last_error" IS NULL AND s."last_success_at" IS NOT NULL AS "usable",
            greatest(n."checked_at", s."last_success_at") AS "begins",
            least(n."checked_at", s."last_success_at") + ${FRESH} AS "ends", s."last_success_at" AS "last_scan"
          FROM (SELECT 1) one
            LEFT JOIN "waystone_node_state" n ON n."id" = 1
            LEFT JOIN "sync_job_state" s ON s."job" = '${SCAN_STATE_ROW}'
        ) w
    $$`);
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_marks"()
      RETURNS TABLE ("channel" text, "mark" text) LANGUAGE sql ${definer} AS $$
        ${dropMarksSql()} RETURNING m."channel", m."transaction"::text
    $$`);
    for (const [signature, roles] of WAYSTONE_PORTFOLIO_READS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`);
      for (const role of roles) {
        await queryRunner.query(`GRANT EXECUTE ON FUNCTION ${signature} TO "${role}"`);
      }
    }
  }

  private async createEvents(queryRunner: QueryRunner): Promise<void> {
    const trigger = `RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp`;
    // However many rows a transaction changes, it has one mark and sends one notification on each channel.
    const notifyOn = (channel: string) =>
      `INSERT INTO "waystone_portfolio_mark" ("transaction", "channel") VALUES (txid_current(), '${channel}')
            ON CONFLICT DO NOTHING;
          PERFORM pg_notify('${channel}', txid_current()::text);`;
    const notify = notifyOn(WAYSTONE_PORTFOLIO_CHANNEL);
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_outputs"() ${trigger} AS $$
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
        IF TG_OP = 'DELETE' THEN
          ${dropChangesSql('changed_rows')}
        END IF;
        RETURN NULL;
      END
    $$`);
    // The columns are compared in the functions and not in a WHEN of the trigger, which would bind the columns to it.
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_address"() ${trigger} AS $$
      BEGIN
        IF TG_OP = 'INSERT' OR OLD."registration" IS DISTINCT FROM NEW."registration"
          OR OLD."rules_version" IS DISTINCT FROM NEW."rules_version" THEN
          ${notify}
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_proof"() ${trigger} AS $$
      BEGIN
        IF TG_OP = 'INSERT' THEN
          INSERT INTO "waystone_address_read" ("registration", "rules_version", "script_pubkey", "scanned_at")
          SELECT l."registration", l."rules_version", l."script_pubkey", NEW."scanned_at"
          FROM "waystone_live_address" l WHERE l."registration" = NEW."registration"
          ON CONFLICT ("registration") DO UPDATE SET "scanned_at" = EXCLUDED."scanned_at";
        END IF;
        ${notify}
        RETURN NULL;
      END
    $$`);
    // Any other check or scan only moves the time at which the balances become old. It is told as well, so none is missed
    // that was written while the one before still counted and is committed after that; and it leaves its mark, so one whose
    // notification is lost is found.
    const moved = (column: string) => `ELSIF NEW."${column}" IS DISTINCT FROM OLD."${column}" THEN
          ${notifyOn(WAYSTONE_PORTFOLIO_CHECK_CHANNEL)}`;
    // Usable now and not before or the other way round, also by a check that ends more than 60 s without one, or a time
    // in the future of the clock.
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_node"() ${trigger} AS $$
      BEGIN
        IF TG_OP = 'INSERT' OR ${foundUsable('OLD')} IS DISTINCT FROM ${foundUsable('NEW')}
          OR OLD."rules_version" IS DISTINCT FROM NEW."rules_version"
          OR (${nodeCurrent('NEW')} AND ${nodeCurrent('OLD')} IS NOT TRUE) THEN
          ${notify}
        ${moved('checked_at')}
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "waystone_portfolio_scan"() ${trigger} AS $$
      BEGIN
        IF TG_OP = 'INSERT' OR (OLD."last_error" IS NULL) <> (NEW."last_error" IS NULL)
          OR (${scanCurrent('NEW')} AND ${scanCurrent('OLD')} IS NOT TRUE) THEN
          ${notify}
        ${moved('last_success_at')}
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
    // Only the history of play coins is lost; the outputs stay, and `up` starts their history again. The tables go with
    // their rows of every rules generation, and before `1799561961000-WaystoneRulesVersion` goes down, because migrations
    // go down in the reverse order: what that one refuses to mix with the first chain is never one of these rows.
    //
    // A run of the Waystone job reads the live addresses first and writes the other tables at its end, so locks of the
    // tables alone, in whatever order, could wait for it in a circle. Every run holds the advisory lock from its first
    // statement on and skips itself while another holds it: with it, `down` waits for the run under way and none starts.
    // Then the tables, as in `up`; like `up` it must run in a transaction.
    await queryRunner.query(`SELECT pg_advisory_xact_lock(${WAYSTONE_PORTFOLIO_RUN_LOCK})`);
    await queryRunner.query(LOCK_TABLES);
    for (const [table, trigger] of WAYSTONE_PORTFOLIO_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${trigger}" ON "${table}"`);
    }
    for (const signature of [
      ...WAYSTONE_PORTFOLIO_TRIGGER_FUNCTIONS,
      ...WAYSTONE_PORTFOLIO_READS.map(([read]) => read),
    ]) {
      await queryRunner.query(`DROP FUNCTION ${signature}`);
    }
    await queryRunner.query(scanForgetFunction(''));
    await queryRunner.query(`DROP TABLE "waystone_portfolio_mark"`);
    await queryRunner.query(`DROP TABLE "waystone_address_read"`);
    await queryRunner.query(`DROP TABLE "waystone_balance_change"`);
  }
}
