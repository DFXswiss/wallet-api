import { MigrationInterface, QueryRunner } from 'typeorm';
import { SHARE_ASSETS, lockSharesSql } from '../deuro-frankencoin/shares';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';
import { TELL_ALL } from './1799578800000-DeuroFrankencoinReorgEvents';

/**
 * When a balance on Ethereum was read, and the live events of every write that changes what
 * `GET /v1/wallet/deuro-frankencoin/account` answers (README.md, "dEURO savings, FPS and WFPS of the account").
 *
 * `evm_balance.read_at` is when this very balance was read at its block. Null: it is not known, whatever its amount and its
 * height say. That holds for
 *
 * - every balance stored before this migration. Nothing says any more whether a reorg took its block back and its contract
 *   did not answer since, so none is taken over;
 * - one whose block a reorg took back. A height alone does not say so once the new chain has reached it.
 *
 * Only the next read of the balance itself ends it. The same block again says nothing new of a balance that is known. The
 * rows of the other networks have null.
 *
 * The triggers send `NOTIFY wallet_account_changed, '<account id>:deuroFrankencoin'` in the transaction of the write:
 *
 * - each read of the balances, seen by the row of ETH, which every read writes;
 * - a newer state of an address whose balances are of a later block than the state before;
 * - the address of an account, which can have been read for another account already.
 *
 * All three first take the lock of the address (`SHARES_ADVISORY_LOCK`) and hold it until they have committed; so does a
 * state before its row is written. So of two that meet on an address the later one sees the earlier one, and no account
 * that registers meanwhile is missed. Each function looks with a snapshot of its own, after it has the lock. A reorg takes
 * no such lock: it sends `*:deuroFrankencoin`, so no account can be missed.
 *
 * Fits the wallet-api and wallet-sync of before, which run beside it during a rollout: the payloads are ones they know, no
 * column has to be written, and all of this holds for the writes of that wallet-sync too. The column has no default and
 * nothing is filled, so no row is rewritten: each lock on a table is held for the moment of the commit alone.
 */
export const READ_FUNCTION = 'evm_balance_read';
export const TAKEN_BACK_FUNCTION = 'evm_balance_take_back';
export const TELL_ADDRESS_FUNCTION = 'deuro_frankencoin_tell_address';
export const LOCK_FUNCTION = 'deuro_frankencoin_lock_address';
export const TELL_BEHIND_FUNCTION = 'deuro_frankencoin_tell_behind';
export const TELL_ACCOUNT_FUNCTION = 'deuro_frankencoin_tell_account';

const IS_ETHEREUM = `NEW."network_id" = 'Ethereum'`;
const LOCK = `PERFORM ${lockSharesSql('NEW."address"')};`;

/** Tells the accounts with the address of the written row. */
const TELL = `PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."wallet_account_id"::text || ':deuroFrankencoin')
        FROM "evm_account_address" a WHERE a."address" = NEW."address";`;

export const SHARES_FUNCTIONS: readonly { name: string; body: string }[] = [
  {
    name: READ_FUNCTION,
    body: `IF TG_OP = 'INSERT' OR NEW."height" <> OLD."height" OR OLD."read_at" IS NULL THEN
        NEW."read_at" := now();
      END IF;
      RETURN NEW;`,
  },
  {
    name: TAKEN_BACK_FUNCTION,
    body: `UPDATE "evm_balance" SET "read_at" = NULL
      WHERE "network_id" = NEW."network_id" AND "address" = NEW."address" AND "height" > NEW."synced_height"
        AND "read_at" IS NOT NULL;
      IF FOUND THEN
        ${TELL_ALL}
      END IF;
      RETURN NULL;`,
  },
  {
    name: TELL_ADDRESS_FUNCTION,
    body: `${LOCK}
      ${TELL}
      RETURN NULL;`,
  },
  {
    name: LOCK_FUNCTION,
    body: `${LOCK}
      RETURN NEW;`,
  },
  {
    name: TELL_BEHIND_FUNCTION,
    body: `IF EXISTS (
        SELECT 1 FROM "evm_balance" b
        WHERE b."network_id" = 'Ethereum' AND b."address" = NEW."address" AND b."height" > OLD."height"
      ) THEN
        ${TELL}
      END IF;
      RETURN NULL;`,
  },
  {
    name: TELL_ACCOUNT_FUNCTION,
    body: `${LOCK}
      PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':deuroFrankencoin');
      RETURN NULL;`,
  },
];

