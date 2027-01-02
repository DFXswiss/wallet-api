import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { LOCKED_BLOCK, isContractStateValid } from '../deuro-frankencoin/known-state';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';
import { DEURO_FRANKENCOIN_TABLES } from './1799553700000-DeuroFrankencoinState';
import { ACCOUNT_STATE_FUNCTION } from './1799561200000-DeuroFrankencoinAccount';

/**
 * FPS and WFPS in the state per address of the feature `dEUROFrankencoin`, and its live events
 * (docs/sync-service.md, "EVM networks"). The job that asks the contracts of an address asks for both balances in the same
 * call, so a row is of one block as a whole, and `GET /v1/wallet/deuro-frankencoin/account` answers from this row alone.
 *
 * - `fps_balance`, `wfps_balance`: both with 18 decimals; null when the contract did not answer.
 * - `balances_hash`: the hash of the block the balances were asked at. The row is known only while this is its
 *   `block_hash`, its height is not 0 and no reorg took its block back (`src/deuro-frankencoin/known-state.ts`). So
 *   neither a row of before this migration, nor one a wallet-sync of before wrote over, nor one a reorg took back passes
 *   for an answer; the sync service reads each of them again.
 * - `reorgs`: how many reorgs were recorded when the row was written.
 *
 * `deuro_frankencoin_reorg` has a row for each reorg of Ethereum, by its number from 1 on without a gap: `height` is the
 * last block whose state stays known after this one, or after a later one that went deeper. `fork_height` is the block the
 * account data of the network goes back to, and `is_done` says whether that has happened. The two are the same, unless
 * the checkpoint there is kept without a proof (`recordReorg`): then `height` is 0 and no state stays known. Recording one makes every state above it unknown at once without a write to any of them,
 * so the open apps hear of it after milliseconds however many states there are. There are a few a day at most, and each
 * lookup is by the key. wallet-api reads the table, only the sync service writes it.
 *
 * `block_hash` of `frankencoin_state` and `deuro_savings_state` is the hash of the block the contracts were read at, and a
 * row is an answer only while the checkpoint of its height has it (`isContractStateValid`); wallet-api may read `evm_block`
 * for that. Only a writer that holds the checkpoint gives it, with `LOCKED_BLOCK` before it. The trigger
 * `<table>_block` takes that off and every other hash away, so an update by a wallet-sync of before, which does not know
 * the column, keeps none. Its rows are no answer, nor are those of before this migration, until this version reads again.
 * The trigger `<table>_known` tells every open app of each update that makes a row an answer or takes one away. It compares
 * the row it replaces with the new one while the write holds both, so no write that comes in between goes unnoticed.
 *
 * Live events (README.md, "Live events"): the function of `1799561200000-DeuroFrankencoinAccount` names the address of the
 * row instead of the accounts that have it. wallet-api looks them up once the notification has reached it, which is after
 * the commit. An account that registers the address at the same time is found then, or its registration commits later and
 * tells the account itself. No transaction waits for another one for that. These triggers join those of that migration:
 *
 * - a row that is known again or no longer, another balance, and the first write of a row after a reorg, which can have
 *   taken it back;
 * - the record of a reorg sends `*:deuroFrankencoin`, one notification to every open app;
 * - so does a wallet-sync of before, which sets the height of the rows its reorg takes back to 0;
 * - so does a state of the contracts that is no answer any more or is one again, also with the same values;
 * - the address of an account, which can have been read for another account already.
 *
 * Fits the wallet-api and wallet-sync of before, which run beside it during a rollout: the columns are nullable, the
 * triggers see the writes of either version, and a wallet-api of before, which has no route that answers this state,
 * ignores a payload with an address. No column has a default that rewrites a row. It locks the state per address first,
 * then that of the contracts, and `evm_account_address` last: no transaction holds a lock that stops one of them and waits for the other.
 *
 * It goes only while no reorg is unfinished (`REFUSE_UNFINISHED`).
 */
export const REORG_TABLE = 'deuro_frankencoin_reorg';
export const STATE_COLUMNS = ['fps_balance', 'wfps_balance', 'balances_hash', 'reorgs'] as const;
export const CONTRACT_BLOCK_FUNCTION = 'deuro_frankencoin_contract_block';
export const CONTRACT_KNOWN_FUNCTION = 'deuro_frankencoin_contract_known';
export const TELL_ALL_FUNCTION = 'deuro_frankencoin_tell_all';
export const TELL_ACCOUNT_FUNCTION = 'deuro_frankencoin_tell_account';

