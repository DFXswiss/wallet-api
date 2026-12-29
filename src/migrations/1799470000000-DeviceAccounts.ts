import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * Device accounts (README, sections "Wallets" and "Hardware wallets"): an `xpub` wallet whose key signed a challenge is
 * bound to its wallet account and can spend.
 *
 * - `account_wallet_binding`: one row per bound `xpub` wallet. A key is bound to one wallet account at a time
 *   (`blockchain`, `account_key`); a move rewrites the row. The row goes with its wallet.
 * - `key_proof_challenge`: the open challenges of the proofs, each bound to the wallet account, the blockchain and the
 *   registration (`descriptor`, the stored text). A row goes when a registration binds with it or once it expired.
 * - `account_wallet.scanned_at`: when the first scan of an `xpub` wallet ended; null until the wallet list sees it.
 * - `account_wallet_address.public_key`: the compressed public key (hex) of an address of an `xpub` wallet, stored when
 *   the address is derived, so a payment of up to 200 inputs derives no key. The job `bitcoin.<blockchain>.keys` of the
 *   sync service adds it to rows without one; the partial index holds only those.
 * - `btc_address_owner.account_wallet_id`: set for an ownership that comes from a binding, null for one that comes from
 *   a submitted payment. The composite key ties it to the account of the wallet, and the delete of the wallet ends it.
 *
 * Cascades run with the rights of the table owner, so `wallet_api` gets no DELETE on the bindings and the owners.
 */
export class DeviceAccounts1799470000000 implements MigrationInterface {
  name = 'DeviceAccounts1799470000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "account_wallet_binding" (
      "wallet_id" uuid NOT NULL,
      "wallet_account_id" uuid NOT NULL,
      "blockchain" text NOT NULL,
      "account_key" text NOT NULL,
      "bound_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_account_wallet_binding" PRIMARY KEY ("wallet_id"),
      CONSTRAINT "UQ_account_wallet_binding_key" UNIQUE ("blockchain", "account_key"),
      CONSTRAINT "FK_account_wallet_binding_wallet" FOREIGN KEY ("wallet_id", "wallet_account_id")
        REFERENCES "account_wallet" ("id", "wallet_account_id") ON DELETE CASCADE
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "account_wallet_binding" TO "${API_ROLE}"`);

    await queryRunner.query(`CREATE TABLE "key_proof_challenge" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "blockchain" text NOT NULL,
      "descriptor" text NOT NULL,
      "nonce" text NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "expires_at" timestamptz NOT NULL,
      CONSTRAINT "PK_key_proof_challenge" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_key_proof_challenge_nonce" CHECK ("nonce" ~ '^[0-9a-f]{32}$')
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_key_proof_challenge_account" ON "key_proof_challenge" ("wallet_account_id", "expires_at")`,
    );
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "key_proof_challenge" TO "${API_ROLE}"`);

    await queryRunner.query(`ALTER TABLE "account_wallet" ADD COLUMN "scanned_at" timestamptz NULL`);
    await queryRunner.query(`GRANT UPDATE ("scanned_at") ON "account_wallet" TO "${API_ROLE}"`);

    await queryRunner.query(`ALTER TABLE "account_wallet_address" ADD COLUMN "public_key" text NULL
      CONSTRAINT "CHK_account_wallet_address_public_key" CHECK ("public_key" ~ '^0[23][0-9a-f]{64}$')`);
    await queryRunner.query(
      `CREATE INDEX "IDX_account_wallet_address_key_missing" ON "account_wallet_address"
         ("blockchain", "wallet_id", "address")
       WHERE "chain" IS NOT NULL AND "public_key" IS NULL`,
    );
    await queryRunner.query(`GRANT UPDATE ("public_key") ON "account_wallet_address" TO "${SYNC_ROLE}"`);

    await queryRunner.query(`ALTER TABLE "btc_address_owner" ADD COLUMN "account_wallet_id" uuid NULL`);
    await queryRunner.query(`ALTER TABLE "btc_address_owner" ADD CONSTRAINT "FK_btc_address_owner_account_wallet"
      FOREIGN KEY ("account_wallet_id", "wallet_account_id")
      REFERENCES "account_wallet" ("id", "wallet_account_id") ON DELETE CASCADE`);
    await queryRunner.query(
      `CREATE INDEX "IDX_btc_address_owner_account_wallet" ON "btc_address_owner" ("account_wallet_id")
       WHERE "account_wallet_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `GRANT INSERT ("account_wallet_id"), UPDATE ("wallet_account_id", "account_wallet_id") ON "btc_address_owner"
       TO "${API_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`REVOKE UPDATE ("wallet_account_id") ON "btc_address_owner" FROM "${API_ROLE}"`);
    // Without the column such a row would read as an ownership from a submitted payment, which it is not.
    await queryRunner.query(`DELETE FROM "btc_address_owner" WHERE "account_wallet_id" IS NOT NULL`);
    await queryRunner.query(`ALTER TABLE "btc_address_owner" DROP COLUMN "account_wallet_id"`);
    // Its index, its check and its grant go with the column.
    await queryRunner.query(`ALTER TABLE "account_wallet_address" DROP COLUMN "public_key"`);
    await queryRunner.query(`ALTER TABLE "account_wallet" DROP COLUMN "scanned_at"`);
    await queryRunner.query(`DROP TABLE "key_proof_challenge"`);
    await queryRunner.query(`DROP TABLE "account_wallet_binding"`);
  }
}
