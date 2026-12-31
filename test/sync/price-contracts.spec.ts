import { CONTRACTS } from '../../src/deuro-frankencoin/contracts';
import { PRICE_CURRENCIES, SOURCE_OUTDATED_MS } from '../../src/prices/price-periods';
import {
  CONTRACT_PRICE_INTERVAL_MS,
  CONTRACT_PRICE_JOB,
  CONTRACT_STATE_EVENT,
  ContractPrice,
  ContractPriceStore,
  MARKET_PRICES_EVENT,
  contractPriceJob,
  toDecimal,
} from '../../src/sync/prices/contract-prices';
import { HttpJsonClient } from '../../src/sync/prices/http-json';
import { AssetQuotes, PriceWriter } from '../../src/sync/prices/price-writer';
import { pricesModule } from '../../src/sync/prices/prices.module';
import { SyncContext } from '../../src/sync/sync-app';
import { MemoryLogger, RecordingDb } from './support/fakes';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const ago = (ms: number) => new Date(NOW - ms);
/** `price()` of FPS on Ethereum mainnet, as in test/sync/evm/deuro-frankencoin.spec.ts. */
const RAW = '1324061251906770474102';
const EXACT = '1324.061251906770474102';

describe('the exact decimal of a contract answer', () => {
  it.each([
    [RAW, 18, EXACT],
    ['1350000000000000000000', 18, '1350'],
    ['1500000000000000', 18, '0.0015'],
    ['1', 18, '0.000000000000000001'],
    ['42', 0, '42'],
  ])('%s with %d decimals is %s', (amount, decimals, expected) => {
    expect(toDecimal(amount, decimals)).toBe(expected);
  });
});

describe('ContractPriceStore', () => {
  const state = { asset: 'FPS', price: RAW, decimals: 18, time: ago(MINUTE).toISOString() };
  const times = { source_time: ago(30_000).toISOString(), synced_at: ago(10_000).toISOString() };
  const read = (rows: unknown[]) => {
    const db = new RecordingDb(() => rows);
    return { db, answer: new ContractPriceStore(db, false).read() };
  };

  it('reads the stored state of FPS, with the real and current market prices of the asset it counts in', async () => {
    const { db, answer } = read([
      { ...state, currency: 'chf', rate: 1.002, ...times },
      { ...state, currency: 'usd', rate: '1.25', ...times },
    ]);
    const rate = { sourceTime: ago(30_000), syncedAt: ago(10_000) };
    await expect(answer).resolves.toEqual({
      asset: 'FPS',
      price: EXACT,
      time: ago(MINUTE),
      rates: [
        { currency: 'chf', price: 1.002, ...rate },
        { currency: 'usd', price: 1.25, ...rate },
      ],
    });
    expect(db.calls).toHaveLength(1);
    // The state is that of this contract: its row in the list is found by the address the state is read from.
    expect(db.calls[0].params).toEqual([CONTRACTS.fps.address, PRICE_CURRENCIES, SOURCE_OUTDATED_MS]);
    expect(db.calls[0].sql).toContain('AND NOT q."simulated"');
    expect(db.calls[0].sql).toContain('f."price" <> s."empty_price"');
  });

  it('has no rates without a market price, and nothing without a state', async () => {
    const none = { currency: null, rate: null, source_time: null, synced_at: null };
    await expect(read([{ ...state, ...none }]).answer).resolves.toMatchObject({ price: EXACT, rates: [] });
    await expect(read([]).answer).resolves.toBeNull();
  });

  it.each([false, true])('stores the exact price of a newer block, simulated: %s', async (simulated) => {
    const db = new RecordingDb();
    await new ContractPriceStore(db, simulated).save({ asset: 'FPS', price: EXACT, time: ago(0), rates: [] });
    expect(db.calls[0].params).toEqual(['FPS', EXACT, ago(0), simulated]);
    expect(db.calls[0].sql).toContain('WHERE c."source_time" < EXCLUDED."source_time"');
  });
});