export const SHARES_TRIGGERS: readonly { name: string; table: string; sql: string }[] = [
  {
    // Only a reorg sets the height back.
    name: 'evm_address_balances_taken_back',
    table: 'evm_address',
    sql: `AFTER UPDATE OF "synced_height" ON "evm_address" FOR EACH ROW
      WHEN (${IS_ETHEREUM} AND NEW."synced_height" < OLD."synced_height") EXECUTE FUNCTION "${TAKEN_BACK_FUNCTION}"()`,
  },
  {
    name: 'evm_balance_read_at',
    table: 'evm_balance',
    sql: `BEFORE INSERT OR UPDATE OF "height" ON "evm_balance" FOR EACH ROW WHEN (${IS_ETHEREUM})
      EXECUTE FUNCTION "${READ_FUNCTION}"()`,
  },
  {
    name: 'evm_balance_tell',
    table: 'evm_balance',
    sql: `AFTER INSERT OR UPDATE OF "height" ON "evm_balance" FOR EACH ROW
      WHEN (${IS_ETHEREUM} AND NEW."asset_id" = '${SHARE_ASSETS.native}')
      EXECUTE FUNCTION "${TELL_ADDRESS_FUNCTION}"()`,
  },
  {
    // Before the row is written or looked up, and by its name after the guard that holds the checkpoint.
    name: 'deuro_frankencoin_account_lock',
    table: 'deuro_frankencoin_account',
    sql: `BEFORE INSERT ON "deuro_frankencoin_account" FOR EACH ROW EXECUTE FUNCTION "${LOCK_FUNCTION}"()`,
  },
  {
    name: 'deuro_frankencoin_account_behind',
    table: 'deuro_frankencoin_account',
    sql: `AFTER UPDATE ON "deuro_frankencoin_account" FOR EACH ROW WHEN (NEW."height" > OLD."height")
      EXECUTE FUNCTION "${TELL_BEHIND_FUNCTION}"()`,
  },
  {
    name: 'evm_account_address_tell',
    table: 'evm_account_address',
    sql: `AFTER INSERT ON "evm_account_address" FOR EACH ROW EXECUTE FUNCTION "${TELL_ACCOUNT_FUNCTION}"()`,
  },
];

export class DeuroFrankencoinShares1799579400000 implements MigrationInterface {
  name = 'DeuroFrankencoinShares1799579400000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const { name, body } of SHARES_FUNCTIONS) {
      await queryRunner.query(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      ${body}
    END
    $$`);
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${name}"() FROM PUBLIC`);
    }
    // In the order the writes have: the address, then its balances.
    const [takenBack, ...others] = SHARES_TRIGGERS;
    await queryRunner.query(`CREATE TRIGGER "${takenBack.name}" ${takenBack.sql}`);
    await queryRunner.query(`ALTER TABLE "evm_balance" ADD COLUMN "read_at" timestamptz`);
    for (const { name, sql } of others) {
      await queryRunner.query(`CREATE TRIGGER "${name}" ${sql}`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const { name, table } of SHARES_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${name}" ON "${table}"`);
    }
    for (const { name } of SHARES_FUNCTIONS) {
      await queryRunner.query(`DROP FUNCTION "${name}"()`);
    }
    await queryRunner.query(`ALTER TABLE "evm_balance" DROP COLUMN "read_at"`);
  }
}
