import type { QueryRunner } from 'typeorm';
import { SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { BELOW_NODE_MINIMUM } from '../../src/bitcoin/fee-estimates';
import { LIVE_ROW_TRIGGERS } from '../../src/migrations/1799210000000-LiveAccountEvents';
import { PreparedPaymentNoTimeLimit1799560000000 } from '../../src/migrations/1799560000000-PreparedPaymentNoTimeLimit';

// The statements only; with a release while the migration runs, on Postgres:
// test/sync/prepared-payment-no-time-limit-migration.db-spec.ts.
describe('the statements of the migration PreparedPaymentNoTimeLimit', () => {
  async function statementsOf(direction: 'up' | 'down'): Promise<string[]> {
    const statements: string[] = [];
    const runner = { query: async (sql: string) => void statements.push(sql.replace(/\s+/g, ' ').trim()) };
    await new PreparedPaymentNoTimeLimit1799560000000()[direction](runner as unknown as QueryRunner);
    return statements;
  }

  it.each([
    // The lock that keeps the releases of a running API container off the table comes before the statement that reads
    // which payments are live, and that one reads the clock: `now()` is the start of the transaction of all migrations.
    ['up', /^ALTER TABLE "bitcoin_prepared_payment" /, /"expires_at" > clock_timestamp\(\)/],
    ['down', /^DROP INDEX "IDX_bitcoin_prepared_payment_unsubmitted_account"$/, /"expires_at" = '9999-/],
  ] as const)('%s reads what is live under the lock of the table and by the clock', async (direction, lock, live) => {
    const statements = await statementsOf(direction);
    const update = statements.findIndex((sql) => sql.startsWith('UPDATE "bitcoin_prepared_payment"'));
    const locked = statements.findIndex((sql) => lock.test(sql));
    expect(locked).toBeGreaterThanOrEqual(0);
    expect(update).toBeGreaterThan(locked);
    expect(statements[update]).toMatch(live);
    expect(statements.join('\n')).not.toMatch(/(?<!\w)now\(\)/);
  });

  // The coins of a broadcast payment are free or reserved by this alone (`inFlightSql`); the event itself on Postgres:
  // test/live-events/live-events.db-spec.ts.
  it('sends the event of an outgoing payment also when its refusal for the fee begins or ends, and takes that back', async () => {
    const before = LIVE_ROW_TRIGGERS.find((trigger) => trigger.name === 'live_outgoing_update');
    const refused = (row: string) => `COALESCE(${row}."last_error" ~* '${BELOW_NODE_MINIMUM}', false)`;
    const trigger = (when: string) =>
      'CREATE OR REPLACE TRIGGER "live_outgoing_update" AFTER UPDATE ON "btc_outgoing_transaction" ' +
      `FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION "live_account_row_changed"('chain')`;
    expect(before).toMatchObject({ table: 'btc_outgoing_transaction', events: 'UPDATE', kinds: 'chain' });
    expect(await statementsOf('up')).toContain(trigger(`${before?.when} OR ${refused('OLD')} <> ${refused('NEW')}`));
    expect(await statementsOf('down')).toContain(trigger(before?.when as string));
  });
});

// A submit begins its transaction before it waits for its locks. `now()` would be that start, and data that grew too old
// meanwhile would pass; on Postgres: bitcoin-send.store.db-spec.ts.
it('counts the age of the chain tip and of the lowest fee to the moment of the read', async () => {
  const statements: string[] = [];
  const runner = { query: async (sql: string) => (statements.push(sql), []) };
  const spend = new SpendTransaction(runner as never, 'BitcoinRegtest');
  await spend.chainTip();
  await spend.relayFee();
  expect(statements).toHaveLength(2);
  for (const sql of statements) {
    expect(sql).toMatch(/extract\(epoch FROM clock_timestamp\(\) - "\w*synced_at"\)/);
    expect(sql).not.toMatch(/(?<!\w)now\(\)/);
  }
});
