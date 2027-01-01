import { RELAY_FEE_ANSWER_CHANNEL } from '../../src/bitcoin/relay-fee-request';

/**
 * Stands in for the sync service and its node on a test database without one: from now on every question for the lowest
 * fee rate the node relays (`ASK_RELAY_FEE`) is answered with `rate` (sat/vB, null: the node gives none), stored and
 * notified with the transaction of the question. A question before this gets no answer.
 * `owner` is a connection of the owner of the schema.
 */
export async function answerRelayFee(
  owner: { query(sql: string): Promise<unknown> },
  rate: number | null,
): Promise<void> {
  await owner.query(
    `CREATE OR REPLACE FUNCTION "test_answer_relay_fee"() RETURNS trigger LANGUAGE plpgsql
     SECURITY DEFINER SET search_path = public AS $$
     BEGIN
       INSERT INTO "btc_relay_fee" ("blockchain", "rate", "answered") VALUES (NEW."blockchain", ${rate ?? 'NULL'}, NEW."id")
       ON CONFLICT ("blockchain") DO UPDATE SET "rate" = EXCLUDED."rate",
         "answered" = GREATEST("btc_relay_fee"."answered", EXCLUDED."answered");
       PERFORM pg_notify('${RELAY_FEE_ANSWER_CHANNEL}', NEW."blockchain" || ':' || NEW."id");
       RETURN NULL;
     END $$`,
  );
  await owner.query(
    `CREATE OR REPLACE TRIGGER "test_answer_relay_fee" AFTER INSERT ON "btc_relay_fee_request"
     FOR EACH ROW EXECUTE FUNCTION "test_answer_relay_fee"()`,
  );
}
