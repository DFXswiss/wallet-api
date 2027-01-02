import type { QueryRunner } from 'typeorm';
import { SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { BELOW_NODE_MINIMUM } from '../../src/bitcoin/fee-estimates';
import { EncryptedSecretStore } from '../../src/encrypted-secret/encrypted-secret.store';
import { LIVE_ROW_TRIGGERS } from '../../src/migrations/1799210000000-LiveAccountEvents';
import { PreparedPaymentNoTimeLimit1799562480000 } from '../../src/migrations/1799562480000-PreparedPaymentNoTimeLimit';

// The statements only; with a release while the migration runs, on Postgres:
// test/sync/prepared-payment-no-time-limit-migration.db-spec.ts.
describe('the statements of the migration PreparedPaymentNoTimeLimit', () => {
  async function statementsOf(direction: 'up' | 'down'): Promise<string[]> {
    const statements: string[] = [];
    const runner = { query: async (sql: string) => void statements.push(sql.replace(/\s+/g, ' ').trim()) };
    await new PreparedPaymentNoTimeLimit1799562480000()[direction](runner as unknown as QueryRunner);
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
describe('a transaction that waited for its locks', () => {
  const ID = '00000000-0000-4000-8000-0000000000a1';
  const TXID = 'a'.repeat(64);

  /** Every statement `read` sends; each answers one row that fits all of them, a live prepared payment. */
  async function statementsOf(read: (tx: SpendTransaction) => Promise<unknown>): Promise<string[]> {
    const statements: string[] = [];
    const row = { id: ID, txid: TXID, submittedAt: null, count: 0, state: null, ended: 0 };
    const runner = {
      query: async (sql: string) => {
        statements.push(sql.replace(/--.*$/gm, ''));
        const answersRow = sql.includes('FOR UPDATE') || sql.includes('AS "state"');
        return answersRow ? [row] : sql.includes('AS "count"') ? [{ count: 0 }] : [];
      },
    };
    await read(new SpendTransaction(runner as never, 'BitcoinRegtest'));
    return statements;
  }

  it('counts the age of the chain tip to the moment of the read', async () => {
    const [sql, ...others] = await statementsOf((tx) => tx.chainTip());
    expect(others).toEqual([]);
    expect(sql).toMatch(/extract\(epoch FROM clock_timestamp\(\) - "\w*synced_at"\)/);
    expect(sql).not.toMatch(/(?<!\w)now\(\)/);
  });

  // `now()` counts a payment that ended during the wait as live: as one of the cap, so the oldest live one ends for
  // nothing, and as one that can still be ended, so its reason is overwritten. On Postgres, with that wait:
  // bitcoin-send.store.db-spec.ts.
  it.each<[string, (tx: SpendTransaction) => Promise<unknown>]>([
    ['the cap of live payments', (tx) => tx.endOldestPrepares(ID)],
    ['a new payment', (tx) => tx.releaseReplacedPrepares(ID, ['address'])],
    ['a new cancellation or speed-up', (tx) => tx.endPreparedReplacements(TXID, ID)],
    ['a new child', (tx) => tx.endPreparedChildren(TXID, ID)],
    ['a new payment of a DFX Ultra account', (tx) => tx.endMultisigPrepares(ID, ID)],
    ['a refusal', (tx) => tx.endPrepared(ID, 'feeTooLow')],
    ['a release', (tx) => tx.releasePrepared(ID, ID)],
  ])('ends by the clock what is live and has no reason yet: %s', async (_, end) => {
    const updates = (await statementsOf(end)).filter((sql) => sql.includes('UPDATE "bitcoin_prepared_payment"'));
    expect(updates).toHaveLength(1);
    const [sql] = updates;
    expect(sql).toMatch(/SET "expires_at" = \(SELECT clock_timestamp\(\)\), "end_reason" = /);
    expect(sql).toMatch(/"end_reason" IS NULL AND (p\.)?"expires_at" > \(SELECT clock_timestamp\(\)\)/);
    expect(sql).not.toMatch(/(?<!\w)now\(\)/);
  });

  it.each<[string, (tx: SpendTransaction) => Promise<unknown>]>([
    ['the coins a live payment reserves', (tx) => tx.spendableOutputs(ID, ['address'], true, 10)],
    ['the outputs of a parent', (tx) => tx.parentOutputs(ID, TXID, ['address'])],
    ['whether a handed-over payment can be taken back', (tx) => tx.handedOver('plp_1', ID)],
    ['the payment of a submit', (tx) => tx.lockPrepared(ID, ID)],
  ])('reads by the clock %s', async (_, read) => {
    const sql = (await statementsOf(read)).join('\n');
    expect(sql).toMatch(/clock_timestamp\(\)/);
    expect(sql).not.toMatch(/(?<!\w)now\(\)/);
  });

  it('ends the payments of a deleted imported seed by the clock, and none that has a reason', async () => {
    const statements: string[] = [];
    const manager = {
      query: async (sql: string) => {
        statements.push(sql);
        return sql.includes('FOR UPDATE') && sql.includes('"encrypted_secret"') ? [{ id: ID }] : [];
      },
    };
    const store = new EncryptedSecretStore({ transaction: (work: (m: unknown) => unknown) => work(manager) } as never);
    await store.remove(ID, 'imported-seed', ID);
    const [sql, ...others] = statements.filter((each) => each.includes('UPDATE "bitcoin_prepared_payment"'));
    expect(others).toEqual([]);
    expect(sql).toMatch(/SET "expires_at" = \(SELECT clock_timestamp\(\)\), "end_reason" = 'released'/);
    expect(sql).toMatch(/"end_reason" IS NULL\s+AND p\."expires_at" > \(SELECT clock_timestamp\(\)\)/);
  });
});
