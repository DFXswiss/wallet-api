import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The DFX Ultra account (README, "DFX Ultra"): a watch-only 2-of-3 multisig `wsh(sortedmulti(2,K1,K2,K3))`.
 *
 * - Its descriptor is a row of `btc_wallet_descriptor`, so the sync service derives and watches its addresses with the
 *   gap limit like every other descriptor. `account_key` identifies the key set: `wsh:` and the three account keys
 *   (chain code and public key, 130 hex characters each), sorted, so another order of the keys or another spelling of
 *   their origins is the same registration.
 * - `bitcoin_prepared_payment.multisig_descriptor_id` and `btc_outgoing_transaction.multisig_descriptor_id`: the Ultra
 *   account a payment spends from, set when it is prepared and copied when it is queued (null: a single-key wallet).
 *   No foreign key, as for `encrypted_secret_id`: descriptors of an Ultra account are never deleted while their
 *   account exists, and the payments go with the account. The read routes of the single-key wallets leave these rows
 *   out, and the Ultra routes read only them.
 *
 * The sync service needs no new grant: it reads the descriptors as before.
 */
export class UltraMultisig1798760000000 implements MigrationInterface {
  name = 'UltraMultisig1798760000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(
      `ALTER TABLE "btc_wallet_descriptor" DROP CONSTRAINT "CHK_btc_wallet_descriptor_account_key"`,
    );
    await queryRunner.query(
      `ALTER TABLE "btc_wallet_descriptor" ADD CONSTRAINT "CHK_btc_wallet_descriptor_account_key" ` +
        `CHECK ("account_key" ~ '^[0-9a-f]{130}$' OR ` +
        `("account_key" ~ '^wsh:([0-9a-f]{130}){3}$' AND "descriptor" LIKE 'wsh(sortedmulti(%' AND ` +
        `"encrypted_secret_id" IS NULL))`,
    );
    await queryRunner.query(`ALTER TABLE "bitcoin_prepared_payment" ADD COLUMN "multisig_descriptor_id" uuid NULL`);
    await queryRunner.query(`ALTER TABLE "btc_outgoing_transaction" ADD COLUMN "multisig_descriptor_id" uuid NULL`);
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_outgoing_transaction_multisig" ON "btc_outgoing_transaction" ("multisig_descriptor_id") ` +
        `WHERE "multisig_descriptor_id" IS NOT NULL`,
    );
    await queryRunner.query(`GRANT INSERT ("multisig_descriptor_id") ON "btc_outgoing_transaction" TO "${API_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The Ultra descriptors go first (their watched addresses by cascade): the old check refuses their account keys.
    await queryRunner.query(`DELETE FROM "btc_wallet_descriptor" WHERE "account_key" LIKE 'wsh:%'`);
    // Dropping the column drops its index and its column grant.
    await queryRunner.query(`ALTER TABLE "btc_outgoing_transaction" DROP COLUMN IF EXISTS "multisig_descriptor_id"`);
    await queryRunner.query(`ALTER TABLE "bitcoin_prepared_payment" DROP COLUMN IF EXISTS "multisig_descriptor_id"`);
    await queryRunner.query(
      `ALTER TABLE "btc_wallet_descriptor" DROP CONSTRAINT "CHK_btc_wallet_descriptor_account_key"`,
    );
    await queryRunner.query(
      `ALTER TABLE "btc_wallet_descriptor" ADD CONSTRAINT "CHK_btc_wallet_descriptor_account_key" ` +
        `CHECK ("account_key" ~ '^[0-9a-f]{130}$')`,
    );
  }
}
