import { CONTRACTS } from '../../src/deuro-frankencoin/contracts';
import { PRICE_CURRENCIES, SOURCE_OUTDATED_MS } from '../../src/prices/price-periods';
import type { Queryable } from '../../src/sync/database';
import {
  CONTRACT_PRICE_ADVISORY_LOCK,
  CONTRACT_PRICE_INTERVAL_MS,
  CONTRACT_PRICE_JOB,
  CONTRACT_STATE_EVENT,
  ContractPrice,
  ContractPriceStore,
  ContractWrite,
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

  describe('accepting what was derived', () => {
    const none = { currency: null, rate: null, source_time: null, synced_at: null };
    const known: ContractPrice = { asset: 'FPS', price: EXACT, time: ago(MINUTE), rates: [] };
    /** Accepts `contract` in a transaction that reads `rows` as the stored state, and `same` from the write. */
    const accept = (simulated: boolean, rows: unknown[], contract = known, same = true) => {
      const tx = new RecordingDb((sql) => {
        if (sql.includes('FROM "frankencoin_state"')) {
          return rows;
        }
        return sql.includes('INSERT INTO "price_contract_quote"') ? [{ same }] : [];
      });
      return { tx, answer: new ContractPriceStore(new RecordingDb(), simulated).accept(tx, contract) };
    };

    it.each([false, true])('stores the exact price of the block under the lock, simulated: %s', async (simulated) => {
      const { tx, answer } = accept(simulated, [{ ...state, ...none }]);
      await expect(answer).resolves.toBe('stored');
      // The lock, the stored state read again, the write: all in the transaction of the derived prices.
      expect(tx.calls.map((call) => call.params)).toEqual([
        [CONTRACT_PRICE_ADVISORY_LOCK],
        [CONTRACTS.fps.address, PRICE_CURRENCIES, SOURCE_OUTDATED_MS],
        ['FPS', EXACT, ago(MINUTE), simulated],
      ]);
      expect(tx.calls[0].sql).toContain('pg_advisory_xact_lock');
      // A later block replaces the stored answer, and so does another answer of the same block time.
      expect(tx.calls[2].sql).toContain('WHERE c."source_time" < EXCLUDED."source_time" OR (c."source_time" =');
      expect(tx.calls[2].sql).toContain('c."price" <> EXCLUDED."price" OR c."simulated" <> EXCLUDED."simulated"');
    });

    it.each<[string, unknown[]]>([
      ['the state is of a later block', [{ ...state, ...none, time: ago(0).toISOString() }]],
      ['the contract answers another price', [{ ...state, ...none, price: '1' }]],
      ['a market price is there that was not read', [{ ...state, currency: 'chf', rate: 1, ...times }]],
      ['no state is stored any more', []],
    ])('stores nothing once %s', async (_case, rows) => {
      const { tx, answer } = accept(false, rows);
      await expect(answer).resolves.toBe('replaced');
      expect(tx.calls).toHaveLength(2);
    });

    it.each<[string, Partial<typeof times & { rate: number }>]>([
      ['price', { rate: 1.003 }],
      ['source time', { source_time: ago(20_000).toISOString() }],
      ['sync time', { synced_at: ago(0).toISOString() }],
    ])('stores nothing once a market price has another %s than the one read', async (_case, change) => {
      const rate = { currency: 'chf' as const, price: 1.002, sourceTime: ago(30_000), syncedAt: ago(10_000) };
      const stored = { ...state, currency: 'chf', rate: 1.002, ...times };
      const contract = { ...known, rates: [rate] };
      await expect(accept(false, [stored], contract).answer).resolves.toBe('stored');
      await expect(accept(false, [{ ...stored, ...change }], contract).answer).resolves.toBe('replaced');
    });

    it('says when the stored answer of the contract is of a later block than the state', async () => {
      await expect(accept(false, [{ ...state, ...none }], known, false).answer).resolves.toBe('older');
    });
  });
});

