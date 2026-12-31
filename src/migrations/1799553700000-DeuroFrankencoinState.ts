import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { EVERY_ACCOUNT, LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/**
 * The state of the contracts of the feature `dEUROFrankencoin` that belongs to no account (README.md, "Exchange of ZCHF,
 * FPS and WFPS" and "dEURO savings"). Only the sync service writes it, and only while the feature and the wallet family
 * `evm` are on; every row holds the block its values were read at, all of them at the same one.
 *
 * - `frankencoin_state`: one row. `equity` of ZCHF, `total_supply` and `price` of FPS, each with 18 decimals.
 * - `deuro_savings_state`: one row per savings contract (`v2` the former, `v3` the current one). Rates are millionths a
 *   year, `next_change` is seconds since 1970 as the contract holds it, `apply_change_fails` whether the contract
 *   refused a change that was due, `deuro_equity` the equity of dEURO, which bounds the interest that is paid.
 *
 * Live event (README.md, "Live events"): a write that changes a value the routes answer sends
 * `NOTIFY wallet_account_changed, '*:deuroFrankencoin'` in its transaction, to every account, because the state belongs
 * to none; Postgres folds those of one transaction into one. A new block, the ticks of the savings and the equity of
 * dEURO, which no route shows, send nothing. A fresh state after one that was older than 60 seconds
 * (`STATE_MAX_AGE_MS`) sends it too, also with the same values: until then every quote was refused.
 */
export const DEURO_FRANKENCOIN_TABLES = ['frankencoin_state', 'deuro_savings_state'] as const;

/** The columns whose change an open app is told of, by table. */
const SHOWN: Readonly<Record<(typeof DEURO_FRANKENCOIN_TABLES)[number], readonly string[]>> = {
  frankencoin_state: ['equity', 'total_supply', 'price'],
  deuro_savings_state: ['current_rate_ppm', 'next_rate_ppm', 'next_change', 'apply_change_fails'],
};
export const CONTRACT_STATE_FUNCTION = 'contract_state_changed';
const isStale = (row: 'OLD' | 'NEW') => `clock_timestamp() - ${row}."block_time" > interval '60 seconds'`;

const TABLES = DEURO_FRANKENCOIN_TABLES.map((name) => `"${name}"`).join(', ');
const amount = (column: string) => `"${column}" numeric(78,0) NOT NULL CHECK ("${column}" >= 0)`;
const rate = (column: string) => `"${column}" integer NOT NULL CHECK ("${column}" >= 0)`;
const BLOCK = `"height" bigint NOT NULL CHECK ("height" >= 0), "block_time" timestamptz NOT NULL`;

export class DeuroFrankencoinState1799553700000 implements MigrationInterface {
  name = 'DeuroFrankencoinState1799553700000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "frankencoin_state" (
      "id" smallint NOT NULL CHECK ("id" = 1),
      ${['equity', 'total_supply', 'price'].map(amount).join(', ')},
      ${BLOCK},
      PRIMARY KEY ("id")
    )`);
    await queryRunner.query(`CREATE TABLE "deuro_savings_state" (
      "version" text NOT NULL CHECK ("version" IN ('v2', 'v3')),
      ${['current_rate_ppm', 'next_rate_ppm'].map(rate).join(', ')},
      "next_change" bigint NOT NULL CHECK ("next_change" >= 0),
      "apply_change_fails" boolean NOT NULL,
      ${['current_ticks', 'deuro_equity'].map(amount).join(', ')},
      ${BLOCK},
      PRIMARY KEY ("version")
    )`);
    await queryRunner.query(`CREATE FUNCTION "${CONTRACT_STATE_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', '${EVERY_ACCOUNT}:deuroFrankencoin');
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${CONTRACT_STATE_FUNCTION}"() FROM PUBLIC`);
    for (const table of DEURO_FRANKENCOIN_TABLES) {
      const changed = SHOWN[table].map((column) => `OLD."${column}" IS DISTINCT FROM NEW."${column}"`).join(' OR ');
      const row = `ON "${table}" FOR EACH ROW`;
      const notify = `EXECUTE FUNCTION "${CONTRACT_STATE_FUNCTION}"()`;
      await queryRunner.query(`CREATE TRIGGER "${table}_insert" AFTER INSERT ${row} ${notify}`);
      await queryRunner.query(
        `CREATE TRIGGER "${table}_update" AFTER UPDATE ${row}
         WHEN (${changed} OR (${isStale('OLD')} AND NOT (${isStale('NEW')}))) ${notify}`,
      );
    }
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`GRANT SELECT ON ${TABLES} TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${TABLES} TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE ${TABLES}`);
    await queryRunner.query(`DROP FUNCTION "${CONTRACT_STATE_FUNCTION}"()`);
  }
}
