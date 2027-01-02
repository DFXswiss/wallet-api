import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

/**
 * The payments of the EVM networks (docs/evm-foundation.md, sections 6 and 9). Used only while the wallet family `evm`
 * is on.
 *
 * - `evm_prepared_payment`: what a payment does and the nonce and price it has, written by wallet-api. The sync service
 *   completes it with the estimate: the call, the gas limit, the L1 data fee and the hash the device signs, or the
 *   reason why it cannot be paid. `replaces_id` is the first version of the payment a speed-up or a cancellation
 *   replaces. `max_fee` is the gas price of a legacy transaction, which has no `priority_fee`. An unsubmitted payment
 *   ends at `expires_at`, and is deleted a day later; a submitted one stays as long as the account.
 * - `evm_outgoing_transaction`: the outbox. wallet-api inserts the signed transaction, the sync service sends it and
 *   follows it. `attempts` counts how often it was taken to be sent, for the pause after each. `sends` counts how often
 *   its bytes were about to be handed to a node, before they are, so after a crash, an answer that did not come or one
 *   that came late nobody takes the transaction for one no node has seen. `sending_until` is until when the latest of
 *   these can still be on its way: no other version of the payment goes out before. Two jobs work on the rows, each by
 *   its own time: `next_attempt_at` is when the row has to be handed to a node, the first time or again, and
 *   `next_look_at` when it has to be looked for, or decided once its block has the confirmed depth. Each is null while
 *   its job has nothing to do with the row. `height` is the block it is in. `ended_height` is the block that decided its
 *   end, also for a version another transaction replaced, so a reorg finds everything it has to take back.
 *   `nonce_height` is the height at which the chain counted its nonce as used while no block of ours was known: the
 *   payment is being checked until the transaction that used it is proven. `named_height` is the block of the history
 *   the payment was last made due for, and `ahead_height` a block above the head a node named for it: by these two each
 *   news makes it due at once, and only once. `is_told`: news made it due, and no look has answered them yet; what a look
 *   finds without any is a gap of the events. `ended_at` is when it got its last state.
 * - `evm_address.chain_nonce` and `chain_nonce_height`: the next nonce the chain counted for the address at the newest
 *   block it was read at, whatever used the ones before. The `nonce` beside it stays below it while something of it is not
 *   explained, which the history of the address needs; the payments need what the chain counts.
 * - `evm_chain_head.unlinked_height`: the lowest checkpoint the sync service has not compared with the chain yet, null for
 *   none. After a start it goes on there, so a block a reorg took during a long stop never stays below a payment.
 *
 * Two live versions of one nonce of an address cannot have the same number, whichever accounts they belong to. A
 * rejected transaction was never on the chain, so the same bytes can be queued again by another payment.
 *
 * The sync service can write only what it finds out. Each change of a state or of a block, the beginning and the end of a
 * check (`nonce_height`), and a payment that is ended before its time, tells the account with the live event `chain`, in
 * the transaction of the write; what is only noted (attempts, times) tells nobody. A change of the outbox tells every
 * account with its address, as the account data of `1799541600000-EvmAccounts` does: what an account is told of its own
 * payment follows from the payments of that address in other accounts too (the same transaction under another
 * `prepareId`, a version that got into a block).
 */
export const EVM_PAYMENT_TABLES = ['evm_prepared_payment', 'evm_outgoing_transaction'] as const;
export const EVM_PAYMENT_FUNCTION = 'evm_payment_changed';

const CALL = `EXECUTE FUNCTION "${EVM_PAYMENT_FUNCTION}"()`;
const distinct = (column: string) => `OLD."${column}" IS DISTINCT FROM NEW."${column}"`;

export const EVM_PAYMENT_TRIGGERS: readonly { name: string; sql: string }[] = [
  {
    name: 'evm_payment_estimated',
    sql: `AFTER UPDATE OF "state" ON "evm_prepared_payment" FOR EACH ROW WHEN (${distinct('state')}) ${CALL}`,
  },
  {
    name: 'evm_payment_expired',
    sql: `AFTER UPDATE OF "expires_at" ON "evm_prepared_payment" FOR EACH ROW WHEN (${distinct('expires_at')}) ${CALL}`,
  },
  { name: 'evm_payment_queued', sql: `AFTER INSERT ON "evm_outgoing_transaction" FOR EACH ROW ${CALL}` },
  {
    name: 'evm_payment_followed',
    sql: `AFTER UPDATE OF "status", "height", "nonce_height" ON "evm_outgoing_transaction" FOR EACH ROW
      WHEN (${distinct('status')} OR ${distinct('height')}
        OR (OLD."nonce_height" IS NULL) <> (NEW."nonce_height" IS NULL)) ${CALL}`,
  },
];

