import type { Queryable } from '../../../src/sync/database';
import { RUN_TIME_USED_UP, RunOverError } from '../../../src/sync/waystone/waystone-node-client';
import { STATEMENT_LIMIT_MS, boundedStatements } from '../../../src/sync/waystone/waystone-statements';

const SET = `SELECT set_config('statement_timeout', $1, true)`;

/** A transaction that records its statements. */
function recorder() {
  const sent: [sql: string, params: readonly unknown[]][] = [];
  const query = async (sql: string, params: readonly unknown[] = []) => {
    sent.push([sql, params]);
    return [{ sql }];
  };
  return { sent, tx: { query } as unknown as Queryable };
}

describe('the bound on the statements of a Waystone run', () => {
  it('sets the limit of a statement once for the transaction and answers its rows', async () => {
    const { sent, tx } = recorder();
    const bounded = boundedStatements(tx);
    await expect(bounded.query('SELECT 1')).resolves.toEqual([{ sql: 'SELECT 1' }]);
    await bounded.query('SELECT $1', [2]);
    expect(sent).toEqual([
      [SET, [`${STATEMENT_LIMIT_MS}ms`]],
      ['SELECT 1', []],
      ['SELECT $1', [2]],
    ]);
  });

  it('allows a statement no more than what is left of the run, in whole milliseconds', async () => {
    const { sent, tx } = recorder();
    let left = STATEMENT_LIMIT_MS + 0.5;
    const bounded = boundedStatements(tx, () => left);
    await bounded.query('a');
    left = 250.9;
    await bounded.query('b');
    expect(sent.map(([sql, params]) => (sql === SET ? params[0] : sql))).toEqual([
      `${STATEMENT_LIMIT_MS}ms`,
      'a',
      '250ms',
      'b',
    ]);
  });

  it.each([0.9, 0, -1])('sends no statement with %s ms left, never one without a limit', async (left) => {
    const { sent, tx } = recorder();
    const refused = boundedStatements(tx, () => left).query('a');
    await expect(refused).rejects.toThrow(RunOverError);
    await expect(refused).rejects.toThrow(RUN_TIME_USED_UP);
    expect(sent).toEqual([]);
  });

  it.each([
    ['the time of the run ended', 300, '57014', true],
    ['its own limit ended', STATEMENT_LIMIT_MS, '57014', false],
    ['failed for another reason near the end of the run', 300, '23505', false],
  ])('tells a statement that %s from the others', async (_case, left, code, runOver) => {
    const failed = Object.assign(new Error('failed'), { code });
    const query = async (sql: string) => (sql === SET ? [] : Promise.reject(failed));
    const error = await boundedStatements({ query } as unknown as Queryable, () => left)
      .query('a')
      .catch((thrown) => thrown);
    expect(error instanceof RunOverError).toBe(runOver);
    expect(error.message).toBe(runOver ? RUN_TIME_USED_UP : 'failed');
  });
});