const notify = (recipient: string) =>
  `PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', ${recipient} || ':deuroFrankencoin');`;

const functionSql = (name: string, body: string, result: 'NULL' | 'NEW' = 'NULL') =>
  `CREATE OR REPLACE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     ${body}
     RETURN ${result};
   END
   $$`;

const KEEP_LOCKED_BLOCK = `NEW."block_hash" := CASE WHEN starts_with(NEW."block_hash", '${LOCKED_BLOCK}')
       THEN substr(NEW."block_hash", ${LOCKED_BLOCK.length + 1}) END;`;

const TELL_KNOWN = `IF ${isContractStateValid('OLD')} <> ${isContractStateValid('NEW')} THEN
       ${notify(`'*'`)}
     END IF;`;

/** Runs this for the row that was written or deleted. */
const ofRow = (body: (row: 'OLD' | 'NEW') => string) => `IF TG_OP = 'DELETE' THEN
       ${body('OLD')}
     ELSE
       ${body('NEW')}
     END IF;`;

const isKnown = (row: 'OLD' | 'NEW') =>
  `coalesce(${row}."height" <> 0 AND ${row}."balances_hash" = ${row}."block_hash", false)`;

export const STATE_TRIGGERS: readonly { name: string; table: string; sql: string }[] = [
  {
    name: 'deuro_frankencoin_account_known',
    table: 'deuro_frankencoin_account',
    sql: `AFTER UPDATE ON "deuro_frankencoin_account" FOR EACH ROW
      WHEN (NEW."height" <> 0 AND (${isKnown('OLD')} <> ${isKnown('NEW')}
        OR OLD."reorgs" <> NEW."reorgs"
        OR OLD."fps_balance" IS DISTINCT FROM NEW."fps_balance"
        OR OLD."wfps_balance" IS DISTINCT FROM NEW."wfps_balance"))
      EXECUTE FUNCTION "${ACCOUNT_STATE_FUNCTION}"()`,
  },
  {
    name: 'deuro_frankencoin_account_gone',
    table: 'deuro_frankencoin_account',
    sql: `AFTER UPDATE ON "deuro_frankencoin_account" FOR EACH ROW
      WHEN (OLD."height" <> 0 AND NEW."height" = 0) EXECUTE FUNCTION "${TELL_ALL_FUNCTION}"()`,
  },
  {
    name: 'deuro_frankencoin_reorg_recorded',
    table: REORG_TABLE,
    sql: `AFTER INSERT ON "${REORG_TABLE}" FOR EACH ROW EXECUTE FUNCTION "${TELL_ALL_FUNCTION}"()`,
  },
  {
    name: 'evm_account_address_registered',
    table: 'evm_account_address',
    sql: `AFTER INSERT ON "evm_account_address" FOR EACH ROW EXECUTE FUNCTION "${TELL_ACCOUNT_FUNCTION}"()`,
  },
  ...DEURO_FRANKENCOIN_TABLES.flatMap((table) => [
    {
      name: `${table}_block`,
      table,
      sql: `BEFORE INSERT OR UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION "${CONTRACT_BLOCK_FUNCTION}"()`,
    },
    {
      name: `${table}_known`,
      table,
      sql: `AFTER UPDATE ON "${table}" FOR EACH ROW
      WHEN (OLD."block_hash" IS DISTINCT FROM NEW."block_hash") EXECUTE FUNCTION "${CONTRACT_KNOWN_FUNCTION}"()`,
    },
  ]),
];

/**
 * Takes every lock of `down` at once, in the order of the statements that read these tables together, and then refuses
 * while a reorg is recorded whose account data was not taken back: its record alone says how deep it went. One that is
 * being recorded ends first, and one that comes later finds no table.
 */
const REFUSE_UNFINISHED = `DO $$
  BEGIN
    LOCK TABLE "evm_account_address", "deuro_frankencoin_account", "${REORG_TABLE}",
      ${DEURO_FRANKENCOIN_TABLES.map((table) => `"${table}"`).join(', ')} IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM "${REORG_TABLE}" WHERE NOT "is_done") THEN
      RAISE EXCEPTION 'A reorg of Ethereum is unfinished: wallet-sync ends it with its next head, then this can go';
    END IF;
  END
  $$`;

