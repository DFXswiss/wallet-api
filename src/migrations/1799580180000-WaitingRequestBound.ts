import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE } from '../database/database-roles';
import { TableLock, isInvalidIndex, lockTables } from '../database/migration-steps';
import { EARLIER_INDEX, REQUESTS_OF_ADDRESS_INDEX } from './1799580240000-WaitingRequestIndexes';

/** The tables whose catalog entries change; `down` drops triggers and needs the exclusive lock of both. */
const LOCKS: readonly TableLock[] = [
  { table: 'btc_address_request', mode: 'SHARE ROW EXCLUSIVE' },
  { table: 'btc_watched_address', mode: 'ACCESS EXCLUSIVE' },
];

const FUNCTIONS = ['watched_address_requested', 'watched_address_added'];

/**
 * A firm bound for the count of the requests that wait for their first sync (`requestWatchedAddresses`,
 * src/bitcoin/chain/chain.store.ts). The count read every request of the last 24 hours to find those whose address was
 * not synced after them, so it grew with the requests of a day. Now the address itself says whether a request waits for
 * it:
 *
 * - `btc_watched_address.newest_request_at`: the newest `first_requested_at` of the requests of the address
 *   (`btc_address_request`), null while it has none. A request waits exactly while its address was not synced after it, so
 *   an address has a waiting request exactly while it was not synced after this time. The partial index of such rows and
 *   the index that finds the waiting requests of one address come with `1799580240000-WaitingRequestIndexes`.
 *
 * Triggers keep the column, in the transaction of whoever writes, with that writer's own rights:
 *
 * - `watched_address_requested` and `watched_address_requested_again`, on `btc_address_request`: a new request, and one
 *   that expired and starts again, raise the time of its address. Requests are recorded by wallet-api
 *   (`requestWatchedAddresses`, and the removal of an imported seed in src/encrypted-secret/encrypted-secret.store.ts) and
 *   by the job `.gaps` of the sync service, which runs `requestWatchedAddresses` for the `xpub` wallets it extends
 *   (src/sync/bitcoin/wallet-gaps.ts). All of them count as waiting for every account, so a column only one of them wrote
 *   would count fewer and let an account pass that is refused today. Every one of these writers holds the row of the
 *   address when it writes the request, so the trigger waits for no lock the writer does not have, and the order of the
 *   locks stays as it is. No code of the sync service changes: its role may update the whole row already, and wallet-api
 *   gets the update of this one column.
 * - `watched_address_added`, on `btc_watched_address`: a new row starts with the newest request its address has. That is
 *   none, unless the row of an address was deleted while a request of it stayed (the expiry of the sync service deletes a
 *   row nobody asked for recently, and a request written by the removal of an imported seed does not renew the row) and
 *   is watched again.
 *
 * The triggers are in the database, so a container of an earlier image that runs beside the new one keeps the column as
 * well. A sync of an address needs no further write: its `synced_at` alone takes the row out of the partial index.
 *
 * This migration changes the catalog alone and takes its table locks together (`lockTables`). The rows from before are
 * filled in by `1799580240000-WaitingRequestIndexes`, outside the transaction; the triggers are there before it reads the
 * first row, so nothing written meanwhile is missed.
 */
export class WaitingRequestBound1799580180000 implements MigrationInterface {
  name = 'WaitingRequestBound1799580180000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await lockTables(queryRunner, LOCKS);
    await queryRunner.query(`ALTER TABLE "btc_watched_address" ADD COLUMN "newest_request_at" timestamptz NULL`);
    await queryRunner.query(`GRANT UPDATE ("newest_request_at") ON "btc_watched_address" TO "${API_ROLE}"`);
    // Only raised: requests of one address are written one after the other (each writer holds the row), and the time of
    // a request is the start of its transaction, which may be earlier than the one of a request committed before.
    await queryRunner.query(`CREATE FUNCTION "watched_address_requested"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE "btc_watched_address" w SET "newest_request_at" = NEW."first_requested_at"
        WHERE w."blockchain" = NEW."blockchain" AND w."address" = NEW."address"
          AND (w."newest_request_at" IS NULL OR w."newest_request_at" < NEW."first_requested_at");
        RETURN NULL;
      END $$`);
    await queryRunner.query(
      `CREATE TRIGGER "watched_address_requested" AFTER INSERT ON "btc_address_request"
       FOR EACH ROW EXECUTE FUNCTION "watched_address_requested"()`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "watched_address_requested_again" AFTER UPDATE OF "first_requested_at" ON "btc_address_request"
       FOR EACH ROW WHEN (NEW."first_requested_at" > OLD."first_requested_at")
       EXECUTE FUNCTION "watched_address_requested"()`,
    );
    await queryRunner.query(`CREATE FUNCTION "watched_address_added"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW."newest_request_at" := (
          SELECT max(r."first_requested_at") FROM "btc_address_request" r
          WHERE r."blockchain" = NEW."blockchain" AND r."address" = NEW."address");
        RETURN NEW;
      END $$`);
    await queryRunner.query(
      `CREATE TRIGGER "watched_address_added" BEFORE INSERT ON "btc_watched_address"
       FOR EACH ROW EXECUTE FUNCTION "watched_address_added"()`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await lockTables(
      queryRunner,
      LOCKS.map(({ table }) => ({ table, mode: 'ACCESS EXCLUSIVE' as const })),
    );
    await queryRunner.query(`DROP TRIGGER "watched_address_added" ON "btc_watched_address"`);
    await queryRunner.query(`DROP TRIGGER "watched_address_requested_again" ON "btc_address_request"`);
    await queryRunner.query(`DROP TRIGGER "watched_address_requested" ON "btc_address_request"`);
    for (const fn of FUNCTIONS) {
      await queryRunner.query(`DROP FUNCTION "${fn}"()`);
    }
    // The `down` of `1799580240000-WaitingRequestIndexes` did the rest already. Where that migration only did a part of
    // its work and is not recorded, its indexes go here (the one on the column with the column) and the earlier one
    // comes back, under the locks above; one an interrupted build left invalid is built again.
    await queryRunner.query(`ALTER TABLE "btc_watched_address" DROP COLUMN "newest_request_at"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "${REQUESTS_OF_ADDRESS_INDEX.name}"`);
    if (await isInvalidIndex(queryRunner, EARLIER_INDEX.name)) {
      await queryRunner.query(`DROP INDEX "${EARLIER_INDEX.name}"`);
    }
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "${EARLIER_INDEX.name}" ON ${EARLIER_INDEX.on}`);
  }
}
