import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE } from '../database/database-roles';

/**
 * A Spark send of a scanned LNURL-pay or OpenCryptoPay link (docs/spark-scan-to-pay.md, plan PR 10): the send pays the
 * invoice of a resolved lookup (`POST /v1/wallet/spark/send` with `lookupId`) and keeps what the device checks before
 * it signs. New columns of `spark_send_request`:
 *
 * - `lnurl_lookup_id`: the lookup the send was made from. No foreign key: lookups are removed after a day, the send and
 *   its record stay.
 * - `lnurl_offer`: the offer of that lookup as it was when the send was made (merchant, metadata, quote, host, link id,
 *   callback, the invoice). Its invoice is the send's destination.
 *
 * Both are written by the endpoints with the send, together or not at all, and never changed; a renewal keeps them.
 */
export const SPARK_SEND_LOOKUP_COLUMNS = ['lnurl_lookup_id', 'lnurl_offer'] as const;
export const SPARK_SEND_LOOKUP_CHECK = 'CHK_spark_send_request_lnurl';

export class SparkSendLookup1799280000000 implements MigrationInterface {
  name = 'SparkSendLookup1799280000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "spark_send_request" ADD COLUMN "lnurl_lookup_id" uuid, ADD COLUMN "lnurl_offer" jsonb,
       ADD CONSTRAINT "${SPARK_SEND_LOOKUP_CHECK}" CHECK (("lnurl_lookup_id" IS NULL) = ("lnurl_offer" IS NULL))`,
    );
    await queryRunner.query(
      `GRANT INSERT (${SPARK_SEND_LOOKUP_COLUMNS.map((column) => `"${column}"`).join(', ')}) ON "spark_send_request" TO "${API_ROLE}"`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "spark_send_request" DROP COLUMN "lnurl_offer", DROP COLUMN "lnurl_lookup_id"`,
    );
  }
}
