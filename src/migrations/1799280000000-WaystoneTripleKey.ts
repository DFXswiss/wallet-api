import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** The key type of the triple key and the reason of a superseded grant, as this migration writes them (frozen). */
const TRIPLE = 'secp256k1+secp521r1+shrincs';
const SUPERSEDED_REASON = 'superseded by the triple key of the DFX test network v2 before it was signed';

/**
 * The triple key of the DFX test network v2 in the shared mode (README.md, "Triple key"): the hard cut from the older
 * key types to `secp256k1+secp521r1+shrincs`. Forward only; it deletes nothing and rewrites no block, payment, prepare
 * or address.
 *
 * - `waystone_live_address.key_type` also takes `secp256k1+secp521r1+shrincs` (`CHK_waystone_live_address_key_type`).
 * - `waystone_retired_address`: the stable address of an older key type that an account replaced, once, by its triple
 *   key in the shared mode (wallet-api inserts it in the transaction of the new registration). Its coins stay at that
 *   address and are never counted again; the row keeps the record, and `funded` says, as decided at the cut, whether
 *   the address had ever received coins the sync service recorded (a funded wallet: no grant on re-registration, also
 *   after the sync service no longer scans that address).
 * - `waystone_grant.superseded`: a grant that was still `pending` (never signed, so never paid) when this migration ran
 *   is failed with a reason and marked superseded: it is not paid to the retired address of the older key. It no longer
 *   counts for the one grant per account (`UQ_waystone_grant_account` becomes a unique index over the grants that are
 *   not superseded), so an account owed a grant may get it once to its triple address. A grant that was signed
 *   (`queued`, `confirmed`, or `failed` at the producer) stays the account's one grant.
 */
export class WaystoneTripleKey1799280000000 implements MigrationInterface {
  name = 'WaystoneTripleKey1799280000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));

    await queryRunner.query(`ALTER TABLE "waystone_live_address" DROP CONSTRAINT "CHK_waystone_live_address_key_type"`);
    await queryRunner.query(`ALTER TABLE "waystone_live_address" ADD CONSTRAINT "CHK_waystone_live_address_key_type"
      CHECK ("key_type" IN ('secp521r1', 'secp256k1+secp521r1', 'secp256k1+secp521r1+shrincs'))`);

    await queryRunner.query(`CREATE TABLE "waystone_retired_address" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "wallet_account_id" uuid NOT NULL REFERENCES "wallet_account" ("id") ON DELETE CASCADE,
      "key_type" text NOT NULL,
      "public_key" text NOT NULL,
      "address" text NOT NULL,
      "script_pubkey" text NOT NULL,
      "stable" boolean NOT NULL,
      "funded" boolean NOT NULL,
      "bound_at" timestamptz NOT NULL,
      "retired_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_waystone_retired_address" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_waystone_retired_address_key_type" CHECK ("key_type" IN ('secp521r1', 'secp256k1+secp521r1'))
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_waystone_retired_address_account" ON "waystone_retired_address" ("wallet_account_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_waystone_retired_address_script" ON "waystone_retired_address" ("script_pubkey")`,
    );
    await queryRunner.query(`GRANT SELECT, INSERT ON "waystone_retired_address" TO "${API_ROLE}"`);

    await queryRunner.query(`ALTER TABLE "waystone_grant" ADD COLUMN "superseded" boolean NOT NULL DEFAULT false`);
    // A grant that an earlier run of this migration superseded (and a `down` left as a failed row with this reason) is
    // superseded again, so a `down` and a later `up` keep it out of the one grant of its account.
    await queryRunner.query(
      `UPDATE "waystone_grant" SET "status" = 'failed', "reason" = $1, "superseded" = true, "updated_at" = now()
        WHERE "txid" IS NULL AND "signed_tx" IS NULL AND ("status" = 'pending' OR ("status" = 'failed' AND "reason" = $1))`,
      [SUPERSEDED_REASON],
    );
    await queryRunner.query(`ALTER TABLE "waystone_grant" ADD CONSTRAINT "CHK_waystone_grant_superseded"
      CHECK (NOT "superseded" OR ("status" = 'failed' AND "txid" IS NULL AND "signed_tx" IS NULL))`);
    await queryRunner.query(`ALTER TABLE "waystone_grant" DROP CONSTRAINT "UQ_waystone_grant_account"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_waystone_grant_account" ON "waystone_grant" ("wallet_account_id") WHERE NOT "superseded"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Structure only, and it deletes no row: before anything changes it refuses while an account holds a triple key or
    // a second grant. A superseded grant stays a failed row with its reason, which a later `up` supersedes again.
    await queryRunner.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM "waystone_live_address" WHERE "key_type" = '${TRIPLE}') THEN
        RAISE EXCEPTION 'CHK_waystone_live_address_key_type: an account holds a triple key; down would refuse it';
      END IF;
      IF EXISTS (SELECT 1 FROM "waystone_grant" WHERE "wallet_account_id" IS NOT NULL
                  GROUP BY "wallet_account_id" HAVING count(*) > 1) THEN
        RAISE EXCEPTION 'UQ_waystone_grant_account: an account has a second grant; down would refuse it';
      END IF;
    END $$`);
    await queryRunner.query(`DROP INDEX "UQ_waystone_grant_account"`);
    await queryRunner.query(
      `ALTER TABLE "waystone_grant" ADD CONSTRAINT "UQ_waystone_grant_account" UNIQUE ("wallet_account_id")`,
    );
    await queryRunner.query(`ALTER TABLE "waystone_grant" DROP CONSTRAINT "CHK_waystone_grant_superseded"`);
    await queryRunner.query(`ALTER TABLE "waystone_grant" DROP COLUMN "superseded"`);
    await queryRunner.query(`DROP TABLE "waystone_retired_address"`);
    await queryRunner.query(`ALTER TABLE "waystone_live_address" DROP CONSTRAINT "CHK_waystone_live_address_key_type"`);
    await queryRunner.query(`ALTER TABLE "waystone_live_address" ADD CONSTRAINT "CHK_waystone_live_address_key_type"
      CHECK ("key_type" IN ('secp521r1', 'secp256k1+secp521r1'))`);
  }
}