describe('the job of the contract prices', () => {
  function setup(contract: ContractPrice | null) {
    const state = { contract, now: NOW };
    const store = {
      read: jest.fn(async () => state.contract),
      accept: jest.fn(async (_tx: Queryable, _read: ContractPrice): Promise<ContractWrite> => 'stored'),
    };
    const tx = new RecordingDb();
    const writer = {
      saveGuarded: jest.fn(
        async (_prices: readonly AssetQuotes[], _sync: Date, guard: (tx: Queryable) => Promise<boolean>) => guard(tx),
      ),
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
    expect(store.accept.mock.calls).toEqual([[expect.anything(), contract]]);
    expect(writer.saveGuarded.mock.calls).toEqual([
      [
        [
          { asset: 'FPS', quotes: [{ currency: 'chf', price: 1350 * 1.002 }], sourceTime: ago(30_000) },
          { asset: 'FPS', quotes: [{ currency: 'usd', price: 1350 * 1.25 }], sourceTime: ago(20_000) },
        ],
        // The oldest of the block and every sync of a market price it rests on.
        ago(25_000),
        expect.any(Function),
      ],
    ]);
  });

  it('lets the price grow old with the state of the contract, when that is read no longer', async () => {
    const { job, writer } = setup({ ...contract, time: ago(20 * MINUTE) });
    await job.run();
    expect(writer.saveGuarded.mock.calls[0][1]).toEqual(ago(20 * MINUTE));
  });

  it('stores the price in ZCHF alone while ZCHF has no market price, never one ZCHF as one franc', async () => {
    const { job, store, writer } = setup({ ...contract, rates: [] });
    await job.run();
    expect(store.accept).toHaveBeenCalledTimes(1);
    expect(writer.saveGuarded.mock.calls[0][0]).toEqual([]);
  });

  it('does nothing while no state is stored', async () => {
    const { job, store, writer } = setup(null);
    await expect(job.run()).resolves.toBeUndefined();
    expect(store.accept).not.toHaveBeenCalled();
    expect(writer.prune).not.toHaveBeenCalled();
  });

  it.each<ContractWrite>(['replaced', 'older'])(
    'ends its run when what it read was %s, and leaves the price to the run of what is stored',
    async (written) => {
      const { job, store, writer } = setup(contract);
      store.accept.mockResolvedValue(written);
      await expect(job.run()).resolves.toEqual({ lagSeconds: 20 });
      await expect(writer.saveGuarded.mock.results[0].value).resolves.toBe(false);
    },
  );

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

  it('logs the first state that comes without its event, but no market price it had not read before', async () => {
    const { job, state, log } = setup(null);
    const missed = (event: string, stored: Date) => ({
      level: 'warn',
      message: 'contract price event missed',
      fields: { job: CONTRACT_PRICE_JOB, event, stored: stored.toISOString() },
    });
    await job.run();
    state.contract = contract;
    await job.run();
    expect(log.entries).toEqual([missed(CONTRACT_STATE_EVENT, contract.time)]);
    // The first market price of ZCHF.
    state.contract = { ...contract, rates: [] };
    await job.run();
    state.contract = contract;
    await job.run();
    expect(log.entries.slice(1)).toEqual([missed(MARKET_PRICES_EVENT, ago(5_000))]);
  });

  it('keeps a bounded number of the events it finds no input for, the newest ones', async () => {
    const { job, state, log } = setup(contract);
    await job.run();
    const at = (time: number) => ({ name: CONTRACT_STATE_EVENT, at: time });
    job.triggered!(at(NOW + 1));
    for (let index = 2; index <= 101; index += 1) {
      job.triggered!(at(NOW + index));
    }
    // A trigger without an event tells of nothing.
    job.triggered!();
    state.contract = { ...contract, time: new Date(NOW + 1) };
    await job.run();
    expect(log.messages()).toEqual(['contract price event missed']);
    state.contract = { ...contract, time: new Date(NOW + 2) };
    await job.run();
    expect(log.entries).toHaveLength(1);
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
      if (sql.includes('INSERT INTO "price_contract_quote"')) {
        return [{ same: true }];
      }
      if (sql.includes('pg_attribute')) {
        // The migrations of the asset prices have run.
        return [{}];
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
    return { db, trigger, run, time };
  }

  it('are derived again as soon as the market prices are stored, without a request of their own', async () => {
    const seconds = Math.floor(Date.now() / 1000);
    const price = { chf: 1, eur: 1, usd: 1, last_updated_at: seconds };
    const getJson = jest
      .spyOn(HttpJsonClient.prototype, 'getJson')
      .mockResolvedValue({ bitcoin: price, frankencoin: price });
    const { trigger, run, time } = await module('prd');
    await run('price-quotes');
    expect(trigger).not.toHaveBeenCalledWith(CONTRACT_PRICE_JOB, expect.anything());
    await run('price-quotes-assets');
    // Told by the time the answer was read at, which is the sync time of the rows.
    expect(trigger).toHaveBeenLastCalledWith(CONTRACT_PRICE_JOB, { name: MARKET_PRICES_EVENT, at: time.getTime() });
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
