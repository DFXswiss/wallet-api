import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

export const OPEN_CRYPTO_PAY_TABLE = 'open_crypto_pay_payment';
/** Wakes the sync service: a new payment, or a way of paying the user chose; the payload is the payment. */
export const OPEN_CRYPTO_PAY_CHANNEL = 'open_crypto_pay';
/** The longest link the table holds: the longest target of an LNURL lookup. */
export const OPEN_CRYPTO_PAY_MAX_LINK = 2048;
export const OPEN_CRYPTO_PAY_API_INSERT = ['wallet_account_id', 'link', 'seen'] as const;
export const OPEN_CRYPTO_PAY_API_UPDATE = ['selected_method', 'selected_at', 'lookup_id', 'updated_at'] as const;
export const OPEN_CRYPTO_PAY_SYNC_UPDATE = [
  'offer_status',
  'offer_error',
  'offer',
  'resolved_at',
  'activation_method',
  'activation_error',
  'activation',
  'activated_at',
  'updated_at',
] as const;

const BITCOIN_TABLES = ['bitcoin_prepared_payment', 'btc_outgoing_transaction'];

const quoted = (columns: readonly string[]) => columns.map((column) => `"${column}"`).join(', ');

/**
 * OpenCryptoPay payments (feature `openCryptoPay`, README.md "OpenCryptoPay").
 *
 * `open_crypto_pay_payment` is one look at a link and the way of paying the user chose:
 *
 * - The endpoints write `link`, `seen` (what the user saw before a renewal), and the choice (`selected_method`,
 *   `selected_at`, and `lookup_id`, the LNURL lookup that gets the invoice of Lightning; it stays when another way is
 *   chosen, as its Spark send can still be signed).
 * - The sync service writes the offer it read from the link (`offer_status`, `offer_error`, `offer`, `resolved_at`) and,
 *   for a way the provider has to activate, the address and amount (`activation`) or the failure (`activation_error`) of
 *   the way `activation_method`. An activation counts only while it is the one of `selected_method`.
 *
 * `bitcoin_prepared_payment` and `btc_outgoing_transaction` get:
 *
 * - `open_crypto_pay_id`: the payment they pay, or whose coins they take back.
 * - `handover_until`: set for the transaction the provider broadcasts, the time until which it may be handed over. The
 *   broadcaster never sends such a row. Null for every other transaction, also for the one that takes the coins back.
 * - `handover_sent_at` (outbox): when the transaction was last handed over; written before the request, so null means
 *   that the provider never had it.
 *
 * `lnurl_lookup` gets `seen_payment_id`: the provider's payment the user was offered; the lookup takes no invoice of
 * another one. Null for a lookup of no OpenCryptoPay payment.
 *
 * Every check allows null explicitly. The purge of old payments leaves the Bitcoin rows in place (ON DELETE SET NULL).
 */
