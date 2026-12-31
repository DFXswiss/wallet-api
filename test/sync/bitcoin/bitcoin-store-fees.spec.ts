import { BitcoinStore } from '../../../src/sync/bitcoin/bitcoin-store';

// On Postgres: test/sync/prepared-payment-no-time-limit-migration.db-spec.ts.
describe('saveFees on a database without the relay columns', () => {
  /** A database whose first statement fails with `failure`. */
  function storeWith(failure: Error) {
    const query = jest.fn(async (_sql: string, _params?: readonly unknown[]) => [] as never[]);
    query.mockRejectedValueOnce(failure);
    return { query, store: new BitcoinStore({ query, transaction: jest.fn() }, 'BitcoinRegtest') };
  }

  it('stores the estimates without the relay minimum, before the migration and after its down()', async () => {
    const missing = Object.assign(new Error('column "relay_fee_rate" does not exist'), { code: '42703' });
    const { query, store } = storeWith(missing);
    await store.saveFees({ '1': 3 }, [[5, 1_000]], 1);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toContain('"relay_fee_rate"');
    const [sql, params] = query.mock.calls[1];
    expect(sql).not.toContain('relay_fee');
    expect(params).toEqual(['BitcoinRegtest', '{"1":3}', '[[5,1000]]']);
  });

  it('passes every other failure on', async () => {
    for (const failure of [new Error('connection lost'), Object.assign(new Error('denied'), { code: '42501' })]) {
      const { query, store } = storeWith(failure);
      await expect(store.saveFees({}, null, null)).rejects.toBe(failure);
      expect(query).toHaveBeenCalledTimes(1);
    }
  });
});
