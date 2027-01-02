import { MigrationInterface, QueryRunner } from 'typeorm';
import { buildIndex } from '../database/migration-steps';
import { outsideTransaction } from '../database/outside-transaction';

/** Addresses one statement of the backfill reads. */
export const NEWEST_REQUEST_BATCH = 5_000;

/** The index {@link REQUESTS_OF_ADDRESS_INDEX} takes the place of: it has the same first two columns. */
export const EARLIER_INDEX = {
  name: 'IDX_btc_address_request_address',
  on: `"btc_address_request" ("blockchain", "address")`,
};

/**
 * The requests of one address from a time on: the count reads only those that wait, however many older requests of
 * other accounts the address has.
 */
export const REQUESTS_OF_ADDRESS_INDEX = {
  name: 'IDX_btc_address_request_address_first',
  on: `"btc_address_request" ("blockchain", "address", "first_requested_at")`,
};

/**
 * The addresses with a request that waits for its first sync, by the time of their newest request: the count reads
 * those of the last 24 hours and stops at its cap. A sync takes the row out with the `synced_at` it writes anyway.
 */
export const WAITING_ADDRESSES_INDEX = {
  name: 'IDX_btc_watched_address_waiting',
  on: `"btc_watched_address" ("blockchain", "newest_request_at")
       WHERE "newest_request_at" IS NOT NULL AND ("synced_at" IS NULL OR "synced_at" < "newest_request_at")`,
};

/**
 * What `1799580180000-WaitingRequestBound` needs of the rows that are there already, without a lock that stops a read or
 * a write of a table, outside the transaction of the runner ({@link outsideTransaction}), as
 * `1799578200000-DeviceAccountIndexes` does:
 *
 * - {@link REQUESTS_OF_ADDRESS_INDEX}, built with `CREATE INDEX CONCURRENTLY`.
 * - `btc_watched_address.newest_request_at` of every address with a request, {@link NEWEST_REQUEST_BATCH} addresses per
 *   statement in the order of the addresses, each statement a transaction of its own that locks its rows in that order,
 *   as every writer of them does. What is written meanwhile the triggers of `1799580180000-WaitingRequestBound` store,
 *   which were there before the first batch read anything; a time is only ever raised, so neither takes the other's
 *   back.
 * - {@link WAITING_ADDRESSES_INDEX}, built the same way once the column is filled.
 * - The index {@link EARLIER_INDEX} goes once the one in its place is valid.
 *
 * wallet-api of this version alone reads the column, and it serves only after all migrations, so nobody sees the time
 * between the two.
 *
 * Repeatable: one that is interrupted is not recorded, and the next start runs it again. The backfill finds its rows
 * again and changes none that is filled, a valid index stays, and an invalid one is built again.
 *
 * `down` brings the earlier index back and drops the others, concurrently, and is repeatable as well. The `down` of
 * `1799580180000-WaitingRequestBound` does the same for a schema in which this migration did a part and is not recorded.
 */
export class WaitingRequestIndexes1799580240000 implements MigrationInterface {
  name = 'WaitingRequestIndexes1799580240000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      await buildIndex(queryRunner, REQUESTS_OF_ADDRESS_INDEX);
      await this.newestRequests(queryRunner);
      await buildIndex(queryRunner, WAITING_ADDRESSES_INDEX);
      await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${EARLIER_INDEX.name}"`);
    });
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      await buildIndex(queryRunner, EARLIER_INDEX);
      for (const { name } of [WAITING_ADDRESSES_INDEX, REQUESTS_OF_ADDRESS_INDEX]) {
        await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
      }
    });
  }

  /** The newest request of every address that has one, for the rows the triggers have not written. */
  private async newestRequests(queryRunner: QueryRunner): Promise<void> {
    let last: { blockchain: string; address: string } | undefined = { blockchain: '', address: '' };
    while (last) {
      const rows: { blockchain: string; address: string }[] = await queryRunner.query(
        `WITH "batch" AS MATERIALIZED (
           SELECT r."blockchain", r."address", max(r."first_requested_at") AS "newest" FROM "btc_address_request" r
           WHERE (r."blockchain", r."address") > ($1::text, $2::text)
           GROUP BY r."blockchain", r."address"
           ORDER BY r."blockchain", r."address" LIMIT ${NEWEST_REQUEST_BATCH}
         ), "stored" AS (
           UPDATE "btc_watched_address" w SET "newest_request_at" = due."newest"
           FROM (SELECT k."blockchain", k."address", b."newest" FROM "btc_watched_address" k
                 JOIN "batch" b ON b."blockchain" = k."blockchain" AND b."address" = k."address"
                 WHERE k."newest_request_at" IS NULL OR k."newest_request_at" < b."newest"
                 ORDER BY k."blockchain", k."address" FOR UPDATE OF k) due
           WHERE w."blockchain" = due."blockchain" AND w."address" = due."address")
         SELECT "blockchain", "address" FROM "batch" ORDER BY "blockchain" DESC, "address" DESC LIMIT 1`,
        [last.blockchain, last.address],
      );
      last = rows[0];
    }
  }
}
