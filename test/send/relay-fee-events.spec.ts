import { MODULE_METADATA } from '@nestjs/common/constants';
import { DataSource } from 'typeorm';
import { RELAY_FEE_WAIT_MS } from '../../src/bitcoin/bitcoin-limits';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { BitcoinModule } from '../../src/bitcoin/bitcoin.module';
import { RelayFeeAnswers } from '../../src/bitcoin/relay-fee-answers';
import { RELAY_FEE_LISTEN_OPTIONS, RelayFeeEvents } from '../../src/bitcoin/relay-fee-events';
import { RELAY_FEE_ANSWER_CHANNEL } from '../../src/bitcoin/relay-fee-request';
import { WalletFamilies } from '../../src/config/wallet-families';
import { FakeConnectionSource, FakeListenClient, settle } from '../live-events/live-events.fixtures';
import { allFamiliesOff, allFamiliesOn } from '../wallet-families.fixtures';

const BLOCKCHAIN = 'Bitcoin';

/** The listener of the answers on a fake connection, and a store that waits for them; its questions count from 7. */
function setup(families = allFamiliesOn()) {
  const source = new FakeConnectionSource();
  const answers = new RelayFeeAnswers();
  const log = { log: jest.fn(), warn: jest.fn() };
  const events = new RelayFeeEvents(families, source, answers, log);
  const database = {
    next: 7,
    stored: { rate: 50, answered: 6 },
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes('INSERT INTO "btc_relay_fee_request"')) {
        return [{ id: String(database.next++), notified: true }];
      }
      return database.stored.answered >= Number(params[1]) ? [{ rate: database.stored.rate }] : [];
    },
  };
  const store = new BitcoinSendStore(database as unknown as DataSource, answers);
  const ask = () => {
    const asked = { done: false, rate: undefined as number | undefined };
    void store.relayFeeNow(BLOCKCHAIN).then((relay) => Object.assign(asked, { done: true, rate: relay?.rate }));
    return asked;
  };
  /** The sync service stores the answer and notifies it on the connection of now. */
  const answer = (rate: number, answered: number) => {
    database.stored = { rate, answered };
    source.last.notify(`${BLOCKCHAIN}:${answered}`, RELAY_FEE_ANSWER_CHANNEL);
  };
  return { source, log, events, ask, answer };
}

describe('RelayFeeEvents', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('listens on the channel of the answers alone and wakes the request with its answer', async () => {
    const { source, events, ask, answer } = setup();
    events.onModuleInit();
    await settle(10);
    expect(events.listening).toBe(true);
    expect(source.last.queries).toEqual([`LISTEN "${RELAY_FEE_ANSWER_CHANNEL}"`]);
    const asked = ask();
    await settle(10);
    source.last.notify(`${BLOCKCHAIN}:7`);
    await settle(10);
    expect(asked.done).toBe(false);
    answer(2.5, 7);
    await settle(10);
    expect(asked).toEqual({ done: true, rate: 2.5 });
    events.onModuleDestroy();
    expect(events.listening).toBe(false);
    expect(source.released).toHaveLength(1);
  });

  it.each<[string, (client: FakeListenClient) => void, string]>([
    ['ends', (client) => client.emit('error', new Error('terminated')), 'terminated'],
    ['delivers no notification', (client) => (client.silent = true), 'ping timed out'],
    ['answers nothing any more', (client) => (client.hang = client.silent = true), 'ping timed out'],
  ])(
    'notices a connection that %s, takes no older answer meanwhile, and listens again',
    async (_label, fail, reason) => {
      const { source, log, events, ask, answer } = setup();
      events.onModuleInit();
      await settle(10);
      fail(source.last);
      // The rate stored before the question is there, and no answer arrives: none, once the wait is over.
      const unanswered = ask();
      await jest.advanceTimersByTimeAsync(RELAY_FEE_WAIT_MS);
      expect(unanswered).toEqual({ done: true, rate: undefined });
      // Its own answer is stored, and the notification is lost: read at the end of the wait.
      const missed = ask();
      await settle(10);
      answer(3, 8);
      await jest.advanceTimersByTimeAsync(RELAY_FEE_WAIT_MS);
      expect(missed).toEqual({ done: true, rate: 3 });

      const { pingMs, pingTimeoutMs, minBackoffMs } = RELAY_FEE_LISTEN_OPTIONS;
      await jest.advanceTimersByTimeAsync(pingMs + pingTimeoutMs + minBackoffMs);
      await settle(10);
      expect(log.warn.mock.calls).toEqual([[`relay fee answer listener lost: ${reason}`]]);
      expect(source.clients).toHaveLength(2);
      expect(events.listening).toBe(true);
      // The new connection wakes a request again, before its wait is over, and only with the answer to its own question.
      const again = ask();
      await settle(10);
      answer(3, 8);
      await settle(10);
      expect(again.done).toBe(false);
      answer(4, 9);
      await settle(10);
      expect(again).toEqual({ done: true, rate: 4 });
      events.onModuleDestroy();
    },
  );

  it('takes no connection while the family bitcoin is off', async () => {
    const { source, events } = setup(allFamiliesOff());
    events.onModuleInit();
    await settle(10);
    expect(source.clients).toHaveLength(0);
    events.onModuleDestroy();
  });

  it('feeds the instance the Bitcoin routes wait on', () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, BitcoinModule) as any[];
    const listener = providers.find((entry) => entry.provide === RelayFeeEvents);
    expect(providers).toEqual(expect.arrayContaining([BitcoinSendStore, RelayFeeAnswers]));
    expect(Reflect.getMetadata('design:paramtypes', BitcoinSendStore)).toEqual([DataSource, RelayFeeAnswers]);
    expect(listener.inject).toEqual([WalletFamilies, DataSource, RelayFeeAnswers]);
    const events = listener.useFactory(allFamiliesOn(), {} as DataSource, new RelayFeeAnswers());
    expect(events).toBeInstanceOf(RelayFeeEvents);
    expect(events.listening).toBe(false);
  });
});
