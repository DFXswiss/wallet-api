import { MigrationInterface, QueryRunner } from 'typeorm';
import { outsideTransaction } from '../database/outside-transaction';

/**
 * What keeps the state per address of the feature `dEUROFrankencoin` (`1799561200000-DeuroFrankencoinAccount`) bounded
 * and on the chain.
 *
 * Two indexes, so the work of a statement does not grow with the number of accounts:
 *
 * - `IDX_evm_account_address_requested`: the wallets in the order they were last open. The sync service reads from it
 *   which ones opened since it last looked (`requestedSince`).
 * - `IDX_deuro_frankencoin_account_height`: the states above a block, which a reorg takes back in the transaction that
 *   stores the new head (`rollBackAccounts`).
 *
 * And a guard: a state is stored only at a block that is a checkpoint (`evm_block`), and holds that checkpoint until its
 * transaction ends. wallet-sync locks it itself (`lockHead`). A version of before it did that could read at a block, and
 * commit what it read after a reorg had taken that block and the states above it back: of a closed wallet whose balances
 * do not change, nobody would read the state again. With the guard the reorg either waits for that write and then finds
 * its row, or the write is refused as a whole and the next run reads at the new head. The trigger runs before the row is
 * inserted or looked up, so the checkpoint is locked first and the states after it, in the order of the reorg: the two
 * never wait for each other. A reorg itself only updates, which the guard leaves alone.
 *
 * Fits the wallet-api and wallet-sync of before, which run beside it during a rollout: no column changes, every statement
 * gives the same rows without the indexes, and a write at a block of the chain passes as before.
 *
 * Both tables are live, `evm_account_address` with a write a minute for each open wallet. So the indexes are built
 * concurrently, outside the transaction of the run, as in `1799512100000-DfxSwapIndexes`: no write waits for a build. The
 * guard is made there too, each statement on its own, so the short lock of `CREATE TRIGGER` ends at once and is not held
 * through the builds. Every step can be repeated: a run that was interrupted leaves this migration unrecorded, and the
 * next one goes on, with an index that was left `INVALID` dropped and built again.
 */
export const BOUND_INDEXES = [
  {
    name: 'IDX_evm_account_address_requested',
    on: '"evm_account_address" ("last_requested_at", "wallet_account_id")',
  },
  { name: 'IDX_deuro_frankencoin_account_height', on: '"deuro_frankencoin_account" ("height", "address")' },
] as const;
export const CHECKPOINT_GUARD = 'deuro_frankencoin_account_checkpoint';

export class DeuroFrankencoinBounds1799573500000 implements MigrationInterface {
  name = 'DeuroFrankencoinBounds1799573500000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      await queryRunner.query(`CREATE OR REPLACE FUNCTION "${CHECKPOINT_GUARD}"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM 1 FROM "evm_block" WHERE "network_id" = 'Ethereum' AND "height" = NEW."height"
            AND "hash" = NEW."block_hash" FOR SHARE;
          IF NOT FOUND THEN
            RAISE EXCEPTION 'the block of the state is no longer on the chain' USING ERRCODE = 'serialization_failure';
          END IF;
          RETURN NEW;
        END
      $$`);
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${CHECKPOINT_GUARD}"() FROM PUBLIC`);
      await queryRunner.query(
        `CREATE OR REPLACE TRIGGER "${CHECKPOINT_GUARD}" BEFORE INSERT ON "deuro_frankencoin_account" FOR EACH ROW
         EXECUTE FUNCTION "${CHECKPOINT_GUARD}"()`,
      );
      for (const { name, on } of BOUND_INDEXES) {
        const invalid = await queryRunner.query(
          `SELECT 1 FROM pg_index WHERE "indexrelid" = to_regclass($1) AND NOT ("indisvalid" AND "indisready")`,
          [`"${name}"`],
        );
        if (invalid.length > 0) {
          await queryRunner.query(`DROP INDEX CONCURRENTLY "${name}"`);
        }
        await queryRunner.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON ${on}`);
      }
    });
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      for (const { name } of [...BOUND_INDEXES].reverse()) {
        await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
      }
      await queryRunner.query(`DROP TRIGGER IF EXISTS "${CHECKPOINT_GUARD}" ON "deuro_frankencoin_account"`);
      await queryRunner.query(`DROP FUNCTION IF EXISTS "${CHECKPOINT_GUARD}"()`);
    });
  }
}