export class DeuroFrankencoinShares1799579400000 implements MigrationInterface {
  name = 'DeuroFrankencoinShares1799579400000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "deuro_frankencoin_reorg" (
      "number" bigint PRIMARY KEY CHECK ("number" > 0),
      "height" bigint NOT NULL CHECK ("height" >= 0),
      "fork_height" bigint NOT NULL CHECK ("fork_height" >= "height"),
      "is_done" boolean NOT NULL DEFAULT false,
      "created_at" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`GRANT SELECT ON "${REORG_TABLE}" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "${REORG_TABLE}" TO "${SYNC_ROLE}"`);
    await queryRunner.query(`ALTER TABLE "deuro_frankencoin_account"
      ADD COLUMN "fps_balance" numeric(78,0) CHECK ("fps_balance" >= 0),
      ADD COLUMN "wfps_balance" numeric(78,0) CHECK ("wfps_balance" >= 0),
      ADD COLUMN "balances_hash" text CHECK ("balances_hash" ~ '^0x[0-9a-f]{64}$'),
      ADD COLUMN "reorgs" bigint NOT NULL DEFAULT 0`);
    for (const table of DEURO_FRANKENCOIN_TABLES) {
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "block_hash" text CHECK ("block_hash" ~ '^0x[0-9a-f]{64}$')`,
      );
    }
    await queryRunner.query(`GRANT SELECT ON "evm_block" TO "${API_ROLE}"`);
    await queryRunner.query(
      functionSql(
        ACCOUNT_STATE_FUNCTION,
        ofRow((row) => notify(`${row}."address"`)),
      ),
    );
    for (const [name, recipient] of [
      [TELL_ALL_FUNCTION, `'*'`],
      [TELL_ACCOUNT_FUNCTION, 'NEW."wallet_account_id"::text'],
    ]) {
      await queryRunner.query(functionSql(name, notify(recipient)));
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${name}"() FROM PUBLIC`);
    }
    await queryRunner.query(functionSql(CONTRACT_BLOCK_FUNCTION, KEEP_LOCKED_BLOCK, 'NEW'));
    await queryRunner.query(functionSql(CONTRACT_KNOWN_FUNCTION, TELL_KNOWN));
    for (const name of [CONTRACT_BLOCK_FUNCTION, CONTRACT_KNOWN_FUNCTION]) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${name}"() FROM PUBLIC`);
    }
    // That of `evm_account_address` last, in the order of the locks.
    const isLast = ({ table }: (typeof STATE_TRIGGERS)[number]) => Number(table === 'evm_account_address');
    for (const { name, sql } of [...STATE_TRIGGERS].sort((a, b) => isLast(a) - isLast(b))) {
      await queryRunner.query(`CREATE TRIGGER "${name}" ${sql}`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(REFUSE_UNFINISHED);
    for (const { name, table } of STATE_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${name}" ON "${table}"`);
    }
    for (const name of [TELL_ALL_FUNCTION, TELL_ACCOUNT_FUNCTION, CONTRACT_BLOCK_FUNCTION, CONTRACT_KNOWN_FUNCTION]) {
      await queryRunner.query(`DROP FUNCTION "${name}"()`);
    }
    const tellAccounts = (row: 'OLD' | 'NEW') =>
      `PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."wallet_account_id"::text || ':deuroFrankencoin')
         FROM "evm_account_address" a WHERE a."address" = ${row}."address";`;
    await queryRunner.query(functionSql(ACCOUNT_STATE_FUNCTION, ofRow(tellAccounts)));
    await queryRunner.query(
      `ALTER TABLE "deuro_frankencoin_account" ${STATE_COLUMNS.map((name) => `DROP COLUMN "${name}"`).join(', ')}`,
    );
    await queryRunner.query(`REVOKE SELECT ON "evm_block" FROM "${API_ROLE}"`);
    for (const table of DEURO_FRANKENCOIN_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "block_hash"`);
    }
    await queryRunner.query(`DROP TABLE "${REORG_TABLE}"`);
  }
}
