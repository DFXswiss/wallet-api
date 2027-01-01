import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** `PREPARE_EXPIRES_AT` (src/bitcoin/bitcoin-limits.ts) as this migration writes it: the end of a live prepared payment. */
const NO_END = '9999-12-31T23:59:59.999Z';

/** `BELOW_NODE_MINIMUM` (src/bitcoin/fee-estimates.ts) as this migration writes it into the trigger condition. */
export const REFUSED_FOR_FEE = 'min relay fee not met|mempool min fee not met';

const refusedForFee = (row: 'OLD' | 'NEW') => `COALESCE(${row}."last_error" ~* '${REFUSED_FOR_FEE}', false)`;

/** The condition of the trigger of LiveAccountEvents1799210000000, and what this migration adds to it. */
const STATUS_CHANGED =
  'OLD."status" IS DISTINCT FROM NEW."status" OR OLD."block_height" IS DISTINCT FROM NEW."block_height"';
const COINS_CHANGED = `${refusedForFee('OLD')} <> ${refusedForFee('NEW')}`;

/**
 * `CREATE OR REPLACE` in one statement: it waits for the writers of the outbox but never for its readers, which may hold
 * it while they wait for the prepared payments this migration has locked.
 */
const outgoingTrigger = (when: string) =>
  `CREATE OR REPLACE TRIGGER "live_outgoing_update" AFTER UPDATE ON "btc_outgoing_transaction" ` +
  `FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION "live_account_row_changed"('chain')`;

/**
 * A prepared payment has no time limit (docs/payment-lifecycle.md). `bitcoin_prepared_payment.expires_at` is only the
 * end marker: a live row holds a fixed instant in the far future, an ended one the time of its end. The new column
 * `end_reason` names why an unsubmitted payment ended; it is null for a live row, and for one that ended without a
 * recorded cause. The unsubmitted payments that are live when the migration runs lose their end time, but for those the
 * provider of OpenCryptoPay broadcasts (`handover_until`, migration OpenCryptoPay1799552160000): they end with its quote.
 *
 * A payment that ended stays ended: opening it again would accept a signed submit after its client was told that nothing
 * was sent. API containers of the image before may still serve requests while this runs, and `now()` is the start of the
 * transaction of all pending migrations. So the statement comes after the first `ALTER TABLE`, whose lock keeps every
 * other transaction off the table until the commit, and reads `clock_timestamp()`: a release committed before the lock
 * lies in its past, and one that waits for the lock ends the row after this migration. A payment such a container
 * prepares later keeps its 10 minutes: it is live until then for both images, and ended afterwards.
 *
 * The partial index on (`wallet_account_id`, `expires_at`) finds the live payments of an account without reading its
 * submitted and ended ones: a live row's `expires_at` lies after every other one, and an account has at most 20 live
 * ones. Every prepare reads them (what it ends, the cap, the reserved coins).
 *
 * The index on (`blockchain`, `txid`, `submitted_at`, `wallet_account_id`, `id`) finds the other prepared payments of the
 * same transaction: before a payment is answered as ended or unknown, released or deleted, they say whether that
 * transaction was paid through one of them. The submitted ones, and the unsubmitted ones of an account, are a range of
 * their own, so neither is found by reading the others.
 *
 * `btc_relay_fee_request` holds the questions of wallet-api for the lowest fee rate the node relays, one per check or
 * submit of a prepared payment, each named by its `NOTIFY btc_relay_fee_request`. The sync service takes them, reads the
 * rate from the node (Electrum `blockchain.relayfee`), and stores it in `btc_relay_fee`, one row per blockchain: `rate`
 * in sat/vB, null when the node gives none, and `answered`, the newest question it answers. So wallet-api knows a rate
 * that was read for its own question from an older one without comparing two clocks. wallet-api writes the questions and
 * reads the answer, the sync service takes the questions and writes the answer.
 *
 * The trigger `live_outgoing_update` also sends the event `chain` when the refusal of a payment for its fee begins or
 * ends: that frees or reserves its coins (`inFlightSql`, src/bitcoin/in-flight.ts) without a change of `status` or
 * `block_height`, so an open wallet would not learn of it. Another attempt with the same answer, or another error, sends
 * nothing. What the chain sync learns of the payment (mempool, block, dropped) comes with the event of its addresses.
 *
 * `btc_address_wake` holds one mark per `NOTIFY btc_address_request`, written in its transaction and named by its payload
 * (`requestWatchedAddresses`). The address job of the sync service takes the marks with every run and logs the ones whose
 * notification it never got (CONTRIBUTING.md, hard rule on events, point 6). A mark is a number and a blockchain: it
 * names no account and no address. wallet-api only adds marks, the sync service only takes them away.
 *
 * A rollback of the wallet-api image needs `down()`, or its statement that times the live payments: the service before
 * this migration would otherwise keep their coins reserved and count them toward its cap for good (docs/sync-service.md,
 * "Rollback condition"). The sync service runs with and without the three tables.
 */
