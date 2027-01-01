import type { Queryable } from '../../../src/sync/database';
import { NodeUnreachableError, RUN_TIME_USED_UP } from '../../../src/sync/waystone/waystone-node-client';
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
    await expect(refused).rejects.toThrow(NodeUnreachableError);
    await expect(refused).rejects.toThrow(RUN_TIME_USED_UP);
    expect(sent).toEqual([]);
  });
});
