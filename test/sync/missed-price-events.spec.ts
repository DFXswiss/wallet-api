import { JobEvent, JobRunner } from '../../src/sync/job-runner';
import { JobStateStore } from '../../src/sync/job-state.store';
import { DeuroFrankencoinStore } from '../../src/sync/evm/deuro-frankencoin-store';
import { SyncMetrics } from '../../src/sync/metrics';
import {
  CONTRACT_PRICE_INTERVAL_MS,
  CONTRACT_PRICE_JOB,
  CONTRACT_STATE_EVENT,
  MARKET_PRICES_EVENT,
  contractStateMark,
} from '../../src/sync/prices/contract-prices';
import { HttpJsonClient } from '../../src/sync/prices/http-json';
import {
  ASSET_QUOTE_JOB,
  HISTORY_INTERVAL_MS,
  QUOTE_INTERVAL_MS,
  QUOTE_JOB,
  pricesModule,
} from '../../src/sync/prices/prices.module';
import { SyncContext } from '../../src/sync/sync-app';
import { MemoryLogger } from './support/fakes';

const NOW = 1_800_000_000_000;
const RAW = '1324061251906770474102';
const FRANKENCOIN = { equity: 1n, totalSupply: 1n, price: BigInt(RAW) };
/** The mark of the one state every block of these tests has. */
const MARK = contractStateMark(FRANKENCOIN);
const env = {
  WALLET_PRICE_URL: 'https://prices.example/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd',
  WALLET_PRICE_HISTORY_URL: 'https://prices.example/coins/bitcoin/market_chart?vs_currency={currency}&days={days}',
  WALLET_PRICE_HOSTS: 'prices.example',
};

type Handler = (sql: string, params: readonly unknown[], now: number) => Promise<unknown[]>;

/**
 * The jobs that start one another, as the sync service builds them, in its own runner with its own writers and stores,
 * over the few rows they pass on. Only the source and the database are stood in for, and a test loses events between them.
 */