export class PreparedPaymentNoTimeLimit1799562480000 implements MigrationInterface {
  name = 'PreparedPaymentNoTimeLimit1799562480000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "bitcoin_prepared_payment" ADD COLUMN "end_reason" text NULL ` +
        `CONSTRAINT "CHK_bitcoin_prepared_payment_end_reason" ` +
        `CHECK ("end_reason" IN ('released', 'superseded', 'inputsSpent', 'feeTooLow'))`,
    );
    // Under the lock of the statement above, by the clock and not by `now()` (see above).
    await queryRunner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = '${NO_END}' ` +
        `WHERE "submitted_at" IS NULL AND "expires_at" > clock_timestamp() AND "handover_until" IS NULL`,
    );
    await queryRunner.query(
      'CREATE INDEX "IDX_bitcoin_prepared_payment_unsubmitted_account" ON "bitcoin_prepared_payment" ' +
        '("wallet_account_id", "expires_at") WHERE "submitted_at" IS NULL',
    );
    await queryRunner.query(
      'CREATE INDEX "IDX_bitcoin_prepared_payment_txid" ON "bitcoin_prepared_payment" ' +
        '("blockchain", "txid", "submitted_at", "wallet_account_id", "id")',
    );
    await queryRunner.query(outgoingTrigger(`${STATUS_CHANGED} OR ${COINS_CHANGED}`));
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    const numbered = '("id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, "blockchain" text NOT NULL)';
    await queryRunner.query(`CREATE TABLE "btc_address_wake" ${numbered}`);
    await queryRunner.query(`CREATE TABLE "btc_relay_fee_request" ${numbered}`);
    for (const table of ['btc_address_wake', 'btc_relay_fee_request']) {
      await queryRunner.query(`GRANT SELECT, INSERT ("blockchain") ON "${table}" TO "${API_ROLE}"`);
      await queryRunner.query(`GRANT SELECT, DELETE ON "${table}" TO "${SYNC_ROLE}"`);
    }
    await queryRunner.query(
      `CREATE TABLE "btc_relay_fee" ("blockchain" text PRIMARY KEY, "rate" double precision NULL ` +
        `CONSTRAINT "CHK_btc_relay_fee_rate" CHECK ("rate" > 0), "answered" bigint NOT NULL)`,
    );
    await queryRunner.query(`GRANT SELECT ON "btc_relay_fee" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "btc_relay_fee" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_bitcoin_prepared_payment_unsubmitted_account"`);
    await queryRunner.query(`DROP INDEX "IDX_bitcoin_prepared_payment_txid"`);
    // The service before this migration ends a prepared payment by its time only: a live one gets its 10 minutes. An
    // ended one holds the time of its end, never NO_END, so it stays ended (the lock of `DROP INDEX` covers the table).
    await queryRunner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = clock_timestamp() + interval '10 minutes' ` +
        `WHERE "submitted_at" IS NULL AND "expires_at" = '${NO_END}'`,
    );
    await queryRunner.query(`ALTER TABLE "bitcoin_prepared_payment" DROP COLUMN "end_reason"`);
    await queryRunner.query(outgoingTrigger(STATUS_CHANGED));
    await queryRunner.query(`DROP TABLE "btc_address_wake", "btc_relay_fee_request", "btc_relay_fee"`);
  }
}
