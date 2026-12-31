import type { QueryRunner } from 'typeorm';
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
});
