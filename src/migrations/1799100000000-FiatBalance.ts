import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** Tables the sync service fills; wallet-api reads them. In the order of their foreign keys. */
const FIAT_TABLES = ['fiat_sync_state', 'fiat_balance', 'fiat_balance_movement'];

const CURRENCY_CHECK = `CHECK ("currency" IN ('EUR', 'CHF'))`;

const TYPE_CHECK = `CHECK ("type" IN ('DepositCredited', 'BuyReserved', 'BuyReservationReleased', 'BuySettled',
  'SaleProceedsCredited', 'PayoutReserved', 'PayoutSent', 'PayoutReturned'))`;

/**
 * The EUR and CHF balances of the linked DFX account (README.md, "Fiat balances"; docs/sync-service.md, "Fiat
 * balances"), which the sync service reads from the DFX API with the account's sealed credential of `dfx_link`
 * (migration DfxHistory1798950000000; no column or table of the link is added here):
 *
 * - `fiat_sync_state`: per linked account when its balances were last synced (`synced_at`, null before the first
 *   success), when the sync service last tried (`attempted_at`), and the short code of the last failure (`error`);
 * - `fiat_balance`: per account and currency `available`, `reserved`, `pending` and the DFX API's own time
 *   (`source_updated_at`); the value of a balance is `available + reserved`, `pending` (sale proceeds not credited yet)
 *   is shown and never counted;
 * - `fiat_balance_movement`: the movements of the balances, each once (`id` of the DFX API), with what it moved of
 *   `available` and `reserved`.
 *
 * Amounts are `numeric(20, 2)`. The rows of an account are deleted when its link ends (`revoked` or `refused`: the sync
 * service deletes them with the credential, src/sync/dfx/dfx-store.ts) and with the link row itself (`ON DELETE
 * CASCADE`, when the wallet account is deleted).
 */
export class FiatBalance1799100000000 implements MigrationInterface {
  name = 'FiatBalance1799100000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "fiat_sync_state" (
      "wallet_account_id" uuid NOT NULL,
      "synced_at" timestamptz NULL,
      "attempted_at" timestamptz NOT NULL,
      "error" text NULL CHECK (length("error") BETWEEN 1 AND 64),
      CONSTRAINT "PK_fiat_sync_state" PRIMARY KEY ("wallet_account_id"),
      CONSTRAINT "FK_fiat_sync_state_dfx_link" FOREIGN KEY ("wallet_account_id")
        REFERENCES "dfx_link"("wallet_account_id") ON DELETE CASCADE
    )`);
    await queryRunner.query(`CREATE TABLE "fiat_balance" (
      "wallet_account_id" uuid NOT NULL,
      "currency" text NOT NULL ${CURRENCY_CHECK},
      "available" numeric(20, 2) NOT NULL CHECK ("available" >= 0),
      "reserved" numeric(20, 2) NOT NULL CHECK ("reserved" >= 0),
      "pending" numeric(20, 2) NOT NULL CHECK ("pending" >= 0),
      "source_updated_at" timestamptz NOT NULL,
      "synced_at" timestamptz NOT NULL,
      CONSTRAINT "PK_fiat_balance" PRIMARY KEY ("wallet_account_id", "currency"),
      CONSTRAINT "FK_fiat_balance_dfx_link" FOREIGN KEY ("wallet_account_id")
        REFERENCES "dfx_link"("wallet_account_id") ON DELETE CASCADE
    )`);
    await queryRunner.query(`CREATE TABLE "fiat_balance_movement" (
      "wallet_account_id" uuid NOT NULL,
      "id" text NOT NULL CHECK (length("id") BETWEEN 1 AND 128),
      "type" text NOT NULL ${TYPE_CHECK},
      "currency" text NOT NULL ${CURRENCY_CHECK},
      "amount" numeric(20, 2) NOT NULL,
      "available_delta" numeric(20, 2) NOT NULL,
      "reserved_delta" numeric(20, 2) NOT NULL,
      "order_id" text NULL CHECK (length("order_id") BETWEEN 1 AND 128),
      "transaction_uid" text NULL CHECK (length("transaction_uid") BETWEEN 1 AND 128),
      "created" timestamptz NOT NULL,
      "synced_at" timestamptz NOT NULL,
      CONSTRAINT "PK_fiat_balance_movement" PRIMARY KEY ("wallet_account_id", "id"),
      CONSTRAINT "FK_fiat_balance_movement_dfx_link" FOREIGN KEY ("wallet_account_id")
        REFERENCES "dfx_link"("wallet_account_id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_fiat_balance_movement_created"
       ON "fiat_balance_movement" ("wallet_account_id", "currency", "created")`,
    );
    for (const table of FIAT_TABLES) {
      await queryRunner.query(`GRANT SELECT ON "${table}" TO "${API_ROLE}"`);
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${SYNC_ROLE}"`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [...FIAT_TABLES].reverse()) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  }
}
