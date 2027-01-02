import { MigrationInterface, QueryRunner } from 'typeorm';
import { lockTables } from '../database/migration-steps';
import { outsideTransaction } from '../database/outside-transaction';

/** Rows one statement of the backfill reads. */
export const ADDRESS_TRANSACTION_BATCH = 5_000;

const FOLLOW = 'bitcoin_transaction_height';

/** SQL: the row `a` of `btc_address_transaction` carries another block than `t`. */
const differs = (a: string, t: string) =>
  `(${a}."block_height", ${a}."block_time") IS DISTINCT FROM (${t}."block_height", ${t}."block_time")`;

/**
 * The rows of `btc_address_transaction` carry the block of their transaction. Each address is synced on its own, and a sync
 * writes the block into the transaction and into the rows of its own address, so a row of another address of the same
 * transaction kept the block it knew (none, or one a reorg took away) until that address was read again. Who wanted the
 * newest transactions of a key had to look up every one of them to see which rows were behind.
 *
 * The trigger `bitcoin_transaction_height` writes the block into every row of a transaction with the statement that gives
 * the transaction another one, whoever writes it, also a sync service of an earlier image. A row is inserted by the
 * transaction that wrote its `btc_transaction` row just before, with the same block. So the height in
 * `IDX_btc_address_transaction_key` is the one of the transaction, and the newest are read in the order of the index
 * (`ChainStore.xpubReads`).
 *
 * No circle of locks: every writer of a block locks the row of `btc_transaction` first and then rows of its addresses; the
 * sync service does so under its chain lock, and the marks of a key (`src/sync/bitcoin/address-keys.ts`) skip a locked row.
 *
 * The rows from before are corrected outside the transaction of the run, in batches, each transaction on its own: the
 * trigger is there by then, and the shared lock of the transaction's row keeps its block as it was read. Repeatable: an
 * interrupted run is not recorded, and the next start finds the trigger and the rows that are left.
 */
export class AddressTransactionHeight1799580180000 implements MigrationInterface {
  name = 'AddressTransactionHeight1799580180000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await lockTables(queryRunner, [{ table: 'btc_transaction', mode: 'SHARE ROW EXCLUSIVE' }]);
    await queryRunner.query(`CREATE OR REPLACE FUNCTION "${FOLLOW}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE "btc_address_transaction" a SET "block_height" = NEW."block_height", "block_time" = NEW."block_time"
        WHERE a."blockchain" = NEW."blockchain" AND a."txid" = NEW."txid" AND ${differs('a', 'NEW')};
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${FOLLOW}"() FROM PUBLIC`);
    await queryRunner.query(
      `CREATE OR REPLACE TRIGGER "${FOLLOW}" AFTER UPDATE ON "btc_transaction" FOR EACH ROW
       WHEN (${differs('OLD', 'NEW')}) EXECUTE FUNCTION "${FOLLOW}"()`,
    );
    await outsideTransaction(queryRunner, () => this.correctRows(queryRunner));
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await lockTables(queryRunner, [{ table: 'btc_transaction', mode: 'SHARE ROW EXCLUSIVE' }]);
    await queryRunner.query(`DROP TRIGGER IF EXISTS "${FOLLOW}" ON "btc_transaction"`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "${FOLLOW}"()`);
  }

  private async correctRows(queryRunner: QueryRunner): Promise<void> {
    type Batch = { blockchain: string; address: string; txid: string; behind: [string, string][] };
    let last: Batch | undefined = { blockchain: '', address: '', txid: '', behind: [] };
    while (last) {
      const rows: Batch[] = await queryRunner.query(
        `WITH "batch" AS MATERIALIZED (
           SELECT a."blockchain", a."address", a."txid", a."block_height", a."block_time" FROM "btc_address_transaction" a
           WHERE (a."blockchain", a."address", a."txid") > ($1::text, $2::text, $3::text)
           ORDER BY a."blockchain", a."address", a."txid" LIMIT ${ADDRESS_TRANSACTION_BATCH})
         SELECT b."blockchain", b."address", b."txid", (
           SELECT COALESCE(json_agg(DISTINCT jsonb_build_array(t."blockchain", t."txid")), '[]') FROM "batch" a
           JOIN "btc_transaction" t ON t."blockchain" = a."blockchain" AND t."txid" = a."txid"
           WHERE ${differs('a', 't')}) AS "behind"
         FROM "batch" b ORDER BY b."blockchain" DESC, b."address" DESC, b."txid" DESC LIMIT 1`,
        [last.blockchain, last.address, last.txid],
      );
      last = rows[0];
      for (const transaction of last?.behind ?? []) {
        await queryRunner.query(
          `WITH "held" AS MATERIALIZED (
             SELECT t."block_height", t."block_time" FROM "btc_transaction" t
             WHERE t."blockchain" = $1 AND t."txid" = $2 FOR SHARE)
           UPDATE "btc_address_transaction" a SET "block_height" = h."block_height", "block_time" = h."block_time"
           FROM "held" h WHERE a."blockchain" = $1 AND a."txid" = $2 AND ${differs('a', 'h')}`,
          transaction,
        );
      }
    }
  }
}
