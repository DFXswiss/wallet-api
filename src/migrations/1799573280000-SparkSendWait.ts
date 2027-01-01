import { MigrationInterface, QueryRunner } from 'typeorm';
import { SPARK_SEND_WAIT_CHANNEL } from '../spark/spark-send-wait.channel';

/** The trigger function; its argument is the prefix of the payload, `send` or `session`. */
export const SPARK_SEND_WAIT_FUNCTION = 'spark_send_wait_ended';

/**
 * The triggers that end a waiting `GET /v1/wallet/spark/send/:id`. A send counts as changed when its status or its
 * version (`updated_at`, which every write of a send sets) does; a session ends when it is revoked or deleted, with its
 * account as well. Other writes of the two tables, such as the use of a session, send nothing.
 */
export const SPARK_SEND_WAIT_TRIGGERS = [
  {
    table: 'spark_send_request',
    name: 'spark_send_wait_send_update',
    event: 'UPDATE',
    when: 'OLD."status" IS DISTINCT FROM NEW."status" OR OLD."updated_at" IS DISTINCT FROM NEW."updated_at"',
    subject: 'send',
  },
  { table: 'spark_send_request', name: 'spark_send_wait_send_delete', event: 'DELETE', when: 'true', subject: 'send' },
  {
    table: 'wallet_session',
    name: 'spark_send_wait_session_update',
    event: 'UPDATE',
    when: 'OLD."revoked_at" IS NULL AND NEW."revoked_at" IS NOT NULL',
    subject: 'session',
  },
  {
    table: 'wallet_session',
    name: 'spark_send_wait_session_delete',
    event: 'DELETE',
    when: 'OLD."revoked_at" IS NULL',
    subject: 'session',
  },
] as const;

/**
 * The events of a waiting `GET /v1/wallet/spark/send/:id` (README.md, "Waiting for a change"): every change of a send
 * and every end of a session sends `NOTIFY spark_send_wait, '<send|session>:<id>'` in the transaction that makes it, so
 * it is delivered exactly when the change is committed, to every process of wallet-api that listens. Triggers, not
 * calls in the writing code, so no writer of wallet-api or of the sync service can forget one. `EXECUTE` is revoked from
 * `PUBLIC`, which does not stop a trigger, only a direct call.
 */
export class SparkSendWait1799573280000 implements MigrationInterface {
  name = 'SparkSendWait1799573280000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE FUNCTION "${SPARK_SEND_WAIT_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('${SPARK_SEND_WAIT_CHANNEL}', TG_ARGV[0] || ':' || OLD."id"::text);
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${SPARK_SEND_WAIT_FUNCTION}"() FROM PUBLIC`);
    for (const { table, name, event, when, subject } of SPARK_SEND_WAIT_TRIGGERS) {
      await queryRunner.query(
        `CREATE TRIGGER "${name}" AFTER ${event} ON "${table}"
         FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION "${SPARK_SEND_WAIT_FUNCTION}"('${subject}')`,
      );
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const { table, name } of SPARK_SEND_WAIT_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER IF EXISTS "${name}" ON "${table}"`);
    }
    await queryRunner.query(`DROP FUNCTION IF EXISTS "${SPARK_SEND_WAIT_FUNCTION}"()`);
  }
}
