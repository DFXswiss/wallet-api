import { MigrationInterface, QueryRunner } from 'typeorm';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/**
 * What the open app has to be told of an EVM network beyond the changes of an address (README.md, "EVM networks";
 * docs/evm-foundation.md, sections 7 and 12). Both send `NOTIFY wallet_account_changed, '<account id>:chain'` in the
 * transaction of the write, as the triggers of `1799541600000-EvmAccounts` do.
 *
 * - **A new block and new fees.** `confirmations` grow with every head, and `GET fees` answers `evm_fee`. A head with
 *   another block and fees with another value tell each account whose wallet is open and whose address the network has.
 *   An account counts as open for `OPEN_MINUTES` after `last_requested_at`, which an open event stream renews every
 *   minute; for the others nothing is sent, because nobody would receive it. The index finds the open ones.
 * - **The end of a comparison.** `evm_address.asked_height` is the newest stored block when a request of the user was
 *   taken up. `comparing` is true until the address is compared up to that block, nothing the request made due is left,
 *   and the history job has loaded the blocks a read left to it: `history_from` is where such a load ends, and null
 *   during the first history, which can take long and of which `complete` tells. What a read since the request asked for
 *   and did not get does not hold it open: a token that does not answer, or a payment the nonce counts and the index
 *   does not have yet. The sync service goes on asking for them, and `complete` stays false. Its end tells the accounts
 *   of the address, also when nothing changed: the app shows the progress until then.
 */
export const OPEN_MINUTES = 15;

export const EVM_HEADS_FUNCTION = 'evm_network_changed';

const distinct = (columns: readonly string[]) =>
  columns.map((column) => `OLD."${column}" IS DISTINCT FROM NEW."${column}"`).join(' OR ');

/**
 * The index was asked since the request, lacks a payment the nonce counts, and is asked again after a pause: such a read
 * leaves the history open, counts as incomplete and keeps `nonce_height` behind. A token that did not answer counts as
 * incomplete too, but leaves `nonce_height` at the block of the read, so the look at the end of a load is still waited
 * for. A new request is newer than that read and runs again.
 */
const ASKED_IN_VAIN = `coalesce("history_done_at" IS NULL AND "incomplete_reads" > 0
            AND "nonce_height" < "synced_height" AND "synced_at" >= "asked_at", false)`;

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
    // A request can be taken up and answered by one write, when the newest block was compared already.
    name: 'evm_address_compared',
    table: 'evm_address',
    sql: `AFTER UPDATE OF "asked_at", "synced_height", "synced_at", "index_due", "due_at", "incomplete_reads",
        "history_done_at", "history_from"
      ON "evm_address" FOR EACH ROW WHEN ((OLD."comparing" OR ${distinct(['asked_at'])}) AND NOT NEW."comparing")
      EXECUTE FUNCTION "evm_live_row_changed"()`,
  },
];

export class EvmLiveHeads1799557300000 implements MigrationInterface {
  name = 'EvmLiveHeads1799557300000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "evm_address"
      ADD COLUMN "asked_height" bigint CHECK ("asked_height" >= 0),
      ADD COLUMN "comparing" boolean NOT NULL GENERATED ALWAYS AS (
        "asked_height" IS NOT NULL
        AND (coalesce("synced_height" < "asked_height", true)
          OR ("index_due" AND "due_at" IS NOT NULL AND NOT ${ASKED_IN_VAIN})
          OR ("history_done_at" IS NULL AND "history_from" IS NOT NULL))
      ) STORED`);
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_account_address_requested" ON "evm_account_address" ("last_requested_at")`,
    );
    await queryRunner.query(`CREATE FUNCTION "${EVM_HEADS_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', a."wallet_account_id"::text || ':chain')
        FROM "evm_account_address" a
        WHERE a."last_requested_at" > now() - interval '${OPEN_MINUTES} minutes' AND EXISTS (
          SELECT 1 FROM "evm_address" e WHERE e."network_id" = NEW."network_id" AND e."address" = a."address"
        );
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${EVM_HEADS_FUNCTION}"() FROM PUBLIC`);
    for (const { name, sql } of EVM_HEADS_TRIGGERS) {
      await queryRunner.query(`CREATE TRIGGER "${name}" ${sql}`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const { name, table } of EVM_HEADS_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER "${name}" ON "${table}"`);
    }
    await queryRunner.query(`DROP FUNCTION "${EVM_HEADS_FUNCTION}"()`);
    await queryRunner.query(`DROP INDEX "IDX_evm_account_address_requested"`);
    await queryRunner.query(`ALTER TABLE "evm_address" DROP COLUMN "comparing", DROP COLUMN "asked_height"`);
  }
}
