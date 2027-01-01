import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { EVERY_ACCOUNT, LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/** The values of this migration (frozen). */
const TRIPLE = 'secp256k1+secp521r1+shrincs';
const ENDED = 'ended with the earlier generation of the DFX test network before its block was read';

/** The tables whose rows belong to one rules generation. */
const TABLES = [
  'waystone_live_address',
  'waystone_retired_address',
  'waystone_faucet_request',
  'waystone_prepare',
  'waystone_payment',
  'waystone_grant',
  'waystone_chain_block',
  'waystone_utxo',
  'waystone_incoming',
  'waystone_node_state',
] as const;

/** The tables whose rows record the block of the node before their first attempt. */
const ATTEMPT_TABLES = ['waystone_faucet_request', 'waystone_payment', 'waystone_grant'] as const;

const distinct = (columns: readonly string[]) =>
  columns.map((column) => `OLD."${column}" IS DISTINCT FROM NEW."${column}"`).join(' OR ');

/** Whether the last check of this row found the node usable: `ok` in generation 3. */
const foundUsable = (row: 'OLD' | 'NEW') =>
  `coalesce(${row}."status" = 'ok' AND ${row}."rules_version" = 3
     AND ${row}."rules_checked_at" = ${row}."checked_at", false)`;

/** Whether wallet-api takes the node of this row for usable (`nodeState`): found so within the last 60 s. */
const usable = (row: 'OLD' | 'NEW') =>
  `(${foundUsable(row)} AND ${row}."checked_at" > clock_timestamp() - interval '60 seconds')`;

/** The functions of the live account events below. */
export const WAYSTONE_EVENT_FUNCTIONS = [
  'waystone_account_row_changed',
  'waystone_outputs_changed',
  'waystone_node_changed',
] as const;

/** The tables whose rows carry the account, and the columns of a row the account answer shows. */
const ACCOUNT_ROWS = [
  ['waystone_live_address', ['key_type', 'address', 'script_pubkey', 'rules_version']],
  ['waystone_payment', ['status', 'height', 'block_hash', 'reason']],
  ['waystone_grant', ['status', 'txid', 'height', 'reason']],
  ['waystone_faucet_request', ['status', 'txid', 'height', 'block_hash', 'reason']],
] as const;

/** The tables whose rows carry only the script of an address. */
const OUTPUT_TABLES = ['waystone_utxo', 'waystone_incoming'] as const;

/** Every trigger of the live account events with its table. */
export const WAYSTONE_EVENT_TRIGGERS: readonly (readonly [table: string, trigger: string])[] = [
  ...ACCOUNT_ROWS.flatMap(([table]) => [
    [table, `${table}_event_insert`] as const,
    [table, `${table}_event_update`] as const,
  ]),
  ...OUTPUT_TABLES.flatMap((table) => [
    [table, `${table}_event_insert`] as const,
    [table, `${table}_event_delete`] as const,
  ]),
  ['waystone_node_state', 'waystone_node_state_event_insert'],
  ['waystone_node_state', 'waystone_node_state_event_update'],
];

/**
 * The rules generation of every Waystone row (docs/waystone-rules.md, "Generations"): the drafts run on a chain of their
 * own, whose blocks, outputs and balances have nothing to do with those of the first chain. No row is deleted.
 *
 * - `rules_version` of every table: 2 for every row there is, the first chain. 2 stays the default, so a row an earlier
 *   image still writes during a rollout is one of the first chain and is never signed, submitted or counted; the current
 *   code always names 3.
 * - Heights and outpoints are unique within a chain only: the primary keys of `waystone_chain_block`, `waystone_utxo` and
 *   `waystone_incoming`, and the one grant per account and per address, are now per generation.
 * - `UQ_waystone_faucet_request_block`: the block of a payout belongs to one faucet request, so one coinbase never closes
 *   two. Only from generation 3 on: the rows of the first chain are history and stay as they are.
 * - The first chain has ended, so its open rows end: a queued payment becomes `rejected`, a pending or queued grant
 *   `failed`, a queued faucet request `failed`, each with the reason `ENDED`. Confirmed rows stay as they are, as
 *   history.
 * - `waystone_node_state.rules_checked_at`: the sync service of generation 3 writes it with the time of `checked_at`. An
 *   earlier one does not know it, so its `ok` for a node of the first chain is no `ok` for wallet-api.
 * - `waystone_node_state.linked_hash` and `linked_height`: the block up to which the isolated mode has read how the blocks
 *   hang together, for its event path. Each run goes on there, also after a restart. A write of these two alone sends no
 *   live event.
 * - `attempt_hash` beside `attempt_height` of a faucet request, a payment and a grant: the hash of the block at that
 *   height. A chain may become shorter or be replaced, so only the hash says which blocks came after the attempt.
 * - `CHK_waystone_live_address_rules`: an address of generation 3 has the key type byte 0x43 of the triple key, so an
 *   earlier image cannot write its key over it.
 * - Live account events (README.md, "Live events"): every write that changes what `GET live/account` answers sends
 *   `NOTIFY wallet_account_changed, '<account id>:chain'` in its transaction, whoever writes. The kind is one every
 *   process and app knows already; an unknown one would make them ignore the payload. An address, a payment, a grant and
 *   a faucet request name their account. The outputs name only a script and the state of the node nothing, so two
 *   functions look the accounts up in `waystone_live_address`: the holders of the script, and for a new height or status
 *   of the node every account with an address of its generation. A write after which the node is usable and was not, or
 *   the other way round (also fresh again after more than 60 seconds), goes to every open stream instead (`*:chain`): a
 *   wallet whose registration was refused meanwhile has no address of this generation to be found by. It names no
 *   account and nothing of the node. Every such change is sent. These two functions run with the rights of the schema
 *   owner (`SECURITY DEFINER`, a fixed `search_path`), because neither the sync role nor the role of an isolated worker
 *   may read which account an address belongs to, and an event is no reason to open the table to them. A role that
 *   listens on the channel still hears the account IDs its own writes concern (docs/sync-service.md, "Database roles").
 *   `EXECUTE` is revoked from `PUBLIC`, which stops a direct call and no trigger. They are created last, so the rows
 *   ended here send nothing.
 */
export class WaystoneRulesVersion1799556961000 implements MigrationInterface {
  name = 'WaystoneRulesVersion1799556961000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));

    for (const table of TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" ADD COLUMN "rules_version" smallint NOT NULL DEFAULT 2`);
    }
    await queryRunner.query(`ALTER TABLE "waystone_node_state" ADD COLUMN "rules_checked_at" timestamptz NULL`);
    await queryRunner.query(
      `ALTER TABLE "waystone_node_state" ADD COLUMN "linked_hash" text NULL, ADD COLUMN "linked_height" integer NULL`,
    );
    for (const table of ATTEMPT_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" ADD COLUMN "attempt_hash" text NULL`);
    }

    await queryRunner.query(
      `UPDATE "waystone_payment" SET "status" = 'rejected', "reason" = $1, "updated_at" = now() WHERE "status" = 'queued'`,
      [ENDED],
    );
    await queryRunner.query(
      `UPDATE "waystone_grant" SET "status" = 'failed', "reason" = $1, "updated_at" = now()
        WHERE "status" IN ('pending', 'queued')`,
      [ENDED],
    );
    await queryRunner.query(
      `UPDATE "waystone_faucet_request" SET "status" = 'failed', "reason" = $1, "updated_at" = now()
        WHERE "status" = 'queued'`,
      [ENDED],
    );

    for (const [table, key] of [
      ['waystone_chain_block', '"rules_version", "height"'],
      ['waystone_utxo', '"rules_version", "txid", "vout"'],
      ['waystone_incoming', '"rules_version", "txid", "vout"'],
    ]) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP CONSTRAINT "PK_${table}"`);
      await queryRunner.query(`ALTER TABLE "${table}" ADD CONSTRAINT "PK_${table}" PRIMARY KEY (${key})`);
    }
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_waystone_faucet_request_block"
      ON "waystone_faucet_request" ("rules_version", "block_hash") WHERE "block_hash" IS NOT NULL AND "rules_version" > 2`);
    await queryRunner.query(`DROP INDEX "UQ_waystone_grant_account"`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_waystone_grant_account"
      ON "waystone_grant" ("wallet_account_id", "rules_version") WHERE NOT "superseded"`);
    await queryRunner.query(`ALTER TABLE "waystone_grant" DROP CONSTRAINT "UQ_waystone_grant_script"`);
    await queryRunner.query(
      `ALTER TABLE "waystone_grant" ADD CONSTRAINT "UQ_waystone_grant_script" UNIQUE ("script_pubkey", "rules_version")`,
    );

    await queryRunner.query(
      `ALTER TABLE "waystone_retired_address" DROP CONSTRAINT "CHK_waystone_retired_address_key_type"`,
    );
    await queryRunner.query(`ALTER TABLE "waystone_retired_address" ADD CONSTRAINT "CHK_waystone_retired_address_key_type"
      CHECK ("key_type" IN ('secp521r1', 'secp256k1+secp521r1', '${TRIPLE}'))`);
    await queryRunner.query(`ALTER TABLE "waystone_live_address" ADD CONSTRAINT "CHK_waystone_live_address_rules"
      CHECK ("rules_version" < 3 OR ("key_type" = '${TRIPLE}' AND "key_version" = 67))`);

    // What the roles may read and insert column by column; the other tables are granted as a whole.
    for (const table of ['waystone_faucet_request', 'waystone_payment', 'waystone_grant']) {
      await queryRunner.query(`GRANT INSERT ("rules_version") ON "${table}" TO "${API_ROLE}"`);
    }
    for (const table of ['waystone_live_address', 'waystone_faucet_request', 'waystone_payment']) {
      await queryRunner.query(`GRANT SELECT ("rules_version") ON "${table}" TO "${SYNC_ROLE}"`);
    }
    for (const table of ATTEMPT_TABLES) {
      await queryRunner.query(`GRANT SELECT ("attempt_hash") ON "${table}" TO "${SYNC_ROLE}"`);
      await queryRunner.query(`GRANT UPDATE ("attempt_hash") ON "${table}" TO "${SYNC_ROLE}"`);
    }
    await this.createEvents(queryRunner);
  }

  private async createEvents(queryRunner: QueryRunner): Promise<void> {
    const [rowChanged, outputsChanged, nodeChanged] = WAYSTONE_EVENT_FUNCTIONS;
    // Finds the accounts of an address by its script.
    await queryRunner.query(
      `CREATE INDEX "IDX_waystone_live_address_script" ON "waystone_live_address" ("script_pubkey")`,
    );
    await queryRunner.query(`CREATE FUNCTION "${rowChanged}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':chain');
        RETURN NULL;
      END
    $$`);
    const definer = `RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp`;
    await queryRunner.query(`CREATE FUNCTION "${outputsChanged}"() ${definer} AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."id"::text || ':chain')
        FROM (
          SELECT DISTINCT l."wallet_account_id" AS "id" FROM "changed_rows" r JOIN "waystone_live_address" l
            ON l."script_pubkey" = r."script_pubkey" AND l."rules_version" = r."rules_version"
        ) a;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`CREATE FUNCTION "${nodeChanged}"() ${definer} AS $$
      DECLARE
        "after" boolean := ${usable('NEW')};
        "due" boolean := "after";
        "shown" boolean := true;
      BEGIN
        IF TG_OP = 'UPDATE' THEN
          -- Usable now and not before (also a check that ends more than 60 s without one), or found usable last and no more.
          "due" := CASE WHEN "after" THEN NOT ${usable('OLD')} ELSE ${foundUsable('OLD')} END;
          "shown" := ${distinct(['status', 'height', 'rules_version'])};
        END IF;
        IF "due" THEN
          PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', '${EVERY_ACCOUNT}:chain');
        ELSIF "shown" THEN
          PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', l."wallet_account_id"::text || ':chain')
          FROM "waystone_live_address" l WHERE l."rules_version" = NEW."rules_version";
        END IF;
        RETURN NULL;
      END
    $$`);
    for (const name of WAYSTONE_EVENT_FUNCTIONS) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${name}"() FROM PUBLIC`);
    }
    // A grant outlives its account; then there is nobody to tell.
    const owned = `NEW."wallet_account_id" IS NOT NULL`;
    for (const [table, shown] of ACCOUNT_ROWS) {
      const run = `FOR EACH ROW WHEN (${owned}`;
      const execute = `EXECUTE FUNCTION "${rowChanged}"()`;
      await queryRunner.query(`CREATE TRIGGER "${table}_event_insert" AFTER INSERT ON "${table}" ${run}) ${execute}`);
      await queryRunner.query(
        `CREATE TRIGGER "${table}_event_update" AFTER UPDATE ON "${table}" ${run} AND (${distinct(shown)})) ${execute}`,
      );
    }
    for (const table of OUTPUT_TABLES) {
      for (const [event, rows] of [
        ['insert', 'NEW'],
        ['delete', 'OLD'],
      ]) {
        await queryRunner.query(`CREATE TRIGGER "${table}_event_${event}" AFTER ${event.toUpperCase()} ON "${table}"
          REFERENCING ${rows} TABLE AS "changed_rows" FOR EACH STATEMENT EXECUTE FUNCTION "${outputsChanged}"()`);
      }
    }
    const node = `ON "waystone_node_state" FOR EACH ROW EXECUTE FUNCTION "${nodeChanged}"()`;
    await queryRunner.query(`CREATE TRIGGER "waystone_node_state_event_insert" AFTER INSERT ${node}`);
    await queryRunner.query(`CREATE TRIGGER "waystone_node_state_event_update" AFTER UPDATE ${node}`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Structure only, and it deletes no row: it refuses, before anything changes, while a row of generation 3 exists. The
    // rows `up` ended keep their status and reason; the chain they were queued for has ended.
    // The state of the node does not hold it back: every check of the sync service writes this one row, so `down` would
    // refuse for good after the first one, also when no node of generation 3 ever ran.
    for (const table of TABLES.filter((name) => name !== 'waystone_node_state')) {
      await queryRunner.query(`DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM "${table}" WHERE "rules_version" > 2) THEN
          RAISE EXCEPTION '${table}: a row of rules generation 3 exists; down would mix it with the first chain';
        END IF;
      END $$`);
    }
    for (const [table, trigger] of WAYSTONE_EVENT_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${trigger}" ON "${table}"`);
    }
    for (const name of WAYSTONE_EVENT_FUNCTIONS) {
      await queryRunner.query(`DROP FUNCTION "${name}"()`);
    }
    await queryRunner.query(`DROP INDEX "IDX_waystone_live_address_script"`);
    // An earlier image must not take the last `ok` of this generation, or the height of its chain, for its own node.
    await queryRunner.query(
      `UPDATE "waystone_node_state" SET "status" = 'unavailable', "height" = NULL,
         "reason" = 'not checked since the return to the earlier rules generation' WHERE "rules_version" > 2`,
    );
    await queryRunner.query(`ALTER TABLE "waystone_live_address" DROP CONSTRAINT "CHK_waystone_live_address_rules"`);
    await queryRunner.query(
      `ALTER TABLE "waystone_retired_address" DROP CONSTRAINT "CHK_waystone_retired_address_key_type"`,
    );
    await queryRunner.query(`ALTER TABLE "waystone_retired_address" ADD CONSTRAINT "CHK_waystone_retired_address_key_type"
      CHECK ("key_type" IN ('secp521r1', 'secp256k1+secp521r1'))`);
    await queryRunner.query(`ALTER TABLE "waystone_grant" DROP CONSTRAINT "UQ_waystone_grant_script"`);
    await queryRunner.query(
      `ALTER TABLE "waystone_grant" ADD CONSTRAINT "UQ_waystone_grant_script" UNIQUE ("script_pubkey")`,
    );
    await queryRunner.query(`DROP INDEX "UQ_waystone_grant_account"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_waystone_grant_account" ON "waystone_grant" ("wallet_account_id") WHERE NOT "superseded"`,
    );
    for (const [table, key] of [
      ['waystone_chain_block', '"height"'],
      ['waystone_utxo', '"txid", "vout"'],
      ['waystone_incoming', '"txid", "vout"'],
    ]) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP CONSTRAINT "PK_${table}"`);
      await queryRunner.query(`ALTER TABLE "${table}" ADD CONSTRAINT "PK_${table}" PRIMARY KEY (${key})`);
    }
    await queryRunner.query(`DROP INDEX "UQ_waystone_faucet_request_block"`);
    await queryRunner.query(`ALTER TABLE "waystone_node_state" DROP COLUMN "rules_checked_at"`);
    await queryRunner.query(`ALTER TABLE "waystone_node_state" DROP COLUMN "linked_hash", DROP COLUMN "linked_height"`);
    for (const table of ATTEMPT_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "attempt_hash"`);
    }
    for (const table of TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "rules_version"`);
    }
  }
}
