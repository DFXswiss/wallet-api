import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The count of the requests that wait for their first sync (`requestWatchedAddresses`,
 * src/bitcoin/chain/chain.store.ts) looks up the watch row of every request of the last 24 hours, up to thousands in
 * one statement. The primary key finds each of them by comparing texts in the order of the database's collation; a hash
 * index finds it by equality alone, in about a third of the time. It holds the address only (a hash index takes one
 * column); the blockchain is checked on the row found.
 */
export class WatchedAddressLookup1799480000000 implements MigrationInterface {
  name = 'WatchedAddressLookup1799480000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_watched_address_address" ON "btc_watched_address" USING hash ("address")`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_btc_watched_address_address"`);
  }
}