export class OpenCryptoPay1799552160000 implements MigrationInterface {
  name = 'OpenCryptoPay1799552160000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "${OPEN_CRYPTO_PAY_TABLE}" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account"("id") ON DELETE CASCADE,
      "link" text NOT NULL CHECK (length("link") BETWEEN 1 AND ${OPEN_CRYPTO_PAY_MAX_LINK}),
      "seen" jsonb,
      "offer_status" text NOT NULL DEFAULT 'pending' CHECK ("offer_status" IN ('pending', 'offered', 'failed')),
      "offer_error" text,
      "offer" jsonb,
      "resolved_at" timestamptz,
      "selected_method" text,
      "selected_at" timestamptz,
      "lookup_id" uuid,
      "activation_method" text,
      "activation_error" text,
      "activation" jsonb,
      "activated_at" timestamptz,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "CHK_open_crypto_pay_resolved" CHECK (("offer_status" = 'pending') = ("resolved_at" IS NULL)),
      CONSTRAINT "CHK_open_crypto_pay_failure" CHECK (("offer_status" = 'failed') = ("offer_error" IS NOT NULL)),
      CONSTRAINT "CHK_open_crypto_pay_offer" CHECK (("offer_status" = 'offered') = ("offer" IS NOT NULL)),
      CONSTRAINT "CHK_open_crypto_pay_selected" CHECK (
        ("selected_method" IS NULL) = ("selected_at" IS NULL)
        AND ("selected_method" IS NULL OR "offer" IS NOT NULL)
        AND ("lookup_id" IS NULL OR "selected_method" IS NOT NULL)),
      CONSTRAINT "CHK_open_crypto_pay_activation" CHECK (
        ("activation_method" IS NULL) = ("activated_at" IS NULL)
        AND ("activation_method" IS NULL) = ("activation" IS NULL AND "activation_error" IS NULL)
        AND ("activation" IS NULL OR "activation_error" IS NULL))
    )`);
    // The sync service takes the links to read and the choices to activate; the endpoints count an account's open ones.
    await queryRunner.query(
      `CREATE INDEX "IDX_open_crypto_pay_pending" ON "${OPEN_CRYPTO_PAY_TABLE}" ("created_at") WHERE "offer_status" = 'pending'`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_open_crypto_pay_selected" ON "${OPEN_CRYPTO_PAY_TABLE}" ("selected_at") ` +
        `WHERE "selected_method" IS NOT NULL AND "activation_method" IS DISTINCT FROM "selected_method"`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_open_crypto_pay_account" ON "${OPEN_CRYPTO_PAY_TABLE}" ("wallet_account_id", "created_at")`,
    );
    await queryRunner.query(
      `GRANT SELECT, INSERT (${quoted(OPEN_CRYPTO_PAY_API_INSERT)}), UPDATE (${quoted(OPEN_CRYPTO_PAY_API_UPDATE)}) ` +
        `ON "${OPEN_CRYPTO_PAY_TABLE}" TO "${API_ROLE}"`,
    );
    await queryRunner.query(
      `GRANT SELECT, DELETE, UPDATE (${quoted(OPEN_CRYPTO_PAY_SYNC_UPDATE)}) ON "${OPEN_CRYPTO_PAY_TABLE}" TO "${SYNC_ROLE}"`,
    );

    for (const table of BITCOIN_TABLES) {
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "open_crypto_pay_id" uuid NULL ` +
          `CONSTRAINT "FK_${table}_open_crypto_pay" REFERENCES "${OPEN_CRYPTO_PAY_TABLE}"("id") ON DELETE SET NULL`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "handover_until" timestamptz NULL ` +
          `CONSTRAINT "CHK_${table}_handover_until" CHECK ("handover_until" IS NULL OR ` +
          `("replaces_txid" IS NULL AND "parent_txid" IS NULL AND "multisig_descriptor_id" IS NULL))`,
      );
      await queryRunner.query(
        `CREATE INDEX "IDX_${table}_open_crypto_pay" ON "${table}" ("open_crypto_pay_id") ` +
          `WHERE "open_crypto_pay_id" IS NOT NULL`,
      );
    }
    await queryRunner.query(
      `ALTER TABLE "btc_outgoing_transaction" ADD COLUMN "handover_sent_at" timestamptz NULL ` +
        `CONSTRAINT "CHK_btc_outgoing_transaction_handover_sent_at" ` +
        `CHECK ("handover_sent_at" IS NULL OR "handover_until" IS NOT NULL)`,
    );
    await queryRunner.query(
      `GRANT INSERT ("open_crypto_pay_id", "handover_until") ON "btc_outgoing_transaction" TO "${API_ROLE}"`,
    );
    await queryRunner.query(`GRANT UPDATE ("handover_sent_at") ON "btc_outgoing_transaction" TO "${SYNC_ROLE}"`);
    await queryRunner.query(`ALTER TABLE "lnurl_lookup" ADD COLUMN "seen_payment_id" text NULL`);
    await queryRunner.query(`GRANT INSERT ("seen_payment_id") ON "lnurl_lookup" TO "${API_ROLE}"`);
  }

  /**
   * Refused for good once a transaction was handed to the provider, whatever its status: without `handover_until` the
   * broadcaster would send it. A `confirmed` one goes back to `broadcast` after a reorganization, a `replaced` one when
   * its recovery leaves the block, a `rejected` one when the mempool has it after all (`OutgoingStore.followChain`).
   * Only a `rejected` one the provider never had (`handover_sent_at` null) can never come back: nobody has it.
   */
  async down(queryRunner: QueryRunner): Promise<void> {
    // Before the look, so no payment is submitted between it and the end of the transaction.
    await queryRunner.query(
      `LOCK TABLE "btc_outgoing_transaction", "bitcoin_prepared_payment" IN ACCESS EXCLUSIVE MODE`,
    );
    const [{ standing }] = await queryRunner.query(
      `SELECT count(*)::int AS "standing" FROM "btc_outgoing_transaction"
       WHERE "handover_until" IS NOT NULL AND NOT ("status" = 'rejected' AND "handover_sent_at" IS NULL)`,
    );
    if (standing > 0) {
      throw new Error(
        `OpenCryptoPay cannot be removed: wallet-api could broadcast ${standing} payment(s) of the provider again`,
      );
    }
    // A prepared one that is not submitted moved nothing; it must not become an ordinary payment this service broadcasts.
    await queryRunner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now()
       WHERE "handover_until" IS NOT NULL AND "submitted_at" IS NULL AND "expires_at" > now()`,
    );
    await queryRunner.query(`ALTER TABLE "btc_outgoing_transaction" DROP COLUMN IF EXISTS "handover_sent_at"`);
    for (const table of BITCOIN_TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "handover_until"`);
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "open_crypto_pay_id"`);
    }
    await queryRunner.query(`ALTER TABLE "lnurl_lookup" DROP COLUMN IF EXISTS "seen_payment_id"`);
    await queryRunner.query(`DROP TABLE "${OPEN_CRYPTO_PAY_TABLE}"`);
  }
}
