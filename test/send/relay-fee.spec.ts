import type { DataSource } from 'typeorm';
import { RELAY_FEE_VALID_MS, RELAY_FEE_WAIT_MS } from '../../src/bitcoin/bitcoin-limits';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { RelayFeeAnswers } from '../../src/bitcoin/relay-fee-answers';
import { RELAY_FEE_REQUEST_CHANNEL } from '../../src/bitcoin/relay-fee-request';
import { settle } from '../live-events/live-events.fixtures';

const BLOCKCHAIN = 'Bitcoin';

// The statements themselves on Postgres, with the sync service's part: bitcoin-send.store.db-spec.ts.
describe('the lowest fee rate the node relays, asked for one request', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** A database with the one answer `stored`; each question gets the next id, from 7. */
  function setup() {
    let next = 7;
    const questions: unknown[][] = [];
    const database = {
      stored: undefined as { rate: number | null; answered: number } | undefined,
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('INSERT INTO "btc_relay_fee_request"')) {
          questions.push(params);
          return [{ id: String(next++), notified: true }];
        }
        const { stored } = database;
        const answers = !sql.includes('"answered" >= $2::bigint') || Number(stored?.answered) >= Number(params[1]);
        return stored && answers ? [{ rate: stored.rate }] : [];
      },
    };
    const answers = new RelayFeeAnswers();
    const store = new BitcoinSendStore(database as unknown as DataSource, answers);
    const ask = () => {
      const asked = { done: false, relay: undefined as Awaited<ReturnType<BitcoinSendStore['relayFeeNow']>> };
      void store.relayFeeNow(BLOCKCHAIN).then((relay) => Object.assign(asked, { done: true, relay }));
      return asked;
    };
    const answer = (rate: number | null, answered: number) => {
      database.stored = { rate, answered };
      answers.notify(`${BLOCKCHAIN}:${answered}`);
    };
    return { database, questions, answers, ask, answer };
  }

  it('is the answer to its own question, as soon as the sync service notifies it', async () => {
    const { ask, answer, questions } = setup();
    const asked = ask();
    await settle(10);
    expect(questions).toEqual([[RELAY_FEE_REQUEST_CHANNEL, BLOCKCHAIN]]);
    expect(asked.done).toBe(false);
    answer(2.5, 7);
    await settle(10);
    expect(asked.relay?.rate).toBe(2.5);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('is never a rate that was read before the question, however young: without an answer in time there is none', async () => {
    const { database, ask, answer } = setup();
    // Stored a moment ago, for an earlier question.
    database.stored = { rate: 50, answered: 6 };
    const asked = ask();
    await settle(10);
    answer(50, 6);
    await jest.advanceTimersByTimeAsync(RELAY_FEE_WAIT_MS - 1);
    expect(asked.done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(asked).toEqual({ done: true, relay: undefined });
  });

  it('is read at the bound also when the notification was lost, and none when the node gives no rate', async () => {
    const { database, ask, answer } = setup();
    const asked = ask();
    await settle(10);
    database.stored = { rate: 3, answered: 7 };
    await jest.advanceTimersByTimeAsync(RELAY_FEE_WAIT_MS);
    expect(asked.relay?.rate).toBe(3);
    const silent = ask();
    await settle(10);
    answer(null, 8);
    await settle(10);
    expect(silent).toEqual({ done: true, relay: undefined });
  });

  it('judges for a moment only, counted from the question', async () => {
    const { ask, answer } = setup();
    const asked = ask();
    await settle(10);
    answer(50, 7);
    await settle(10);
    expect(asked.relay?.judges()).toBe(true);
    jest.advanceTimersByTime(RELAY_FEE_VALID_MS);
    expect(asked.relay?.judges()).toBe(true);
    jest.advanceTimersByTime(1);
    expect(asked.relay?.judges()).toBe(false);
  });

  it('wakes every request up to the answered question of that blockchain, and no later or other one', async () => {
    const answers = new RelayFeeAnswers();
    const woken: string[] = [];
    const wait = (blockchain: string, id: string) =>
      void answers.until(blockchain, id, 60_000).then(() => woken.push(`${blockchain}:${id}`));
    wait('Bitcoin', '9');
    wait('Bitcoin', '10');
    wait('Bitcoin', '11');
    wait('BitcoinTestnet4', '9');
    for (const payload of [undefined, '', 'Bitcoin', 'Bitcoin:x', 'Bitcoin:10:1']) {
      answers.notify(payload);
    }
    await settle();
    expect(woken).toEqual([]);
    answers.notify('Bitcoin:10');
    await settle();
    expect(woken).toEqual(['Bitcoin:9', 'Bitcoin:10']);
    // The answer came before the request began to wait for it.
    wait('Bitcoin', '8');
    await settle();
    expect(woken).toEqual(['Bitcoin:9', 'Bitcoin:10', 'Bitcoin:8']);
    expect(jest.getTimerCount()).toBe(2);
  });
});
