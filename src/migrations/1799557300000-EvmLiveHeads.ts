import { MigrationInterface, QueryRunner } from 'typeorm';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/**
 * What the open app has to be told of an EVM network beyond the changes of an address (README.md, "EVM networks";
 * docs/evm-foundation.md, sections 7 and 12). Both send their `NOTIFY wallet_account_changed` in the transaction of the
 * write, as the triggers of `1799541600000-EvmAccounts` do.
 *
 * - **A new block and new fees.** `confirmations` grow with every head, and `GET fees` answers `evm_fee` to every
 *   account, also one without an EVM address. A head with another block and fees with another value send
 *   `*:evmHead` once: they are the same for every account, so the write reads no table and its cost does not grow with
 *   the open wallets. A kind of its own, because `chain` lets a client and the service read the Bitcoin chain data of
 *   the account as well.
 * - **The end of a comparison.** `evm_address.asked_height` is the head that answers the newest request of the user,
 *   and `evm_chain_head.checked_at` the time after which the provider was last asked for its newest block: a request is
 *   taken up only once that is later than the request, so it is never compared with a head from before it. `comparing`
 *   is true until the address is compared up to `asked_height`, nothing the request made due is left, and the history
 *   job has loaded the blocks a read left to it: `history_from` is where such a load ends, and null during the first
 *   history, which can take long and of which `complete` tells. What the comparison asked for and did not get does not
 *   hold it open: a token that does not answer, or a payment the nonce counts and the index does not have yet. The sync
 *   service goes on asking for them, and `complete` stays false. Its end tells the accounts of the address, also when
 *   nothing changed: the app shows the progress until then.
 * - **The end of a reorg.** A reorg sets `synced_height` back below the block of a balance, and the account is not
 *   complete until that balance is read again. The new block often has the same balances, a write no other trigger
 *   tells, so an app that read in between would go on showing an incomplete history. `taken_back` is true while a
 *   balance is of a block above `synced_height`; the database sets it itself, so it also holds for the writes of a sync
 *   service that does not know the column, and the migration sets it for a reorg that is not read again yet when it
 *   runs. The write that ends it tells the accounts when nothing else keeps the
 *   history from being complete. While the history is open or a token did not answer, the end of
 *   that tells them (`evm_live_address_update`).
 * - **The look at the index.** `index_asked_at` is when the provider's transfer index last answered for the address.
 *   A request whose look would come within `INDEX_SECONDS` of it is compared with the chain at once, and its look
 *   waits until that time is over (`EvmAccountStore.due`); the comparison lasts until then.
 *
 * Every new column is null-able, generated or has a default, so a sync service from before this migration goes on
 * writing its rows.
 */
export const EVM_HEADS_FUNCTION = 'evm_network_changed';
export const EVM_TAKEN_BACK_FUNCTION = 'evm_address_taken_back';

const distinct = (columns: readonly string[]) =>
  columns.map((column) => `OLD."${column}" IS DISTINCT FROM NEW."${column}"`).join(' OR ');

/**
 * The index has answered since the request, lacks a payment the nonce counts, and is asked again after a pause: such a
 * read leaves the history open, counts as incomplete and keeps `nonce_height` behind. A token that did not answer counts
 * as incomplete too, but leaves `nonce_height` at the block of the read, so the look at the end of a load is still
 * waited for. `index_answered` is false from the moment a request is taken up until a read of it had the answer of the
 * index: one that stored the balances without it, as when the budget had ended, is not in vain yet.
 */
const ASKED_IN_VAIN = `coalesce("index_answered" AND "history_done_at" IS NULL AND "incomplete_reads" > 0
            AND "nonce_height" < "synced_height", false)`;

const FEES = ['base_fee', 'priority_slow', 'priority_normal', 'priority_fast', 'transfer_l1_fee'];
const HEADS_CALL = `FOR EACH ROW EXECUTE FUNCTION "${EVM_HEADS_FUNCTION}"()`;

