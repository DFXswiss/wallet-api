import { MigrationInterface, QueryRunner } from 'typeorm';
import { ACCOUNT_STATE_FUNCTION } from './1799561200000-DeuroFrankencoinAccount';

/**
 * The live event of a reorg for the state per address of the feature `dEUROFrankencoin`. A reorg sets the height of a state
 * it takes back to 0 (`rollBackAccounts`), and the next read gives it a height again. Each of the two changes what
 * wallet-api answers of the account, also when no other value changes and the state is fresh, which is all that the trigger
 * of `1799561200000-DeuroFrankencoinAccount` looks at. So a second trigger runs the same function when the height becomes 0 or
 * stops being it. Where both run, Postgres folds their notifications of one transaction into one. A new block that
 * replaces another one still sends nothing.
 *
 * Fits the wallet-api and wallet-sync of before, which run beside it during a rollout: no column and no right changes, the
 * payload is one they know, and the trigger sees the writes of either version. A wallet-sync that starts before this
 * migration works as before it, without these two events. `CREATE TRIGGER` waits for the writes of the table that are in
 * flight and builds nothing.
 */
export const REORG_TRIGGER = 'deuro_frankencoin_account_reorg';

export class DeuroFrankencoinReorgEvents1799578800000 implements MigrationInterface {
  name = 'DeuroFrankencoinReorgEvents1799578800000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TRIGGER "${REORG_TRIGGER}" AFTER UPDATE ON "deuro_frankencoin_account" FOR EACH ROW
       WHEN ((OLD."height" = 0) <> (NEW."height" = 0)) EXECUTE FUNCTION "${ACCOUNT_STATE_FUNCTION}"()`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER "${REORG_TRIGGER}" ON "deuro_frankencoin_account"`);
  }
}