const ADDRESS = '^0x[0-9a-f]{40}$';
const HASH = '^0x[0-9a-f]{64}$';
const DATA = '^0x([0-9a-f]{2})*$';

const hex = (column: string, pattern: string, rule = 'NOT NULL') =>
  `"${column}" text ${rule} CHECK ("${column}" ~ '${pattern}')`;
const wei = (column: string, rule = 'NOT NULL') => `"${column}" numeric(78,0) ${rule} CHECK ("${column}" >= 0)`;
const SHARED = `"wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "network_id" text NOT NULL CHECK ("network_id" ~ '^[A-Za-z0-9]{1,64}$'),
      ${hex('from', ADDRESS)},
      "action" text NOT NULL CHECK ("action" IN ('transfer')),
      "nonce" bigint NOT NULL CHECK ("nonce" >= 0),
      "version" integer NOT NULL CHECK ("version" BETWEEN 0 AND 24)`;
const LIVE = `"status" IN ('queued', 'broadcast')`;

export class EvmPayments1799580060000 implements MigrationInterface {
  name = 'EvmPayments1799580060000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "evm_prepared_payment" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      ${SHARED},
      "params" jsonb NOT NULL,
      "kind" text NOT NULL CHECK ("kind" IN ('payment', 'speedUp', 'cancel')),
      "replaces_id" uuid REFERENCES "evm_prepared_payment" ("id") ON DELETE CASCADE,
      "type" text NOT NULL CHECK ("type" IN ('eip1559', 'legacy')),
      ${wei('max_fee')},
      ${wei('priority_fee', 'NULL')},
      "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
      "expires_at" timestamptz NOT NULL,
      "submitted_at" timestamptz,
      "state" text NOT NULL DEFAULT 'estimating' CHECK ("state" IN ('estimating', 'prepared', 'refused')),
      "refusal" jsonb,
      "result" jsonb,
      ${hex('call_to', ADDRESS, 'NULL')},
      ${wei('call_value', 'NULL')},
      ${hex('call_data', DATA, 'NULL')},
      ${wei('gas_limit', 'NULL')},
      ${wei('l1_fee', 'NULL')},
      ${hex('signing_hash', HASH, 'NULL')},
      CONSTRAINT "CHK_evm_prepared_payment_kind" CHECK (
        ("kind" = 'payment') = ("replaces_id" IS NULL) AND ("kind" = 'payment') = ("version" = 0)
      ),
      CONSTRAINT "CHK_evm_prepared_payment_price" CHECK (("type" = 'legacy') = ("priority_fee" IS NULL)),
      CONSTRAINT "CHK_evm_prepared_payment_refusal" CHECK (("state" = 'refused') = ("refusal" IS NOT NULL)),
      CONSTRAINT "CHK_evm_prepared_payment_call" CHECK (
        "state" <> 'prepared' OR num_nulls("result", "call_to", "call_value", "call_data", "gas_limit", "l1_fee",
          "signing_hash") = 0
      ),
      CONSTRAINT "CHK_evm_prepared_payment_submitted" CHECK ("submitted_at" IS NULL OR "state" = 'prepared')
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_prepared_payment_account" ON "evm_prepared_payment" ("wallet_account_id", "network_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_prepared_payment_replaces" ON "evm_prepared_payment" ("replaces_id")
       WHERE "replaces_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_prepared_payment_expires" ON "evm_prepared_payment" ("expires_at")
       WHERE "submitted_at" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_prepared_payment_estimating" ON "evm_prepared_payment" ("created_at")
       WHERE "state" = 'estimating'`,
    );
    await queryRunner.query(`CREATE TABLE "evm_outgoing_transaction" (
      "id" bigserial PRIMARY KEY,
      "prepare_id" uuid NOT NULL UNIQUE REFERENCES "evm_prepared_payment" ("id") ON DELETE CASCADE,
      ${SHARED},
      ${hex('hash', HASH)},
      ${hex('raw', DATA)},
      "result" jsonb NOT NULL,
      ${hex('call_to', ADDRESS)},
      ${wei('call_value')},
      ${wei('fee_ceiling')},
      "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
      "status" text NOT NULL DEFAULT 'queued'
        CHECK ("status" IN ('queued', 'broadcast', 'confirmed', 'rejected', 'reverted', 'replaced')),
      "attempts" integer NOT NULL DEFAULT 0 CHECK ("attempts" >= 0),
      "sends" integer NOT NULL DEFAULT 0 CHECK ("sends" >= 0),
      "sending_until" timestamptz,
      "next_attempt_at" timestamptz DEFAULT clock_timestamp(),
      "next_look_at" timestamptz,
      "last_error" text,
      "broadcast_at" timestamptz,
      "height" bigint CHECK ("height" >= 0),
      "ended_height" bigint CHECK ("ended_height" >= 0),
      "nonce_height" bigint CHECK ("nonce_height" >= 0),
      "named_height" bigint CHECK ("named_height" >= 0),
      "ahead_height" bigint CHECK ("ahead_height" >= 0),
      "is_told" boolean NOT NULL DEFAULT false,
      "ended_at" timestamptz,
      "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT "CHK_evm_outgoing_transaction_ended" CHECK (("ended_at" IS NULL) = (${LIVE}))
    )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_evm_outgoing_transaction_hash" ON "evm_outgoing_transaction" ("network_id", "hash")
       WHERE "status" <> 'rejected'`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_evm_outgoing_transaction_version"
       ON "evm_outgoing_transaction" ("network_id", "from", "nonce", "version") WHERE ${LIVE}`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_outgoing_transaction_nonce" ON "evm_outgoing_transaction" ("network_id", "from", "nonce")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_outgoing_transaction_due" ON "evm_outgoing_transaction" ("network_id", "next_attempt_at")
       WHERE "next_attempt_at" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_outgoing_transaction_look" ON "evm_outgoing_transaction" ("network_id", "next_look_at")
       WHERE "next_look_at" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_outgoing_transaction_height" ON "evm_outgoing_transaction" ("network_id", "height")
       WHERE "height" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_outgoing_transaction_ended" ON "evm_outgoing_transaction" ("network_id", "ended_height")
       WHERE "ended_height" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_outgoing_transaction_account"
       ON "evm_outgoing_transaction" ("wallet_account_id", "network_id", "created_at")`,
    );
    await queryRunner.query(`ALTER TABLE "evm_address"
      ADD COLUMN "chain_nonce" bigint CHECK ("chain_nonce" >= 0),
      ADD COLUMN "chain_nonce_height" bigint CHECK ("chain_nonce_height" >= 0)`);
    await queryRunner.query(
      `ALTER TABLE "evm_chain_head" ADD COLUMN "unlinked_height" bigint CHECK ("unlinked_height" >= 0)`,
    );

    await queryRunner.query(`CREATE FUNCTION "${EVM_PAYMENT_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql
      SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', told."account"::text || ':chain') FROM (
          SELECT NEW."wallet_account_id" AS "account"
          UNION
          SELECT a."wallet_account_id" FROM public."evm_account_address" a
          WHERE TG_TABLE_NAME = 'evm_outgoing_transaction' AND a."address" = NEW."from"
        ) told;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${EVM_PAYMENT_FUNCTION}"() FROM PUBLIC`);
    for (const { name, sql } of EVM_PAYMENT_TRIGGERS) {
      await queryRunner.query(`CREATE TRIGGER "${name}" ${sql}`);
    }

    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "evm_prepared_payment" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT UPDATE ("expires_at", "submitted_at") ON "evm_prepared_payment" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT ON "evm_outgoing_transaction" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT USAGE ON SEQUENCE "evm_outgoing_transaction_id_seq" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT ON "evm_prepared_payment", "evm_outgoing_transaction" TO "${SYNC_ROLE}"`);
    await queryRunner.query(`GRANT UPDATE ("state", "refusal", "result", "call_to", "call_value", "call_data",
      "gas_limit", "l1_fee", "signing_hash") ON "evm_prepared_payment" TO "${SYNC_ROLE}"`);
    await queryRunner.query(`GRANT UPDATE ("status", "attempts", "sends", "sending_until", "next_attempt_at",
      "next_look_at", "last_error", "broadcast_at", "height", "ended_height", "nonce_height", "named_height",
      "ahead_height", "is_told", "ended_at", "updated_at")
      ON "evm_outgoing_transaction" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "evm_outgoing_transaction", "evm_prepared_payment"`);
    await queryRunner.query(`DROP FUNCTION "${EVM_PAYMENT_FUNCTION}"()`);
    await queryRunner.query(`ALTER TABLE "evm_address" DROP COLUMN "chain_nonce", DROP COLUMN "chain_nonce_height"`);
    await queryRunner.query(`ALTER TABLE "evm_chain_head" DROP COLUMN "unlinked_height"`);
  }
}
