import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The DFX account link and the merged history (README.md, "DFX history"; feature `dfxHistory`).
 *
 * - `dfx_link`: one row per wallet account that linked its DFX account. `credential` is the read-only history credential
 *   the DFX API issued to the user, sealed by wallet-api to the public key of the sync service (format in
 *   src/dfx-history/credential-seal.ts); only the sync service holds the private key, so wallet-api cannot open it
 *   again. `key_id` names that public key. States: `active` (synced), `revoking` (the user unlinked; the sync service
 *   revokes the credential at the DFX API and deletes it), `refused` (the DFX API refused the credential, or it was
 *   sealed to another key; deleted, the user links again), `revoked` (deleted after the unlink). The credential exists
 *   exactly while the state is `active` or `revoking`.
 * - `dfx_transaction`: the business transactions of the linked DFX account as the sync service read them, one row per
 *   DFX transaction uid: buys, sells, swaps, referral rewards, waiting transaction requests, and unassigned bank
 *   deposits (`kind` `deposit`). Amounts are numeric, as the DFX API answers them; `*_network` is the DFX blockchain name
 *   (the id of `wallet_network` where the wallet knows the network), null for fiat. Other parts of the wallet (fiat
 *   balance, accounting) read this table as it is.
 * - `wallet_history_entry`: the merged history the routes answer, one row per business transaction: a DFX transaction
 *   with every chain transaction it caused, or a chain transaction that belongs to no DFX transaction. The sync service
 *   computes it (src/sync/dfx/history-matcher.ts) and replaces the rows of an account in one database transaction.
 * - `wallet_history_state`: per account the time and fingerprint of the last matching run (`matched_at` null before
 *   the first one), and `due` once the DFX rows of the account changed after it (sync service only).
 *
 * Grants: wallet-api writes the link (link, relink, unlink) and reads everything else; the sync service writes the
 * synced and matched rows and the sync columns of the link.
 */
export class DfxHistory1798950000000 implements MigrationInterface {
  name = 'DfxHistory1798950000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "dfx_link" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "state" text NOT NULL CHECK ("state" IN ('active', 'revoking', 'refused', 'revoked')),
      "credential" bytea NULL CHECK (octet_length("credential") BETWEEN 77 AND 1024),
      "key_id" text NULL CHECK ("key_id" ~ '^[0-9a-f]{16}$'),
      "linked_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      "last_sync_at" timestamptz NULL,
      "next_sync_at" timestamptz NOT NULL DEFAULT now(),
      "failures" integer NOT NULL DEFAULT 0 CHECK ("failures" >= 0),
      "last_error" text NULL CHECK (length("last_error") <= 200),
      CONSTRAINT "PK_dfx_link" PRIMARY KEY ("wallet_account_id"),
      CONSTRAINT "CHK_dfx_link_credential" CHECK (
        ("state" IN ('active', 'revoking')) = ("credential" IS NOT NULL AND "key_id" IS NOT NULL))
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_dfx_link_due" ON "dfx_link" ("state", "next_sync_at")`);

    await queryRunner.query(`CREATE TABLE "dfx_transaction" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "uid" text NOT NULL CHECK ("uid" ~ '^[A-Za-z0-9_-]{1,64}$'),
      "kind" text NOT NULL CHECK ("kind" IN ('buy', 'sell', 'swap', 'referral', 'deposit')),
      "state" text NOT NULL CHECK (length("state") BETWEEN 1 AND 40),
      "reason" text NULL CHECK (length("reason") <= 60),
      "input_amount" numeric NULL,
      "input_asset" text NULL CHECK (length("input_asset") <= 40),
      "input_network" text NULL CHECK (length("input_network") <= 40),
      "input_payment_method" text NULL CHECK (length("input_payment_method") <= 20),
      "input_tx_id" text NULL CHECK (length("input_tx_id") <= 256),
      "output_amount" numeric NULL,
      "output_asset" text NULL CHECK (length("output_asset") <= 40),
      "output_network" text NULL CHECK (length("output_network") <= 40),
      "output_payment_method" text NULL CHECK (length("output_payment_method") <= 20),
      "output_tx_id" text NULL CHECK (length("output_tx_id") <= 256),
      "output_date" timestamptz NULL,
      "exchange_rate" numeric NULL,
      "rate" numeric NULL,
      "fees" jsonb NULL,
      "chargeback_amount" numeric NULL,
      "chargeback_asset" text NULL CHECK (length("chargeback_asset") <= 40),
      "chargeback_tx_id" text NULL CHECK (length("chargeback_tx_id") <= 256),
      "chargeback_date" timestamptz NULL,
      "created_at" timestamptz NOT NULL,
      "synced_at" timestamptz NOT NULL,
      CONSTRAINT "PK_dfx_transaction" PRIMARY KEY ("wallet_account_id", "uid")
    )`);

    await queryRunner.query(`CREATE TABLE "wallet_history_entry" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "id" text NOT NULL CHECK ("id" ~ '^[a-z]-[A-Za-z0-9_-]{1,200}$'),
      "kind" text NOT NULL CHECK ("kind" IN ('buy', 'sell', 'swap', 'deposit', 'send', 'receive', 'self', 'referral')),
      "state" text NOT NULL CHECK ("state" IN ('pending', 'processing', 'completed', 'failed', 'returned', 'unassigned')),
      "time" timestamptz NOT NULL,
      "entry" jsonb NOT NULL,
      "detail" jsonb NOT NULL,
      "dfx_uid" text NULL,
      CONSTRAINT "PK_wallet_history_entry" PRIMARY KEY ("wallet_account_id", "id")
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_wallet_history_entry_time" ON "wallet_history_entry" ("wallet_account_id", "time" DESC, "id" DESC)`,
    );

    await queryRunner.query(`CREATE TABLE "wallet_history_state" (
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "matched_at" timestamptz NULL,
      "fingerprint" text NOT NULL,
      "due" boolean NOT NULL DEFAULT false,
      CONSTRAINT "PK_wallet_history_state" PRIMARY KEY ("wallet_account_id")
    )`);

    // wallet-api: link, relink (a new credential starts the link again), unlink (state `revoking`).
    await queryRunner.query(
      `GRANT SELECT, INSERT, UPDATE ("state", "credential", "key_id", "linked_at", "updated_at", "next_sync_at", ` +
        `"failures", "last_error") ON "dfx_link" TO "${API_ROLE}"`,
    );
    for (const table of ['dfx_transaction', 'wallet_history_entry', 'wallet_history_state']) {
      await queryRunner.query(`GRANT SELECT ON "${table}" TO "${API_ROLE}"`);
    }
    // The sync service: the sync columns of the link and the credential's deletion; the synced and matched rows.
    await queryRunner.query(
      `GRANT SELECT, UPDATE ("state", "credential", "key_id", "updated_at", "last_sync_at", "next_sync_at", ` +
        `"failures", "last_error") ON "dfx_link" TO "${SYNC_ROLE}"`,
    );
    for (const table of ['dfx_transaction', 'wallet_history_entry', 'wallet_history_state']) {
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${SYNC_ROLE}"`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of ['wallet_history_state', 'wallet_history_entry', 'dfx_transaction', 'dfx_link']) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  }
}
