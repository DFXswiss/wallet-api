import { BitcoinStore } from '../../../src/sync/bitcoin/bitcoin-store';

// On Postgres: test/send/bitcoin-send.store.db-spec.ts.
describe('the stored lowest fee rate of the node', () => {
  it('is stored with the time of the database clock, also when the node gives no rate', async () => {
    const query = jest.fn(async (_sql: string, _params?: readonly unknown[]) => [] as never[]);
    const store = new BitcoinStore({ query, transaction: jest.fn() }, 'BitcoinRegtest');
    await store.saveRelayFee(1.5);
    await store.saveRelayFee(null);
    expect(query.mock.calls.map(([, params]) => params)).toEqual([
      ['BitcoinRegtest', 1.5],
      ['BitcoinRegtest', null],
    ]);
    expect(query.mock.calls[0][0]).toContain('"rate" = $2, "read_at" = now()');
  });
});
