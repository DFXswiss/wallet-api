import { MigrationInterface, QueryRunner } from 'typeorm';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/**
 * What `GET /v1/wallet/deuro-frankencoin/account` has to know of the balances of an address on Ethereum beyond their
 * amounts, and the live events of every write that changes its answer (README.md, "dEURO savings, FPS and WFPS of the
 * account"). The columns are kept for Ethereum alone; the rows of the other networks have their defaults.
 *
 * - `evm_balance.taken_back`: a reorg took the block of this balance off the chain. A height alone does not say so once the
 *   new chain has reached it, and a token contract that does not answer leaves its row as it was. The reorg sets it when it
 *   lowers `evm_address.synced_height`; only the next read of this very balance ends it.
 * - `evm_balance.read_at`: when this balance was read at its block. `evm_address.synced_at` also moves when `changes` found
 *   nothing to read.
 * - `evm_address.lacks_token`: the last read did not get the balance of every token. `incomplete_reads` counts such a read
 *   only once its look at the index has ended, and a token without a row is a balance of zero only when it was read. Each
 *   read sets it until the sync service says in the same transaction what it got. The one of before says nothing of it;
 *   then it ends with a read that leaves nothing to ask again, as the backfill takes it.
 *
 * The triggers send `NOTIFY wallet_account_changed, '<account id>:deuroFrankencoin'` in the transaction of the write:
 *
 * - each read of the balances, seen by the row of ETH, which every read writes: also of an address without a state, because
 *   the transaction that stores its first one may not have ended yet;
 * - a reorg that took the block of a balance back;
 * - a newer state of an address whose balances are of a later block than the state before. The function looks at them with
 *   a snapshot of its own, after the row of the state is locked; the trigger on the row of ETH holds that row too, until
 *   the balances are committed. So the later one of the two writes sees the earlier one, whichever that is;
 * - the address of an account, which can have been read for another account already.
 *
 * Fits the wallet-api and wallet-sync of before, which run beside it during a rollout: the columns have defaults, the
 * payload is one they know, and all of the above is decided here, so it holds for the writes of that wallet-sync too. It
 * writes the balances of several addresses in no order of the addresses. Should such a write and one of the states ever
 * wait for each other, Postgres ends one of them, and the next block reads it again; the sync service of now locks in one
 * order (`lockStates`). Nothing is rewritten but the rows the backfill names:
 * the balances on Ethereum, and the addresses there that are to be read again, of which nothing says whether their last
 * read got every token.
 */
export const TAKEN_BACK_FUNCTION = 'evm_balance_take_back';
export const READ_FUNCTION = 'evm_balance_read';
export const TELL_ADDRESS_FUNCTION = 'deuro_frankencoin_tell_address';
export const TELL_BEHIND_FUNCTION = 'deuro_frankencoin_tell_behind';
export const TELL_ACCOUNT_FUNCTION = 'deuro_frankencoin_tell_account';
export const GOT_TOKENS_FUNCTION = 'evm_address_got_tokens';

const IS_ETHEREUM = `NEW."network_id" = 'Ethereum'`;

/** Tells the accounts with the address of the written row. */
const TELL = `PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."wallet_account_id"::text || ':deuroFrankencoin')
        FROM "evm_account_address" a WHERE a."address" = NEW."address";`;

export const SHARES_FUNCTIONS: readonly { name: string; body: string }[] = [
  {
    // The same block again says nothing new: the balance is the one that was read there first.
    name: READ_FUNCTION,
    body: `IF TG_OP = 'INSERT' OR NEW."height" <> OLD."height" OR OLD."taken_back" THEN
        NEW."taken_back" := false;
        NEW."read_at" := now();
      END IF;
      RETURN NEW;`,
  },
  {
    name: TAKEN_BACK_FUNCTION,
    body: `UPDATE "evm_balance" SET "taken_back" = true
      WHERE "network_id" = NEW."network_id" AND "address" = NEW."address" AND "height" > NEW."synced_height"
        AND NOT "taken_back";
      IF FOUND THEN
        ${TELL}
      END IF;
      RETURN NULL;`,
  },
  {
    name: TELL_ADDRESS_FUNCTION,
    body: `PERFORM 1 FROM "deuro_frankencoin_account" s WHERE s."address" = NEW."address" FOR SHARE;
      UPDATE "evm_address" SET "lacks_token" = true
      WHERE "network_id" = NEW."network_id" AND "address" = NEW."address" AND NOT "lacks_token";
      ${TELL}
      RETURN NULL;`,
  },
  { name: GOT_TOKENS_FUNCTION, body: `NEW."lacks_token" := false; RETURN NEW;` },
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
    body: `PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':deuroFrankencoin');
      RETURN NULL;`,
  },
];

export const SHARES_TRIGGERS: readonly { name: string; table: string; sql: string }[] = [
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
      WHEN (${IS_ETHEREUM} AND NEW."asset_id" = 'Ethereum:ETH') EXECUTE FUNCTION "${TELL_ADDRESS_FUNCTION}"()`,
  },
  {
    // Only what the sync service stores of a read, after its balances: the mark the function above sets names one column.
    name: 'evm_address_got_tokens',
    table: 'evm_address',
    sql: `BEFORE UPDATE OF "synced_height", "incomplete_reads" ON "evm_address" FOR EACH ROW
      WHEN (${IS_ETHEREUM} AND NEW."lacks_token" AND NEW."due_at" IS NULL AND NEW."incomplete_reads" = 0)
      EXECUTE FUNCTION "${GOT_TOKENS_FUNCTION}"()`,
  },
  {
    // Only a reorg sets the height back.
    name: 'evm_address_balances_taken_back',
    table: 'evm_address',
    sql: `AFTER UPDATE OF "synced_height" ON "evm_address" FOR EACH ROW
      WHEN (${IS_ETHEREUM} AND NEW."synced_height" < OLD."synced_height") EXECUTE FUNCTION "${TAKEN_BACK_FUNCTION}"()`,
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
    // In the order every write has: the address, then its balances.
    await queryRunner.query(`ALTER TABLE "evm_address" ADD COLUMN "lacks_token" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "evm_balance" ADD COLUMN "taken_back" boolean NOT NULL DEFAULT false,
      ADD COLUMN "read_at" timestamptz`);
    // Before the triggers, so none of it sends anything.
    await queryRunner.query(
      `UPDATE "evm_address" SET "lacks_token" = true
       WHERE "network_id" = 'Ethereum' AND "due_at" IS NOT NULL AND "synced_at" IS NOT NULL`,
    );
    await queryRunner.query(
      `UPDATE "evm_balance" b SET "taken_back" = b."height" > e."synced_height", "read_at" = e."synced_at"
       FROM "evm_address" e
       WHERE b."network_id" = 'Ethereum' AND e."network_id" = b."network_id" AND e."address" = b."address"
         AND e."synced_height" IS NOT NULL`,
    );
    for (const { name, body } of SHARES_FUNCTIONS) {
      await queryRunner.query(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      ${body}
    END
    $$`);
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${name}"() FROM PUBLIC`);
    }
    for (const { name, sql } of SHARES_TRIGGERS) {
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
    await queryRunner.query(`ALTER TABLE "evm_address" DROP COLUMN "lacks_token"`);
    await queryRunner.query(`ALTER TABLE "evm_balance" DROP COLUMN "read_at", DROP COLUMN "taken_back"`);
  }
}
