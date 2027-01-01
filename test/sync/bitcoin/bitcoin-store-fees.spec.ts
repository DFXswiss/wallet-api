import { BitcoinStore } from '../../../src/sync/bitcoin/bitcoin-store';

// On Postgres: test/send/bitcoin-send.store.db-spec.ts.
describe('the answer to the questions for the lowest fee rate of the node', () => {
  it('names the newest question by its number, not by its digits, and says when the node gives no rate', async () => {
    const query = jest.fn(async (_sql: string, _params?: readonly unknown[]) => [] as never[]);
    const store = new BitcoinStore({ query, transaction: jest.fn() }, 'BitcoinRegtest');
    await store.answerRelayFee(null, ['BitcoinRegtest:9', 'BitcoinRegtest:9007199254740993', 'BitcoinRegtest:10']);
    expect(query.mock.calls.map(([, params]) => params)).toEqual([
      ['BitcoinRegtest', null, '9007199254740993', 'btc_relay_fee_answer'],
    ]);
  });
});
