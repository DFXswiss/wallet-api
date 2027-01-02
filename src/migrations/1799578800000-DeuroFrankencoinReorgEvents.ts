import { MigrationInterface, QueryRunner } from 'typeorm';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';
import { ACCOUNT_STATE_FUNCTION } from './1799561200000-DeuroFrankencoinAccount';

/**
 * The live events of a reorg for the state per address of the feature `dEUROFrankencoin`. A reorg sets the height of a state
 * it takes back to 0 (`rollBackAccounts`), and the next read gives it a height again. Each of the two changes what
 * wallet-api answers of the account, also when no other value changes and the state is fresh, which is all that the trigger
 * of `1799561200000-DeuroFrankencoinAccount` looks at.
 *
 * - The reorg sends `*:deuroFrankencoin`, which every open app hears: one notification however many states it takes back,
 *   and no account is looked up that another transaction registers at the same time. Reorgs that take a state back are rare.
 * - The state after it runs the function of that migration once more. Postgres folds equal notifications of one
 *   transaction into one. A new block that replaces another one still sends nothing.
 *
 * States that are stored already can be of a block a reorg took back: nothing kept them from it before the guard of
 * `1799573500000-DeuroFrankencoinBounds`. So each one whose block is not a checkpoint of the chain any more gets the height
 * 0 as well, also an old one whose checkpoint was only tidied up, which looks the same. The sync service reads it again.
 *
 * Fits the wallet-api and wallet-sync of before, which run beside it during a rollout: no column and no right changes, both
 * payloads are ones they know, and the triggers see the writes of either version. A wallet-sync that starts before this
 * migration works as before it, without these two events. `CREATE TRIGGER` waits for the writes of the table that are in
 * flight and builds nothing. The tables this migration and the next one change are locked first, in the order the writes
 * have them, so neither migration and a write wait for each other; only reads go on until the commit.
 */
export const REORG_TRIGGERS = ['deuro_frankencoin_account_gone', 'deuro_frankencoin_account_again'] as const;
export const TELL_ALL_FUNCTION = 'deuro_frankencoin_tell_all';
/** Every open app reads again. */
export const TELL_ALL = `PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', '*:deuroFrankencoin');`;

export class DeuroFrankencoinReorgEvents1799578800000 implements MigrationInterface {
  name = 'DeuroFrankencoinReorgEvents1799578800000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'LOCK TABLE "evm_address", "evm_balance", "evm_account_address", "deuro_frankencoin_account" IN SHARE ROW EXCLUSIVE MODE',
    );
    await queryRunner.query(`CREATE FUNCTION "${TELL_ALL_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        ${TELL_ALL}
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${TELL_ALL_FUNCTION}"() FROM PUBLIC`);
    const [gone, again] = REORG_TRIGGERS;
    await queryRunner.query(
      `CREATE TRIGGER "${gone}" AFTER UPDATE ON "deuro_frankencoin_account" FOR EACH ROW
       WHEN (OLD."height" <> 0 AND NEW."height" = 0) EXECUTE FUNCTION "${TELL_ALL_FUNCTION}"()`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "${again}" AFTER UPDATE ON "deuro_frankencoin_account" FOR EACH ROW
       WHEN (OLD."height" = 0 AND NEW."height" <> 0) EXECUTE FUNCTION "${ACCOUNT_STATE_FUNCTION}"()`,
    );
    await queryRunner.query(
      `UPDATE "deuro_frankencoin_account" s SET "height" = 0 WHERE s."height" <> 0 AND NOT EXISTS (
         SELECT 1 FROM "evm_block" b
         WHERE b."network_id" = 'Ethereum' AND b."height" = s."height" AND b."hash" = s."block_hash"
       )`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const name of REORG_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${name}" ON "deuro_frankencoin_account"`);
    }
    await queryRunner.query(`DROP FUNCTION "${TELL_ALL_FUNCTION}"()`);
  }
}