describe('the job of the contract prices', () => {
  function setup(contract: ContractPrice | null) {
    const state = { contract, now: NOW };
    const store = { read: jest.fn(async () => state.contract), save: jest.fn(async () => undefined) };
    const writer = {
      saveQuotes: jest.fn(async (_prices: readonly AssetQuotes[], _sync?: Date) => undefined),
      prune: jest.fn(async () => undefined),
    };
    const log = new MemoryLogger();
    return { state, store, writer, log, job: contractPriceJob(store, writer, log, () => state.now) };
  }
  const contract: ContractPrice = {
    asset: 'FPS',
    price: '1350',
    time: ago(20_000),
    rates: [
      { currency: 'chf', price: 1.002, sourceTime: ago(30_000), syncedAt: ago(5_000) },
      { currency: 'usd', price: 1.25, sourceTime: ago(10_000), syncedAt: ago(25_000) },
    ],
  };

  it('derives a price only in the currencies ZCHF has one in, each with the older of its two times', async () => {
    const { job, store, writer } = setup(contract);
    await expect(job.run()).resolves.toEqual({ lagSeconds: 20 });
    expect(store.save).toHaveBeenCalledWith(contract);
    expect(writer.saveQuotes.mock.calls).toEqual([
      [
        [
          { asset: 'FPS', quotes: [{ currency: 'chf', price: 1350 * 1.002 }], sourceTime: ago(30_000) },
          { asset: 'FPS', quotes: [{ currency: 'usd', price: 1350 * 1.25 }], sourceTime: ago(20_000) },
        ],
        // The oldest of the block and every sync of a market price it rests on.
        ago(25_000),
      ],
    ]);
  });

  it('lets the price grow old with the state of the contract, when that is read no longer', async () => {
    const { job, writer } = setup({ ...contract, time: ago(20 * MINUTE) });
    await job.run();
    expect(writer.saveQuotes.mock.calls[0][1]).toEqual(ago(20 * MINUTE));
  });

  it('stores the price in ZCHF alone while ZCHF has no market price, never one ZCHF as one franc', async () => {
    const { job, store, writer } = setup({ ...contract, rates: [] });
    await job.run();
    expect(store.save).toHaveBeenCalledTimes(1);
    expect(writer.saveQuotes).not.toHaveBeenCalled();
  });

  it('does nothing while no state is stored', async () => {
    const { job, store, writer } = setup(null);
    await expect(job.run()).resolves.toBeUndefined();
    expect(store.save).not.toHaveBeenCalled();
    expect(writer.prune).not.toHaveBeenCalled();
  });

  it('drops what is older than its period every ten minutes, not with every price', async () => {
    const { job, writer, state } = setup(contract);
    await job.run();
    state.now += CONTRACT_PRICE_INTERVAL_MS - 1;
    await job.run();
    // Four periods in three currencies; `all` keeps everything.
    expect(writer.prune).toHaveBeenCalledTimes(12);
    expect(writer.prune).toHaveBeenCalledWith('FPS', 'chf', '1d', NOW / 1000 - 86_400, 900);
    state.now += 1;
    await job.run();
    expect(writer.prune).toHaveBeenCalledTimes(24);
  });

  describe('as the safety net', () => {
    const STATE = CONTRACT_STATE_EVENT;
    const PRICES = MARKET_PRICES_EVENT;
    const at = (time: number, synced = time): ContractPrice => ({
      ...contract,
      time: new Date(time),
      rates: [{ currency: 'chf', price: 1, sourceTime: new Date(synced), syncedAt: new Date(synced) }],
    });
    const missed = (event: string, stored: number) => ({
      level: 'warn',
      message: 'contract price event missed',
      fields: { job: CONTRACT_PRICE_JOB, event, stored: new Date(stored).toISOString() },
    });

    it('logs each input it finds newer without its event, and stores it all the same', async () => {
      const { job, state, store, log } = setup(at(NOW));
      // What a start finds is caught up, not missed.
      await job.run();
      // Nothing new in the interval.
      await job.run();
      expect(log.entries).toEqual([]);
      state.contract = at(NOW + 1000);
      await job.run();
      expect(store.save).toHaveBeenLastCalledWith(state.contract);
      expect(log.entries).toEqual([missed(STATE, NOW + 1000), missed(PRICES, NOW + 1000)]);
      // Once each.
      await job.run();
      expect(log.entries).toHaveLength(2);
    });

    it('logs nothing for an input whose event came, and does not take one event for the other', async () => {
      const { job, state, log } = setup(at(NOW));
      await job.run();
      state.contract = at(NOW + 1000);
      job.triggered!(STATE);
      job.triggered!(PRICES);
      await job.run();
      expect(log.entries).toEqual([]);
      state.contract = at(NOW + 2000, NOW + 1000);
      job.triggered!(PRICES);
      await job.run();
      expect(log.entries).toEqual([missed(STATE, NOW + 2000)]);
    });

    it('waits for no event that comes while the run is still storing, or came before a run that failed', async () => {
      const { job, state, store, log } = setup(at(NOW));
      await job.run();
      state.contract = at(NOW + 1000, NOW);
      store.save.mockImplementationOnce(async () => job.triggered!(STATE));
      await job.run();
      state.contract = at(NOW + 2000, NOW);
      job.triggered!(STATE);
      store.save.mockRejectedValueOnce(new Error('database down'));
      await expect(job.run()).rejects.toThrow('database down');
      await job.run();
      expect(log.entries).toEqual([]);
    });

    it('logs the first state that comes without its event, but no market price it had not read before', async () => {
      const { job, state, log } = setup(null);
      await job.run();
      state.contract = at(NOW);
      await job.run();
      expect(log.entries).toEqual([missed(STATE, NOW)]);
      // The first market price of ZCHF.
      state.contract = { ...at(NOW), rates: [] };
      await job.run();
      state.contract = at(NOW);
      await job.run();
      expect(log.entries.slice(1)).toEqual([missed(PRICES, NOW)]);
    });
  });

  it('reads the current time by default, and is not part of /health', async () => {
    const { store, writer } = setup({ ...contract, time: new Date(Date.now() + MINUTE) });
    const job = contractPriceJob(store, writer, new MemoryLogger());
    expect([job.name, job.intervalMs, job.inHealth]).toEqual([CONTRACT_PRICE_JOB, CONTRACT_PRICE_INTERVAL_MS, false]);
    await expect(job.run()).resolves.toEqual({ lagSeconds: 0 });
  });
});

