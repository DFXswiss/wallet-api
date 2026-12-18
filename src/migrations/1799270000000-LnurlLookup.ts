import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The LNURL lookups of scan to pay (docs/spark-scan-to-pay.md; docs/sync-migration-plan.md, step 7b): the endpoints
 * write what the user scanned (`POST /v1/wallet/lnurl/lookups`, a target of a listed host only), the sync service
 * resolves it at that host and writes the result, and the endpoints answer from the row.
 *
 * - `kind`, `target`, `address`: the LNURL target as `src/lnurl/lnurl-target.ts` reads it (the URL of the pay request,
 *   and for a Lightning address the address).
 * - `amount_sats`: the amount the user chose for a pay request without a fixed amount; `seen_amount_sats`: the amount
 *   the user saw before, for a renewal (a fixed amount that differs ends `failed` with `amountChanged`).
 * - `status`: `pending` until the sync service resolved it, then `invoice` (the offer with its checked invoice),
 *   `amountRequired` (the offer without an invoice: the user chooses an amount) or `failed` (with `error_code`, and for
 *   some codes the offer, `src/lnurl/lnurl-offer.ts`).
 *
 * Grants: the endpoints insert the request columns and read; the sync service reads, writes the result columns and
 * deletes old rows. The checks keep a row whole: a result has its time, a failure its code, an answer its offer.
 */
export const LNURL_LOOKUP_TABLE = 'lnurl_lookup';
export const LNURL_LOOKUP_CHANNEL = 'lnurl_lookup';
export const LNURL_LOOKUP_STATUSES = ['pending', 'invoice', 'amountRequired', 'failed'] as const;
export const LNURL_LOOKUP_API_INSERT = [
  'wallet_account_id',
  'kind',
  'target',
  'address',
  'amount_sats',
  'seen_amount_sats',
] as const;
export const LNURL_LOOKUP_SYNC_UPDATE = ['status', 'error_code', 'offer', 'resolved_at'] as const;
/** The longest target the table holds: the longest input of the routes. */
export const LNURL_LOOKUP_MAX_TARGET = 2048;

const quoted = (columns: readonly string[]) => columns.map((column) => `"${column}"`).join(', ');

export class LnurlLookup1799270000000 implements MigrationInterface {
  name = 'LnurlLookup1799270000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "${LNURL_LOOKUP_TABLE}" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account"("id") ON DELETE CASCADE,
      "kind" text NOT NULL CHECK ("kind" IN ('lnurlPay', 'lightningAddress')),
      "target" text NOT NULL CHECK (length("target") BETWEEN 1 AND ${LNURL_LOOKUP_MAX_TARGET}),
      "address" text CHECK (length("address") <= ${LNURL_LOOKUP_MAX_TARGET}),
      "amount_sats" bigint CHECK ("amount_sats" > 0),
      "seen_amount_sats" bigint CHECK ("seen_amount_sats" > 0),
      "status" text NOT NULL DEFAULT 'pending'
        CHECK ("status" IN (${LNURL_LOOKUP_STATUSES.map((status) => `'${status}'`).join(', ')})),
      "error_code" text,
      "offer" jsonb,
      "requested_at" timestamptz NOT NULL DEFAULT now(),
      "resolved_at" timestamptz,
      CONSTRAINT "CHK_lnurl_lookup_resolved" CHECK (("status" = 'pending') = ("resolved_at" IS NULL)),
      CONSTRAINT "CHK_lnurl_lookup_failure" CHECK (("status" = 'failed') = ("error_code" IS NOT NULL)),
      CONSTRAINT "CHK_lnurl_lookup_offer" CHECK ("status" IN ('pending', 'failed') OR "offer" IS NOT NULL),
      CONSTRAINT "CHK_lnurl_lookup_address" CHECK (("kind" = 'lightningAddress') = ("address" IS NOT NULL))
    )`);
    // The sync service takes the pending rows, oldest first; the endpoints count the pending rows of an account.
    await queryRunner.query(
      `CREATE INDEX "IDX_lnurl_lookup_pending" ON "${LNURL_LOOKUP_TABLE}" ("requested_at") WHERE "status" = 'pending'`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_lnurl_lookup_account" ON "${LNURL_LOOKUP_TABLE}" ("wallet_account_id", "requested_at")`,
    );
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(
      `GRANT SELECT, INSERT (${quoted(LNURL_LOOKUP_API_INSERT)}) ON "${LNURL_LOOKUP_TABLE}" TO "${API_ROLE}"`,
    );
    await queryRunner.query(
      `GRANT SELECT, DELETE, UPDATE (${quoted(LNURL_LOOKUP_SYNC_UPDATE)}) ON "${LNURL_LOOKUP_TABLE}" TO "${SYNC_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "${LNURL_LOOKUP_TABLE}"`);
  }
}
