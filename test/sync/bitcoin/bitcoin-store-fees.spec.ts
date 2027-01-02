import { BitcoinStore } from '../../../src/sync/bitcoin/bitcoin-store';

// On Postgres: test/send/bitcoin-send.store.db-spec.ts.
describe('the stored lowest fee rate of the node', () => {
  it('is stored with what passed since its answer until the transaction began, also when the node gives none', async () => {
    const clock = jest.spyOn(performance, 'now').mockReturnValue(1_000);
    try {
      const query = jest.fn(async (_sql: string, _params?: readonly unknown[]) => [] as never[]);
      const store = new BitcoinStore(
        {
          query: jest.fn(),
          // No connection of the pool was free for 250 ms.
          transaction: async (work) => {
            clock.mockReturnValue(1_250);
            return work({ query });
          },
        },
        'BitcoinRegtest',
      );
      await store.saveRelayFee(1.5, 1_000);
      await store.saveRelayFee(null, 1_200);
      expect(query.mock.calls.map(([, params]) => params)).toEqual([
        ['BitcoinRegtest', 1.5, 250],
        ['BitcoinRegtest', null, 50],
      ]);
    } finally {
      clock.mockRestore();
    }
  });
});
