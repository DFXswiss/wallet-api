import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/**
 * What the contracts of the feature `dEUROFrankencoin` hold of an EVM address (docs/sync-service.md, "EVM networks").
 * Only the sync service writes it, and only while the feature and the wallet family `evm` are on. What an address holds of
 * ZCHF, FPS, WFPS and dEURO is in `evm_balance`.
 *
 * - `deuro_frankencoin_account`: one row per address that was read, also without any position. `zchf_allowance` is what the
 *   FPS contract may take of its ZCHF, `fps_allowance` what the WFPS contract may take of its FPS, `deuro_allowance` what
 *   the current savings contract may take of its dEURO. `can_redeem` and `holding_duration` (seconds) are the answers of
 *   the FPS contract at the block of the row.
 * - `deuro_savings_account`: one row per address and savings contract (`v2` the former, `v3` the current one) in which it
 *   has a position. `saved`, `accrued_interest` and `claimable_interest` have 18 decimals; `ticks` is the contract's own
 *   measure of up to when interest was added. Only the current contract knows `claimable_interest` and `non_compounding`.
 *   The values are of the block of the address's row in `deuro_frankencoin_account`.
 *
 * Live event (README.md, "Live events"): a write that changes what a wallet shows sends
 * `NOTIFY wallet_account_changed, '<account id>:deuroFrankencoin'` in its transaction, to every account with the address;
 * Postgres folds those of one transaction into one. The holding duration grows with every block, so only another start of
 * it counts. A new block alone and the ticks send nothing. A fresh state after one that was older than 60 seconds
 * (`STATE_MAX_AGE_MS`) sends it too, also with the same values.
 */
export const DEURO_FRANKENCOIN_ACCOUNT_TABLES = ['deuro_savings_account', 'deuro_frankencoin_account'] as const;
export const ACCOUNT_STATE_FUNCTION = 'deuro_frankencoin_account_changed';

const TABLES = DEURO_FRANKENCOIN_ACCOUNT_TABLES.map((name) => `"${name}"`).join(', ');
const amount = (column: string) => `"${column}" numeric(78,0) NOT NULL CHECK ("${column}" >= 0)`;
const changed = (columns: readonly string[]) =>
  columns.map((column) => `OLD."${column}" <> NEW."${column}"`).join(' OR ');
const heldSince = (row: 'OLD' | 'NEW') => `extract(epoch FROM ${row}."block_time") - ${row}."holding_duration"`;
const isStale = (row: 'OLD' | 'NEW') => `clock_timestamp() - ${row}."block_time" > interval '60 seconds'`;
const tell = (row: 'OLD' | 'NEW') =>
  `PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."wallet_account_id"::text || ':deuroFrankencoin')
     FROM "evm_account_address" a WHERE a."address" = ${row}."address";`;

export class DeuroFrankencoinAccount1799561200000 implements MigrationInterface {
  name = 'DeuroFrankencoinAccount1799561200000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "deuro_frankencoin_account" (
      "address" text PRIMARY KEY CHECK ("address" ~ '^0x[0-9a-f]{40}$'),
      ${['zchf_allowance', 'fps_allowance', 'deuro_allowance', 'holding_duration'].map(amount).join(', ')},
      "can_redeem" boolean NOT NULL,
      "height" bigint NOT NULL CHECK ("height" >= 0),
      "block_hash" text NOT NULL CHECK ("block_hash" ~ '^0x[0-9a-f]{64}$'),
      "block_time" timestamptz NOT NULL
    )`);
    await queryRunner.query(`CREATE TABLE "deuro_savings_account" (
      "address" text NOT NULL REFERENCES "deuro_frankencoin_account" ("address") ON DELETE CASCADE,
      "version" text NOT NULL CHECK ("version" IN ('v2', 'v3')),
      ${['saved', 'ticks', 'accrued_interest', 'claimable_interest'].map(amount).join(', ')},
      "non_compounding" boolean NOT NULL,
      PRIMARY KEY ("address", "version"),
      CONSTRAINT "CHK_deuro_savings_account_v2" CHECK (
        "version" = 'v3' OR ("claimable_interest" = 0 AND NOT "non_compounding")
      )
    )`);
    await queryRunner.query(`CREATE FUNCTION "${ACCOUNT_STATE_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          ${tell('OLD')}
        ELSE
          ${tell('NEW')}
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${ACCOUNT_STATE_FUNCTION}"() FROM PUBLIC`);
    const notify = `FOR EACH ROW EXECUTE FUNCTION "${ACCOUNT_STATE_FUNCTION}"()`;
    const notifyWhen = (condition: string) =>
      `FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION "${ACCOUNT_STATE_FUNCTION}"()`;
    await queryRunner.query(
      `CREATE TRIGGER "deuro_frankencoin_account_insert" AFTER INSERT ON "deuro_frankencoin_account" ${notify}`,
    );
    const shown = changed(['zchf_allowance', 'fps_allowance', 'deuro_allowance', 'can_redeem']);
    await queryRunner.query(
      `CREATE TRIGGER "deuro_frankencoin_account_update" AFTER UPDATE ON "deuro_frankencoin_account"
       ${notifyWhen(`${shown} OR ${heldSince('OLD')} <> ${heldSince('NEW')} OR (${isStale('OLD')} AND NOT (${isStale('NEW')}))`)}`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "deuro_savings_account_insert" AFTER INSERT OR DELETE ON "deuro_savings_account" ${notify}`,
    );
    const position = changed(['saved', 'accrued_interest', 'claimable_interest', 'non_compounding']);
    await queryRunner.query(
      `CREATE TRIGGER "deuro_savings_account_update" AFTER UPDATE ON "deuro_savings_account" ${notifyWhen(position)}`,
    );
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`GRANT SELECT ON ${TABLES} TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${TABLES} TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The state is read from the chain again after the next `up`.
    await queryRunner.query(`DROP TABLE ${TABLES}`);
    await queryRunner.query(`DROP FUNCTION "${ACCOUNT_STATE_FUNCTION}"()`);
  }
}