export const EVM_HEADS_TRIGGERS: readonly { name: string; table: string; sql: string }[] = [
  { name: 'evm_head_insert', table: 'evm_chain_head', sql: `AFTER INSERT ON "evm_chain_head" ${HEADS_CALL}` },
  {
    // The same block again only confirms it.
    name: 'evm_head_update',
    table: 'evm_chain_head',
    sql: `AFTER UPDATE ON "evm_chain_head" FOR EACH ROW WHEN (${distinct(['height', 'hash'])})
      EXECUTE FUNCTION "${EVM_HEADS_FUNCTION}"()`,
  },
  { name: 'evm_fee_insert', table: 'evm_fee', sql: `AFTER INSERT ON "evm_fee" ${HEADS_CALL}` },
  {
    name: 'evm_fee_update',
    table: 'evm_fee',
    sql: `AFTER UPDATE ON "evm_fee" FOR EACH ROW WHEN (${distinct(FEES)})
      EXECUTE FUNCTION "${EVM_HEADS_FUNCTION}"()`,
  },
  {
    // Taking a request up always makes `comparing` true: there is something to read, or a newer block to compare with.
    name: 'evm_address_compared',
    table: 'evm_address',
    sql: `AFTER UPDATE OF "synced_height", "nonce_height", "index_due", "index_answered", "due_at", "incomplete_reads",
        "history_done_at", "history_from"
      ON "evm_address" FOR EACH ROW WHEN (OLD."comparing" AND NOT NEW."comparing")
      EXECUTE FUNCTION "evm_live_row_changed"()`,
  },
  {
    // Only a reorg sets the height back, so the write that every address gets after each head looks at no balance.
    name: 'evm_address_take_back',
    table: 'evm_address',
    sql: `BEFORE UPDATE OF "synced_height" ON "evm_address" FOR EACH ROW
      WHEN (NEW."synced_height" < OLD."synced_height" OR OLD."taken_back")
      EXECUTE FUNCTION "${EVM_TAKEN_BACK_FUNCTION}"()`,
  },
  {
    name: 'evm_address_read_again',
    table: 'evm_address',
    sql: `AFTER UPDATE OF "synced_height" ON "evm_address" FOR EACH ROW
      WHEN (OLD."taken_back" AND NOT NEW."taken_back" AND NEW."history_done_at" IS NOT NULL
        AND NEW."incomplete_reads" = 0)
      EXECUTE FUNCTION "evm_live_row_changed"()`,
  },
];

export class EvmLiveHeads1799557300000 implements MigrationInterface {
  name = 'EvmLiveHeads1799557300000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "evm_chain_head" ADD COLUMN "checked_at" timestamptz`);
    await queryRunner.query(`ALTER TABLE "evm_address"
      ADD COLUMN "asked_height" bigint CHECK ("asked_height" >= 0),
      ADD COLUMN "index_answered" boolean NOT NULL DEFAULT false,
      ADD COLUMN "index_asked_at" timestamptz,
      ADD COLUMN "taken_back" boolean NOT NULL DEFAULT false,
      ADD COLUMN "comparing" boolean NOT NULL GENERATED ALWAYS AS (
        "asked_height" IS NOT NULL
        AND (coalesce("synced_height" < "asked_height", true)
          OR ("index_due" AND "due_at" IS NOT NULL AND NOT ${ASKED_IN_VAIN})
          OR ("history_done_at" IS NULL AND "history_from" IS NOT NULL))
      ) STORED`);
    // A reorg from before this migration whose balances are not read again yet: the flag is as the trigger below would
    // have set it, so the read that ends it tells the accounts. Before the triggers, so it sends nothing by itself.
    await queryRunner.query(`UPDATE "evm_address" e SET "taken_back" = true WHERE EXISTS (
      SELECT 1 FROM "evm_balance" b
      WHERE b."network_id" = e."network_id" AND b."address" = e."address" AND b."height" > e."synced_height"
    )`);
    await queryRunner.query(`CREATE FUNCTION "${EVM_HEADS_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', '*:evmHead');
        RETURN NULL;
      END
    $$`);
    // A snapshot writes its balances before the height, so at that write they are those of the new block already.
    await queryRunner.query(`CREATE FUNCTION "${EVM_TAKEN_BACK_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW."taken_back" := EXISTS (
          SELECT 1 FROM "evm_balance" b
          WHERE b."network_id" = NEW."network_id" AND b."address" = NEW."address" AND b."height" > NEW."synced_height"
        );
        RETURN NEW;
      END
    $$`);
    for (const name of [EVM_HEADS_FUNCTION, EVM_TAKEN_BACK_FUNCTION]) {
      await queryRunner.query(`REVOKE ALL ON FUNCTION "${name}"() FROM PUBLIC`);
    }
    for (const { name, sql } of EVM_HEADS_TRIGGERS) {
      await queryRunner.query(`CREATE TRIGGER "${name}" ${sql}`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const { name, table } of EVM_HEADS_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${name}" ON "${table}"`);
    }
    await queryRunner.query(`DROP FUNCTION "${EVM_HEADS_FUNCTION}"(), "${EVM_TAKEN_BACK_FUNCTION}"()`);
    await queryRunner.query(`ALTER TABLE "evm_address" DROP COLUMN "comparing", DROP COLUMN "taken_back",
      DROP COLUMN "index_asked_at", DROP COLUMN "index_answered", DROP COLUMN "asked_height"`);
    await queryRunner.query(`ALTER TABLE "evm_chain_head" DROP COLUMN "checked_at"`);
  }
}
