import { MigrationInterface, QueryRunner } from 'typeorm';
import { buildIndex } from '../database/migration-steps';
import { outsideTransaction } from '../database/outside-transaction';

/** Addresses one statement of the backfill marks. */
export const KEY_SET_ADDRESS_BATCH = 500;

/** The registrations of 2-of-3 key sets among the descriptors: their `account_key` starts with the script type. */
const KEY_SETS = `SELECT "id" FROM "btc_wallet_descriptor" WHERE "account_key" LIKE 'wsh:%'`;

/** In the order they are built; `1799581200000-KeySets` says why the columns exist. */
export const KEY_SET_INDEXES = [
  {
    name: 'IDX_btc_watched_address_multisig_waiting',
    on: `"btc_watched_address" ("descriptor_id", "address") WHERE "multisig_waiting"`,
  },
  {
    name: 'IDX_btc_watched_address_multisig_free',
    on: `"btc_watched_address" ("descriptor_id", "derivation_index")
         WHERE "multisig_waiting" IS NOT NULL AND "chain" = 1 AND "rows_tx_count" = 0`,
  },
  {
    // The outputs a transaction in the mempool spends, of a key: what a key set cannot send at the moment.
    name: 'IDX_btc_utxo_key_spent',
    on: `"btc_utxo" ("blockchain", "key_id") WHERE "key_id" IS NOT NULL AND "spent_by_txid" IS NOT NULL`,
  },
] as const;

/**
 * What `1799581200000-KeySets` needs of the rows that are there already, without a lock that stops a read or a write of a
 * table: the indexes ({@link KEY_SET_INDEXES}), the validation of its check, and the key sets stored before. It leaves the
 * transaction of the runner ({@link outsideTransaction}) for the reasons `1799578200000-DeviceAccountIndexes` gives.
 *
 * The first scan of a key set stored before ended when it was scanned. Its addresses belong to no account that asked for
 * them and wait for their keys: the trigger `multisig_address_waiting` judges each row of the backfill and wakes the job
 * `.keys` of the sync service for it, {@link KEY_SET_ADDRESS_BATCH} rows per transaction. An address a sync service of an
 * earlier image adds meanwhile the trigger marks by itself.
 *
 * Repeatable: one that is interrupted is not recorded, and the next start runs it again. The backfill finds the rows that
 * are left, a valid index stays, and an invalid one is built again. `down` drops the indexes, concurrently, and is
 * repeatable as well; the columns go with the `down` of `1799581200000-KeySets`.
 */
export class KeySetIndexes1799581260000 implements MigrationInterface {
  name = 'KeySetIndexes1799581260000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      for (const index of KEY_SET_INDEXES) {
        await buildIndex(queryRunner, index);
      }
      await queryRunner.query(
        `ALTER TABLE "btc_watched_address" VALIDATE CONSTRAINT "CHK_btc_watched_address_multisig_keys"`,
      );
      await queryRunner.query(
        `UPDATE "btc_wallet_descriptor" SET "first_scanned_at" = "scanned_at"
         WHERE "account_key" LIKE 'wsh:%' AND "scanned_at" IS NOT NULL AND "first_scanned_at" IS NULL`,
      );
      let marked: number;
      do {
        // TypeORM answers an UPDATE on Postgres as [rows, count].
        [, marked] = await queryRunner.query(
          `WITH "some" AS (
             SELECT s."blockchain", s."address" FROM "btc_watched_address" s
             WHERE s."descriptor_id" IN (${KEY_SETS}) AND s."multisig_waiting" IS NULL
             ORDER BY s."blockchain", s."address" LIMIT ${KEY_SET_ADDRESS_BATCH} FOR NO KEY UPDATE)
           UPDATE "btc_watched_address" w SET "multisig_waiting" = true, "wallet_account_id" = NULL
           FROM "some" s WHERE w."blockchain" = s."blockchain" AND w."address" = s."address"`,
        );
      } while (marked > 0);
    });
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      for (const { name } of [...KEY_SET_INDEXES].reverse()) {
        await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
      }
    });
  }
}