describe('the contract prices in the sync service', () => {
  afterEach(() => jest.restoreAllMocks());

  const env = {
    WALLET_PRICE_URL: 'https://prices.example/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd',
    WALLET_PRICE_HISTORY_URL: 'https://prices.example/coins/bitcoin/market_chart?vs_currency={currency}&days={days}',
    WALLET_PRICE_HOSTS: 'prices.example',
  };

  /** The module on `environment`, with a stored state of FPS and ZCHF at one franc and a half per ten. */
  async function module(environment: string) {
    const time = new Date();
    const answer = (sql: string) => {
      if (sql.includes('FROM "frankencoin_state"')) {
        const times = { time, source_time: time, synced_at: time };
        return [{ asset: 'FPS', price: RAW, decimals: 18, currency: 'chf', rate: 1.5, ...times }];
      }
      if (sql.includes('SELECT now()')) {
        return [{ now: time }];
      }
      return sql.includes('FROM "price_source"')
        ? [{ asset: 'ZCHF', market_id: 'frankencoin', simulated_usd: 1.25 }]
        : [];
    };
    const db = new RecordingDb(answer);
    const transaction = (work: (tx: RecordingDb) => Promise<unknown>) => work(db);
    const trigger = jest.fn();
    const value = {
      env,
      config: { environment },
      db: Object.assign(db, { transaction }),
      log: new MemoryLogger(),
      trigger,
    } as unknown as SyncContext;
    const { jobs } = await pricesModule(value);
    const run = (name: string) => jobs.find((job) => job.name === name)!.run();
    return { db, trigger, run };
  }

  it('are derived again as soon as the market prices are stored, without a request of their own', async () => {
    const seconds = Math.floor(Date.now() / 1000);
    const price = { chf: 1, eur: 1, usd: 1, last_updated_at: seconds };
    const getJson = jest
      .spyOn(HttpJsonClient.prototype, 'getJson')
      .mockResolvedValue({ bitcoin: price, frankencoin: price });
    const { trigger, run } = await module('prd');
    await run('price-quotes');
    expect(trigger).not.toHaveBeenCalledWith(CONTRACT_PRICE_JOB, expect.anything());
    await run('price-quotes-assets');
    expect(trigger).toHaveBeenLastCalledWith(CONTRACT_PRICE_JOB, MARKET_PRICES_EVENT);
    await run(CONTRACT_PRICE_JOB);
    expect(getJson).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['prd', false],
    ['dev', true],
    ['stg', true],
    ['loc', true],
  ])('are on %s simulated: %s, as the chain they come from', async (environment, simulated) => {
    const { db, run } = await module(environment);
    await run(CONTRACT_PRICE_JOB);
    const written = (table: string) => db.calls.find((call) => call.sql.includes(`INSERT INTO "${table}"`))!.params;
    expect(written('price_contract_quote')[3]).toBe(simulated);
    expect(written('price_quote')[2]).toEqual([Number(EXACT) * 1.5]);
    expect(written('price_quote')[4]).toBe(simulated);
    expect(written('price_point')[5]).toBe(simulated);
  });

  it('go into the price tables as derived ones: at the same source time too, and as the start of a series', async () => {
    const db = new RecordingDb((sql) => (sql.includes('SELECT now()') ? [{ now: ago(0) }] : []));
    const transaction = (work: (tx: RecordingDb) => Promise<unknown>) => work(db);
    const writer = new PriceWriter(Object.assign(db, { transaction }) as never);
    const quotes = [{ currency: 'chf' as const, price: 1350 }];
    await writer.saveQuotes([{ asset: 'FPS', quotes, sourceTime: ago(MINUTE) }], ago(5_000));
    const [, quote, , , points] = db.calls;
    expect(quote.sql).toContain('EXCLUDED."source_time" >= "price_quote"."source_time"');
    expect(quote.sql).toContain('least(now(), $6::timestamptz)');
    expect(quote.params).toEqual([['FPS'], ['chf'], [1350], [ago(MINUTE)], false, ago(5_000)]);
    expect(points.sql).toContain('least(now(), $7::timestamptz)');
    expect(points.sql).toContain('"price" = EXCLUDED."price"');
    expect(points.params).toEqual([
      Array(5).fill('FPS'),
      Array(5).fill('chf'),
      ['1d', '1w', '1m', '1y', 'all'],
      Array(5).fill(NOW / 1000 - 60),
      Array(5).fill(1350),
      false,
      ago(5_000),
    ]);
  });
});