describe('a start that never reaches a job of the prices', () => {
  let rows: { block: { height: number; time: Date } | null; zchfSynced: number | null; derived: number };
  let lost: (job: string, event?: JobEvent) => boolean;
  /** Runs before the write of a statement. */
  let before: (sql: string, params: readonly unknown[]) => Promise<void> | void;
  let log: MemoryLogger;
  let runner: JobRunner;
  let states: DeuroFrankencoinStore;

  const isZchf = (params: readonly unknown[]) => (params[0] as string[]).includes('ZCHF');
  const handle: Handler = async (sql, params, now) => {
    await before(sql, params);
    if (sql.includes('SELECT now()')) {
      return [{ now: new Date(now) }];
    }
    if (sql.includes('INSERT INTO "frankencoin_state"')) {
      rows.block = { height: params[4] as number, time: params[5] as Date };
    } else if (sql.startsWith('SELECT "height"')) {
      return [{ height: String(rows.block!.height), block_time: rows.block!.time }];
    } else if (sql.includes('INSERT INTO "price_quote"')) {
      if (isZchf(params)) {
        // The sync time of a market price is the time its answer was read at.
        rows.zchfSynced = (params[5] as Date[])[0].getTime();
      } else if ((params[0] as string[]).includes('FPS')) {
        rows.derived += 1;
      }
    } else if (sql.includes('INSERT INTO "price_contract_quote"')) {
      return [{ same: true }];
    } else if (sql.includes('pg_attribute')) {
      // The migrations of the asset prices have run.
      return [{}];
    } else if (sql.includes('FROM "frankencoin_state"')) {
      if (!rows.block) {
        return [];
      }
      const synced = rows.zchfSynced === null ? null : new Date(rows.zchfSynced);
      const rate = { currency: synced && 'chf', rate: 1, source_time: synced, synced_at: synced };
      const state = { asset: 'FPS', price: RAW, decimals: 18, empty: false, mark: MARK, time: rows.block.time };
      return [{ ...state, ...rate }];
    } else if (sql.includes('"price_source_request"')) {
      // The record of the requests notes each one and answers the time of the database.
      return [{ asked_at: new Date(now).toISOString(), read_at: new Date(now) }];
    } else if (sql.includes('FROM "price_source"')) {
      return [{ asset: 'ZCHF', market_id: 'frankencoin', simulated_usd: 1.25 }];
    }
    return [];
  };

  beforeEach(async () => {
    jest.useFakeTimers({ now: NOW });
    jest.spyOn(HttpJsonClient.prototype, 'getAnswer').mockImplementation(async () => {
      const price = { chf: 1, eur: 1, usd: 1, last_updated_at: Math.floor(Date.now() / 1000) };
      return { body: { bitcoin: price, frankencoin: price }, cache: 'fresh' };
    });
    rows = { block: null, zchfSynced: null, derived: 0 };
    lost = () => false;
    before = () => undefined;
    log = new MemoryLogger();
    const at = (now?: number) => ({
      query: (sql: string, params: readonly unknown[] = []) => handle(sql, params, now ?? Date.now()),
    });
    const transaction = (work: (tx: ReturnType<typeof at>) => Promise<unknown>) => work(at(Date.now()));
    const db = { ...at(), transaction } as unknown as SyncContext['db'];
    const trigger = (job: string, event?: JobEvent) => void (lost(job, event) || runner.trigger(job, event));
    const value = { env, config: { environment: 'prd' }, db, log, trigger } as unknown as SyncContext;
    const names = [QUOTE_JOB, ASSET_QUOTE_JOB, CONTRACT_PRICE_JOB];
    const jobs = (await pricesModule(value)).jobs.filter((job) => names.includes(job.name));
    runner = new JobRunner(jobs, new JobStateStore(db), new SyncMetrics(), log, 60_000);
    states = new DeuroFrankencoinStore(db);
    await block(1);
    runner.start();
    await pass(100);
  });
  afterEach(async () => {
    await runner.stop();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);
  /** Stores the contract state of a new block and tells of it, as `evm.Ethereum.deuro-frankencoin` does. */
  async function block(height: number) {
    const { time } = await states.save({ block: { height, time: new Date() }, frankencoin: FRANKENCOIN, savings: [] });
    const event = { name: CONTRACT_STATE_EVENT, at: time.getTime(), mark: MARK };
    if (!lost(CONTRACT_PRICE_JOB, event)) {
      runner.trigger(CONTRACT_PRICE_JOB, event);
    }
    return time.toISOString();
  }
  const logged = () =>
    log.entries.filter(({ message }) => message.includes('missed')).map(({ message, fields }) => [message, fields]);
  const missed = (event: string, stored: string) => [
    'contract price event missed',
    { job: CONTRACT_PRICE_JOB, event, stored },
  ];
  const lose = (name: string) => {
    lost = (job, event) => job === CONTRACT_PRICE_JOB && event?.name === name;
  };

  it('is logged never while every start arrives, for an hour of blocks and prices', async () => {
    const derived = rows.derived;
    for (let height = 2; height <= 300; height += 1) {
      await pass(12_000);
      await block(height);
    }
    await pass(100);
    expect(rows.derived - derived).toBeGreaterThan(299 + 119 - 60);
    expect(log.entries).toEqual([]);
  });

  it('is logged for a contract state that the start of the market prices finds', async () => {
    await pass(5000);
    lose(CONTRACT_STATE_EVENT);
    const time = await block(2);
    await pass(1000);
    expect(logged()).toEqual([]);
    const derived = rows.derived;
    await pass(QUOTE_INTERVAL_MS);
    expect(rows.derived).toBe(derived + 1);
    expect(logged()).toEqual([missed(CONTRACT_STATE_EVENT, time)]);
    // Once.
    await pass(QUOTE_INTERVAL_MS);
    expect(logged()).toHaveLength(1);
  });

  it('is logged for market prices that the start of a contract state finds, not for that state', async () => {
    lose(MARKET_PRICES_EVENT);
    await pass(QUOTE_INTERVAL_MS);
    expect(logged()).toEqual([]);
    const synced = new Date(rows.zchfSynced!).toISOString();
    await block(2);
    await pass(100);
    expect(logged()).toEqual([missed(MARKET_PRICES_EVENT, synced)]);
  });

  it('is logged for both when only the interval finds them', async () => {
    await pass(5000);
    lost = (job) => job === CONTRACT_PRICE_JOB;
    const time = await block(2);
    const derived = rows.derived;
    await pass(CONTRACT_PRICE_INTERVAL_MS - 10_000);
    expect(rows.derived).toBe(derived);
    // The prices as that run reads them: new ones are stored at about the same time.
    let synced = 0;
    before = (sql) => {
      if (sql.includes('FROM "frankencoin_state" AS f')) {
        synced = rows.zchfSynced!;
      }
    };
    await pass(10_000);
    expect(rows.derived).toBe(derived + 1);
    expect(logged()).toEqual([
      missed(CONTRACT_STATE_EVENT, time),
      missed(MARKET_PRICES_EVENT, new Date(synced).toISOString()),
    ]);
  });

  it('is logged though another state is stored and tells of itself while the run still writes', async () => {
    await pass(5000);
    lose(CONTRACT_STATE_EVENT);
    const time = await block(2);
    let write!: () => void;
    before = (sql) => {
      if (sql.includes('INSERT INTO "price_contract_quote"')) {
        before = () => undefined;
        return new Promise((resolve) => (write = resolve));
      }
    };
    await pass(QUOTE_INTERVAL_MS);
    lost = () => false;
    await block(3);
    write();
    await pass(100);
    // The state that did tell of itself is not blamed in the run after that.
    expect(logged()).toEqual([missed(CONTRACT_STATE_EVENT, time)]);
  });

  it.each(['price_contract_quote', 'price_quote'])(
    'is logged once when the run that finds the state cannot write %s, and stored by the next run',
    async (table) => {
      await pass(5000);
      lose(CONTRACT_STATE_EVENT);
      const time = await block(2);
      const derived = rows.derived;
      before = (sql, params) => {
        if (sql.includes(`INSERT INTO "${table}"`) && !(Array.isArray(params[0]) && !params[0].includes('FPS'))) {
          throw new Error('database down');
        }
      };
      await pass(QUOTE_INTERVAL_MS);
      expect(rows.derived).toBe(derived);
      expect(log.messages('error')).toEqual(['sync job failed']);
      before = () => undefined;
      await pass(QUOTE_INTERVAL_MS);
      expect(rows.derived).toBe(derived + 1);
      expect(logged()).toEqual([missed(CONTRACT_STATE_EVENT, time)]);
    },
  );

  it('is logged for an answer of the source that only the interval stores', async () => {
    lost = (job) => job === ASSET_QUOTE_JOB;
    const synced = rows.zchfSynced;
    await pass(HISTORY_INTERVAL_MS - 1000);
    expect(rows.zchfSynced).toBe(synced);
    expect(logged()).toEqual([]);
    await pass(2000);
    expect(rows.zchfSynced).toBeGreaterThan(synced!);
    expect(logged()).toEqual([['price answer event missed', { job: ASSET_QUOTE_JOB }]]);
  });

  it('is logged for an answer though the start of a newer one comes while it is stored', async () => {
    lost = (job) => job === ASSET_QUOTE_JOB;
    let write!: () => void;
    before = (sql, params) => {
      if (sql.includes('INSERT INTO "price_quote"') && isZchf(params)) {
        before = () => undefined;
        return new Promise((resolve) => (write = resolve));
      }
    };
    await pass(HISTORY_INTERVAL_MS + 1000);
    lost = () => false;
    await pass(QUOTE_INTERVAL_MS);
    expect(logged()).toEqual([]);
    write();
    await pass(1000);
    expect(logged()).toEqual([['price answer event missed', { job: ASSET_QUOTE_JOB }]]);
  });
});
