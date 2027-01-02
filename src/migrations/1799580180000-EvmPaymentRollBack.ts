import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

export const EVM_ROLL_BACK_TABLE = 'evm_payment_roll_back';
export const EVM_ROLL_BACK_FUNCTION = 'evm_payment_roll_back_marked';

/**
 * The payments of the EVM networks a reorg has to take back (docs/evm-foundation.md, section 9, "A reorg of many
 * payments"). Used only while the wallet family `evm` is on.
 *
 * One row per payment, which is a nonce of an address on a network. `fork_height` is the highest block that is still
 * valid: what the versions of the payment say of a block above it does not count anymore, and from this row on every
 * reader goes by that. The sync service inserts the row right before it stores the head of the reorg, and deletes it in
 * the transaction that writes the versions. So nobody waits for all payments, and a stop in between loses none.
 *
 * The insert tells the accounts of the payment with the live event `chain`, as a change of the versions does, when it
 * takes something back that they were told: a block, an end or a check. An older fork than the one that is noted tells
 * them again.
 */
export class EvmPaymentRollBack1799580180000 implements MigrationInterface {
  name = 'EvmPaymentRollBack1799580180000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "${EVM_ROLL_BACK_TABLE}" (
      "network_id" text NOT NULL CHECK ("network_id" ~ '^[A-Za-z0-9]{1,64}$'),
      "from" text NOT NULL CHECK ("from" ~ '^0x[0-9a-f]{40}$'),
      "nonce" bigint NOT NULL CHECK ("nonce" >= 0),
      "fork_height" bigint NOT NULL CHECK ("fork_height" >= 0),
      PRIMARY KEY ("network_id", "from", "nonce")
    )`);
    await queryRunner.query(`CREATE FUNCTION "${EVM_ROLL_BACK_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql
      SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM public."evm_outgoing_transaction" o
          WHERE o."network_id" = NEW."network_id" AND o."from" = NEW."from" AND o."nonce" = NEW."nonce"
            AND o."status" <> 'rejected'
            AND (o."height" > NEW."fork_height" OR o."ended_height" > NEW."fork_height" OR o."nonce_height" > NEW."fork_height")
        ) THEN
          PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', told."account"::text || ':chain') FROM (
            SELECT o."wallet_account_id" AS "account" FROM public."evm_outgoing_transaction" o
            WHERE o."network_id" = NEW."network_id" AND o."from" = NEW."from" AND o."nonce" = NEW."nonce"
            UNION
            SELECT a."wallet_account_id" FROM public."evm_account_address" a WHERE a."address" = NEW."from"
          ) told;
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${EVM_ROLL_BACK_FUNCTION}"() FROM PUBLIC`);
    await queryRunner.query(
      `CREATE TRIGGER "evm_payment_roll_back_marked" AFTER INSERT OR UPDATE OF "fork_height" ON "${EVM_ROLL_BACK_TABLE}"
       FOR EACH ROW EXECUTE FUNCTION "${EVM_ROLL_BACK_FUNCTION}"()`,
    );
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`GRANT SELECT ON "${EVM_ROLL_BACK_TABLE}" TO "${API_ROLE}"`);
    await queryRunner.query(
      `GRANT SELECT, INSERT, DELETE, UPDATE ("fork_height") ON "${EVM_ROLL_BACK_TABLE}" TO "${SYNC_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "${EVM_ROLL_BACK_TABLE}"`);
    await queryRunner.query(`DROP FUNCTION "${EVM_ROLL_BACK_FUNCTION}"()`);
  }
}
