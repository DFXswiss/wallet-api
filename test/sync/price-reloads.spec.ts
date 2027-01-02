import { SyncDatabase } from '../../src/sync/database';
import type { JobEvent } from '../../src/sync/job-runner';
import { SyncMetrics } from '../../src/sync/metrics';
import { UNLIMITED } from '../../src/sync/prices/history-budget';
import { HttpJsonClient } from '../../src/sync/prices/http-json';
import { quotesUrl } from '../../src/sync/prices/market-source';
import { readPriceSyncConfig } from '../../src/sync/prices/price-config';
import {
  NO_RELOADS,
  PendingPriceReload,
  PriceReloadSyncStore,
  PriceReloads,
  RELOAD_BOUND_MS,
  ReloadRun,
  ReloadSight,
} from '../../src/sync/prices/price-reloads';
import { PriceSchema } from '../../src/sync/prices/price-schema';
import { PriceSimulator } from '../../src/sync/prices/price-simulator';
import { AssetQuotes, PriceSource, PriceWriter } from '../../src/sync/prices/price-writer';
import {
  ASSET_QUOTE_JOB,
  QUOTE_INTERVAL_MS,
  QUOTE_JOB,
  SOURCES_TIMEOUT_MS,
  priceJobs,
  pricesModuleWith,
} from '../../src/sync/prices/prices.module';
import { SOURCE_CACHE_MS, SOURCE_REQUEST_MS, requestKey } from '../../src/sync/prices/source-requests';
import type { SyncContext } from '../../src/sync/sync-app';
import { FakeListenClient, MemoryLogger, MemoryRequests, RecordingDb } from './support/fakes';

const NOW = 1_800_000_000_000;
const ENV = {
  WALLET_PRICE_URL: 'https://prices.example/api/v3/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd',
  WALLET_PRICE_HISTORY_URL:
    'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency={currency}&days={days}',
  WALLET_PRICE_HOSTS: 'prices.example',
};
const BTC: PriceSource = { asset: 'btc', marketId: 'bitcoin', simulatedUsd: 88_000 };
const ETH: PriceSource = { asset: 'ETH', marketId: 'ethereum', simulatedUsd: 3000 };
const every = (price: number) => ({ chf: price, eur: price, usd: price, last_updated_at: NOW / 1000 });
const ANSWER = { bitcoin: every(88_000), ethereum: every(3000) };
const REQUEST = 'a'.repeat(64);

describe('the store of the price reloads in the sync service', () => {
  it('reads the pending reloads by the time of their request, and nothing else with them', async () => {
    // The driver gives a float8 as a number and may give it as text.
    const db = new RecordingDb(() => [
      { key: '1700000000000250', requestedAt: 1_700_000_000_000.25 },
      { key: '1700000000000500', requestedAt: '1700000000000.5' },
    ]);
    await expect(new PriceReloadSyncStore(db).pending()).resolves.toEqual([
      { key: '1700000000000250', requestedAt: 1_700_000_000_000.25 },
      { key: '1700000000000500', requestedAt: 1_700_000_000_000.5 },
    ]);
    expect(db.calls).toHaveLength(1);
    const [{ sql, params }] = db.calls;
    expect(params).toEqual([]);
    expect(sql).toContain('FROM "asset_price_reload" WHERE "done_at" IS NULL ORDER BY "requested_at"');
    // The statement of every run names no other table.
    expect(sql).not.toMatch(/price_source|price_quote/);
  });

  it('reads the record of the URL, the stored prices and the clock in one statement', async () => {
    const db = new RecordingDb(() => [
      { now: '1700000000500.25', answeredAt: 1_699_999_990_000, askedAt: null, prices: 'abc' },
    ]);
    await expect(new PriceReloadSyncStore(db).sight(REQUEST)).resolves.toEqual({
      now: 1_700_000_000_500.25,
      answeredAt: 1_699_999_990_000,
      askedAt: null,
      prices: 'abc',
    });
    expect(db.calls).toHaveLength(1);
    const [{ sql, params }] = db.calls;
    expect(params).toEqual([REQUEST]);
    expect(sql).toContain('clock_timestamp()');
    expect(sql).toContain('FROM "price_source_request" WHERE "request" = $1');
    // The prices the source is asked for, not those derived from a contract.
    expect(sql).toContain('FROM "price_quote"');
    expect(sql).toContain(`WHERE s."source" = 'market'`);
  });

  it('reads no record for a source without a cache', async () => {
    const db = new RecordingDb(() => [{ now: 5, answeredAt: null, askedAt: '4.5', prices: '' }]);
    await expect(new PriceReloadSyncStore(db).sight(null)).resolves.toEqual({
      now: 5,
      answeredAt: null,
      askedAt: 4.5,
      prices: '',
    });
    expect(db.calls[0].params).toEqual([null]);
  });

  it('reads the stored prices as the same value again', async () => {
    const db = new RecordingDb(() => [{ prices: 'abc' }]);
    const store = new PriceReloadSyncStore(db);
    await expect(store.prices()).resolves.toBe('abc');
    await store.sight(null);
    const value = (sql: string) => sql.slice(sql.indexOf('SELECT coalesce(md5('), sql.lastIndexOf(') AS "prices"'));
    expect(value(db.calls[0].sql)).toContain('q."source_time"');
    expect(value(db.calls[1].sql)).toBe(value(db.calls[0].sql));
  });

  it('ends only the named reloads that still wait, with their result, and answers which', async () => {
    const db = new RecordingDb(() => [{ key: '5' }]);
    const store = new PriceReloadSyncStore(db);
    await expect(store.end(['5', '6'], 'changed', null)).resolves.toEqual(['5']);
    await store.end(['7'], 'failed', 'limit');
    expect(db.calls[0].sql).toContain(
      'UPDATE "asset_price_reload" SET "done_at" = clock_timestamp(), "result" = $2, "reason" = $3',
    );
    expect(db.calls[0].sql).toContain('WHERE "done_at" IS NULL AND');
    expect(db.calls[0].sql).toContain('= ANY($1::text[])');
    expect(db.calls.map(({ params }) => params)).toEqual([
      [['5', '6'], 'changed', null],
      [['7'], 'failed', 'limit'],
    ]);
  });
});

describe('the price reloads and the answers of the source', () => {
  /** A request of one second before the first run that finds it. */
  const ASKED = NOW - 1000;

  function tracker() {
    const read: { pending: PendingPriceReload[]; sight: ReloadSight }[] = [];
    const store = {
      pending: jest.fn(async () => read[0].pending),
      sight: jest.fn(async (_request: string | null) => read[0].sight),
      prices: jest.fn(async () => 'before'),
      end: jest.fn(async (keys: readonly string[], _result: string, _reason: string | null) => [...keys]),
    };
    const log = new MemoryLogger();
    const reloads = new PriceReloads(store, log, QUOTE_JOB);
    /** What a run at `now` reads, and which reloads its answer ends. */
    const open = async (now: number, found: Partial<ReloadSight> & { pending?: PendingPriceReload[] } = {}) => {
      const { pending = [{ key: '20', requestedAt: ASKED }], ...sight } = found;
      read[0] = { pending, sight: { now, answeredAt: null, askedAt: null, prices: 'before', ...sight } };
      return reloads.open(REQUEST);
    };
    return { store, log, reloads, open };
  }
  const ended = (reloads: number, reason: string) => ({
    level: 'warn',
    message: 'price reloads ended without a comparison',
    fields: { job: QUOTE_JOB, reloads, reason },
  });

  it('ends a reload with the next answer that is read after it and not from a cache filled before it', async () => {
    const { store, log, reloads, open } = tracker();
    // The newest answer of the URL was read 10 s before the first run that finds the reload: the cache of the proxy may
    // hold it for another 50 s.
    const answeredAt = NOW - 10_000;
    await expect(open(NOW, { answeredAt })).resolves.toEqual({ reloads: [], prices: 'before' });
    // The answer of that run was read after the request, but the proxy may have taken it from that cache: the time from
    // which a request is a comparison for the reload does not move with it.
    await expect(open(NOW + 30_000, { answeredAt: NOW + 200 })).resolves.toEqual({ reloads: [], prices: 'before' });
    expect(store.end).not.toHaveBeenCalled();
    // The first run after that cache is gone asks the source, or a cache that was filled after the request.
    const run = await open(answeredAt + SOURCE_CACHE_MS, { answeredAt: NOW + 30_200, prices: 'stored' });
    expect(run).toEqual({ reloads: ['20'], prices: 'stored' });
    // Nothing ends before the prices of the answer are stored.
    expect(store.end).not.toHaveBeenCalled();
    store.prices.mockResolvedValueOnce('stored anew');
    await reloads.complete(run);
    expect(store.end.mock.calls).toEqual([[['20'], 'changed', null]]);
    expect(store.sight.mock.calls).toEqual([[REQUEST], [REQUEST], [REQUEST]]);
    expect(log.entries).toEqual([]);
  });

  it('reads the reloads alone while nobody asked', async () => {
    const { store, open } = tracker();
    await expect(open(NOW, { pending: [] })).resolves.toBe(NO_RELOADS);
    expect(store.pending).toHaveBeenCalledTimes(1);
    expect(store.sight).not.toHaveBeenCalled();
  });

  it('ends it as unchanged when the stored prices are those from before the source was asked', async () => {
    const { store, reloads, open } = tracker();
    const run = await open(NOW, { prices: 'same' });
    store.prices.mockResolvedValueOnce('same');
    await reloads.complete(run);
    expect(store.end.mock.calls).toEqual([[['20'], 'unchanged', null]]);
  });

  it.each([
    ['one millisecond before the cache is gone', SOURCE_CACHE_MS - 1, []],
    ['when the cache is gone', SOURCE_CACHE_MS, ['20']],
  ])('does not end a reload with an answer that was read before it: %s', async (_case, age, reloads) => {
    const { open } = tracker();
    expect((await open(NOW, { answeredAt: NOW - age })).reloads).toEqual(reloads);
  });

  it('ends a reload with the next answer where nothing can come from a cache', async () => {
    // No answer of the URL was ever read, or the source has no cache (the record of no URL is read).
    const { open } = tracker();
    expect((await open(NOW)).reloads).toEqual(['20']);
  });

  it('counts a request to the URL that is under way as answered at the latest it can be', async () => {
    const first = tracker();
    const askedAt = NOW - 5000;
    const from = askedAt + SOURCE_REQUEST_MS + SOURCE_CACHE_MS;
    expect((await first.open(NOW, { answeredAt: NOW - 2 * SOURCE_CACHE_MS, askedAt })).reloads).toEqual([]);
    expect((await first.open(from - 1)).reloads).toEqual([]);
    expect((await first.open(from)).reloads).toEqual(['20']);
    // A request that began longer ago than one can take is over: its note was left by a process that stopped.
    const second = tracker();
    const stale = { answeredAt: NOW - 2 * SOURCE_CACHE_MS, askedAt: NOW - SOURCE_REQUEST_MS };
    expect((await second.open(NOW, stale)).reloads).toEqual(['20']);
  });

  it('keeps the time of each reload apart, and that of a reload only while it is pending', async () => {
    const { open } = tracker();
    const other = { key: '30', requestedAt: NOW + 29_000 };
    await open(NOW, { answeredAt: NOW - 10_000 });
    // A reload that is first found later waits for the cache of the answer that was read before that.
    const later = await open(NOW + 50_000, {
      pending: [{ key: '20', requestedAt: ASKED }, other],
      answeredAt: NOW + 30_000,
    });
    expect(later.reloads).toEqual(['20']);
    // The account asked again, so 20 is gone; under the same name it would be judged anew.
    await open(NOW + 60_000, { pending: [other], answeredAt: NOW + 50_100 });
    const again = { pending: [{ key: '20', requestedAt: NOW + 60_500 }, other], answeredAt: NOW + 50_100 };
    expect((await open(NOW + 61_000, again)).reloads).toEqual([]);
    expect((await open(NOW + 90_000, { pending: [other], answeredAt: NOW + 61_000 })).reloads).toEqual(['30']);
  });

  it('ends a reload as failed when no such answer came within the bound: the source answered, but not anew', async () => {
    const { store, log, open } = tracker();
    const answeredAt = ASKED + RELOAD_BOUND_MS - 100;
    // At the bound it still waits.
    await expect(open(ASKED + RELOAD_BOUND_MS, { answeredAt })).resolves.toEqual({ reloads: [], prices: 'before' });
    expect(store.end).not.toHaveBeenCalled();
    await expect(open(ASKED + RELOAD_BOUND_MS + 1, { answeredAt })).resolves.toEqual({ reloads: [], prices: 'before' });
    expect(store.end.mock.calls).toEqual([[['20'], 'failed', 'limit']]);
    expect(log.entries).toEqual([ended(1, 'limit')]);
  });

  it.each([
    ['never', null],
    ['not since the request', ASKED],
  ])('ends a reload as failed when the source answered %s within the bound', async (_case, answeredAt) => {
    const { store, log, open } = tracker();
    const run = await open(ASKED + RELOAD_BOUND_MS + 1, { answeredAt });
    // Also where this run would have been a comparison: the bound is what the account was told.
    expect(run.reloads).toEqual([]);
    expect(store.end.mock.calls).toEqual([[['20'], 'failed', 'source_failed']]);
    expect(log.entries).toEqual([ended(1, 'source_failed')]);
  });

  it('ends in one run what is over with its reason and serves what is due', async () => {
    const { store, open } = tracker();
    const now = NOW + RELOAD_BOUND_MS;
    const run = await open(now, {
      pending: [
        { key: '10', requestedAt: now - RELOAD_BOUND_MS - 2 },
        { key: '11', requestedAt: now - RELOAD_BOUND_MS - 1 },
        { key: '20', requestedAt: now - 1000 },
      ],
      answeredAt: now - RELOAD_BOUND_MS - 1,
    });
    expect(run.reloads).toEqual(['20']);
    expect(store.end.mock.calls).toEqual([
      [['11'], 'failed', 'source_failed'],
      [['10'], 'failed', 'limit'],
    ]);
  });

  it('leaves room in the bound for a cache lifetime, a request under way and two intervals of the quote job', () => {
    expect(RELOAD_BOUND_MS).toBe(180_000);
    expect(RELOAD_BOUND_MS).toBeGreaterThan(SOURCE_CACHE_MS + SOURCE_REQUEST_MS + 2 * QUOTE_INTERVAL_MS);
  });

  it('asks the database for nothing when no reload is to end', async () => {
    const { store, reloads } = tracker();
    await reloads.complete(NO_RELOADS);
    expect(store.prices).not.toHaveBeenCalled();
    expect(store.end).not.toHaveBeenCalled();
  });

  it.each([
    ['an error', new Error('database down'), 'database down'],
    ['anything else', 'gone', 'gone'],
  ])('never fails when the reloads cannot be ended with %s: they stay pending', async (_case, failure, error) => {
    const { store, log, reloads, open } = tracker();
    const run = await open(NOW);
    store.end.mockRejectedValueOnce(failure);
    await expect(reloads.complete(run)).resolves.toBeUndefined();
    expect(log.entries).toEqual([
      { level: 'warn', message: 'price reloads not ended', fields: { job: QUOTE_JOB, error } },
    ]);
    // The next run ends them, also when the stored prices cannot be read first.
    store.prices.mockRejectedValueOnce(failure);
    await expect(reloads.complete(await open(NOW + 30_000))).resolves.toBeUndefined();
    await reloads.complete(await open(NOW + 60_000));
    expect(store.end).toHaveBeenLastCalledWith(['20'], 'unchanged', null);
    // Nor does a reload that cannot be ended as failed stop the run.
    store.end.mockRejectedValueOnce(failure);
    await expect(open(ASKED + RELOAD_BOUND_MS + 1)).resolves.toEqual({ reloads: [], prices: 'before' });
  });
});

describe('the quote job with reloads', () => {
  const config = readPriceSyncConfig(ENV)!;
  const RUN: ReloadRun = { reloads: ['7'], prices: 'p7' };

  function setup(sources: PriceSource[] = [BTC, ETH]) {
    const clock = NOW;
    const client = { getJson: jest.fn(async (): Promise<unknown> => ANSWER) };
    const writer = {
      sources: jest.fn(async () => sources),
      saveQuotes: jest.fn(async (_prices: readonly AssetQuotes[]) => new Date(clock)),
      series: jest.fn(async () => []),
      addPoints: jest.fn(async () => undefined),
      prune: jest.fn(async () => undefined),
      dropOtherSource: jest.fn(async () => undefined),
    };
    const reloads = {
      open: jest.fn(async (_url: URL): Promise<ReloadRun> => RUN),
      complete: jest.fn(async (_run: ReloadRun) => undefined),
    };
    const requests = new MemoryRequests(() => clock);
    const log = new MemoryLogger();
    const job = (name: string) => jobs.find((entry) => entry.name === name)!;
    const retry = jest.fn((name: string, _afterMs: number, event?: JobEvent) => job(name).triggered?.(event));
    const jobs = priceJobs(config, client, writer, {
      budget: UNLIMITED,
      requests,
      log,
      retry,
      reloads,
      now: () => clock,
    });
    return { client, writer, reloads, requests, log, job };
  }

  it('reads the reloads before it asks the source, and ends them once the prices of every asset are stored', async () => {
    const { client, writer, reloads, requests, job, log } = setup();
    const order: string[] = [];
    reloads.open.mockImplementation(async () => {
      order.push('opened');
      return RUN;
    });
    client.getJson.mockImplementation(async () => {
      order.push('asked');
      return ANSWER;
    });
    writer.saveQuotes.mockImplementation(async ([{ asset }]) => {
      order.push(`stored ${asset}`);
      return new Date(NOW);
    });
    reloads.complete.mockImplementation(async (run) => {
      order.push(`ended ${run.reloads.join()}`);
    });
    await job(QUOTE_JOB).run();
    // Bitcoin alone does not end them while other assets are in the answer.
    expect(reloads.complete).not.toHaveBeenCalled();
    await job(ASSET_QUOTE_JOB).run();
    expect(order).toEqual(['opened', 'asked', 'stored btc', 'stored ETH', 'ended 7']);
    expect(reloads.complete).toHaveBeenCalledWith(RUN);
    // The record of the URL the run asks is the one the reloads are judged by.
    expect(reloads.open.mock.calls.map(([url]) => url.toString())).toEqual(requests.begun);
    expect(requests.begun).toEqual([quotesUrl(config, ['bitcoin', 'ethereum']).toString()]);
    expect(log.entries).toEqual([]);
  });

  it('ends them with the price of Bitcoin when the source is asked for no other asset', async () => {
    const { reloads, job } = setup([BTC]);
    await job(QUOTE_JOB).run();
    expect(reloads.complete).toHaveBeenCalledWith(RUN);
    await job(ASSET_QUOTE_JOB).run();
    expect(reloads.complete).toHaveBeenCalledTimes(1);
  });

  it('sends one request a run, whatever is asked for: a reload costs the source nothing', async () => {
    const { client, reloads, requests, job } = setup([BTC]);
    reloads.open.mockResolvedValueOnce(NO_RELOADS);
    await job(QUOTE_JOB).run();
    await job(QUOTE_JOB).run();
    await job(QUOTE_JOB).run();
    expect(client.getJson).toHaveBeenCalledTimes(3);
    expect(requests.begun).toHaveLength(3);
  });

  it('asks for Bitcoin also when the reloads cannot be read, and ends none then', async () => {
    const { writer, reloads, job, log } = setup([BTC]);
    reloads.open.mockRejectedValueOnce(new Error('database down'));
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 0 });
    expect(writer.saveQuotes).toHaveBeenCalledTimes(1);
    expect(reloads.complete.mock.calls).toEqual([[NO_RELOADS]]);
    expect(log.entries).toEqual([
      { level: 'warn', message: 'price reloads left out of a run', fields: { error: 'database down' } },
    ]);
  });

  it('does not wait for the reloads longer than for the list of the assets', async () => {
    jest.useFakeTimers({ now: NOW });
    try {
      const { writer, reloads, job, log } = setup([BTC]);
      reloads.open.mockReturnValueOnce(new Promise(() => undefined));
      const run = job(QUOTE_JOB).run();
      await jest.advanceTimersByTimeAsync(SOURCES_TIMEOUT_MS);
      await run;
      expect(writer.saveQuotes).toHaveBeenCalledTimes(1);
      expect(log.entries.map((entry) => entry.fields)).toEqual([
        { error: `no list of the reloads within ${SOURCES_TIMEOUT_MS} ms` },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('reads and ends no reload in a run that asks for Bitcoin alone because the list could not be read', async () => {
    const { writer, reloads, requests, job } = setup([BTC, ETH]);
    writer.sources.mockRejectedValueOnce(new Error('database down'));
    await job(QUOTE_JOB).run();
    await job(ASSET_QUOTE_JOB).run();
    // It asks another URL, whose record says nothing of the cache of the one the reloads wait for.
    expect(requests.begun).toEqual([quotesUrl(config, ['bitcoin']).toString()]);
    expect(reloads.open).not.toHaveBeenCalled();
    expect(reloads.complete.mock.calls).toEqual([[NO_RELOADS]]);
  });

  it('ends no reload when the price of Bitcoin is not stored, though the other prices are', async () => {
    const { writer, reloads, job } = setup();
    writer.saveQuotes.mockRejectedValueOnce(new Error('database down'));
    await expect(job(QUOTE_JOB).run()).rejects.toThrow('database down');
    await job(ASSET_QUOTE_JOB).run();
    expect(writer.saveQuotes).toHaveBeenCalledTimes(2);
    expect(reloads.complete.mock.calls).toEqual([[NO_RELOADS]]);
  });

  it('ends no reload when the source gave no answer', async () => {
    const { client, reloads, job } = setup();
    client.getJson.mockRejectedValueOnce(new Error('source down'));
    await expect(job(QUOTE_JOB).run()).rejects.toThrow('source down');
    await job(ASSET_QUOTE_JOB).run();
    expect(reloads.complete).not.toHaveBeenCalled();
  });

  it('leaves the reloads pending when none of the other prices could be stored', async () => {
    const { writer, reloads, job } = setup();
    await job(QUOTE_JOB).run();
    writer.saveQuotes.mockRejectedValue(new Error('database down'));
    await expect(job(ASSET_QUOTE_JOB).run()).rejects.toThrow('no price of 1 assets stored');
    expect(reloads.complete).not.toHaveBeenCalled();
  });

  it('ends the reloads of an answer that a later one replaced before it was stored, with that later one', async () => {
    const { reloads, job } = setup();
    await job(QUOTE_JOB).run();
    reloads.open.mockResolvedValueOnce({ reloads: ['8'], prices: 'p8' });
    await job(QUOTE_JOB).run();
    await job(ASSET_QUOTE_JOB).run();
    // Compared with the prices that were stored before the earlier answer.
    expect(reloads.complete.mock.calls).toEqual([[{ reloads: ['7', '8'], prices: 'p7' }]]);
  });

  it('keeps the comparison of the later answer when the one it replaced ended no reload', async () => {
    const { reloads, job } = setup();
    reloads.open.mockResolvedValueOnce(NO_RELOADS);
    await job(QUOTE_JOB).run();
    await job(QUOTE_JOB).run();
    await job(ASSET_QUOTE_JOB).run();
    expect(reloads.complete.mock.calls).toEqual([[RUN]]);
  });
});

describe('the prices module and the reloads', () => {
  function context(environment: string, env: Record<string, string | undefined> = ENV) {
    const log = new MemoryLogger();
    const pending: string[] = [];
    const state = { migrated: true, answeredAt: null as number | null, stored: ['p0', 'p0'] };
    const query = jest.fn(async (sql: string, params?: readonly unknown[]) => {
      if (sql.includes('pg_attribute')) {
        return { rows: state.migrated ? [{}] : [] };
      }
      if (sql.includes('UPDATE "asset_price_reload"')) {
        return { rows: pending.splice(0).map((key) => ({ key })) };
      }
      if (sql.includes('FROM "asset_price_reload"')) {
        return { rows: pending.map((key) => ({ key, requestedAt: Date.now() - 1000 })) };
      }
      if (sql.includes('AS "answeredAt"')) {
        // The record of the URL that is named, as the table has it.
        const answeredAt = params?.[0] ? state.answeredAt : null;
        return { rows: [{ now: Date.now(), answeredAt, askedAt: null, prices: state.stored[0] }] };
      }
      if (sql.includes('FROM "price_quote"')) {
        return { rows: [{ prices: state.stored[1] }] };
      }
      if (sql.includes('"price_source_request"')) {
        return { rows: [{ asked_at: 'asked', answered_at: new Date() }] };
      }
      return { rows: sql.includes('now()') ? [{ now: new Date() }] : [] };
    });
    const connect = jest.fn(async () => ({ query, release: jest.fn() }));
    const db = new SyncDatabase({ query, connect, end: jest.fn() });
    const trigger = jest.fn();
    const config = { environment, databaseUrl: 'postgres://sync@db/wallet' };
    const value = { env, config, db, log, metrics: new SyncMetrics(), trigger } as unknown as SyncContext;
    const clients: FakeListenClient[] = [];
    const listenClient = () => {
      clients.push(new FakeListenClient());
      return clients[clients.length - 1];
    };
    const calls = (part: string) => query.mock.calls.filter(([sql]) => sql.includes(part));
    return { value, log, query, trigger, pending, state, clients, listenClient, calls };
  }
  const settle = async () => {
    for (let turn = 0; turn < 50; turn += 1) {
      await Promise.resolve();
    }
  };
  const answers = () => {
    jest.spyOn(HttpJsonClient.prototype, 'getJson').mockResolvedValue({ bitcoin: every(88_000) });
    jest.spyOn(PriceSimulator.prototype, 'getJson').mockResolvedValue({ bitcoin: every(88_000) });
    jest.spyOn(PriceWriter.prototype, 'saveQuotes').mockResolvedValue(new Date(NOW));
    jest.spyOn(PriceWriter.prototype, 'sources').mockResolvedValue([BTC]);
    // The clock of the answer: a source time ahead of it would be no price.
    jest.useFakeTimers({ now: NOW });
  };

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    ['a configured source', 'prd', ENV],
    ['the simulator', 'dev', {}],
  ])('starts no run and listens on no channel for a reload with %s', async (_case, environment, env) => {
    const { value, trigger, clients, listenClient } = context(environment, env);
    const module = await pricesModuleWith(listenClient)(value);
    await module.start!();
    await settle();
    // The one connection of the module hears the reloads of an asset, which have a job of their own.
    expect(clients).toHaveLength(1);
    expect(clients[0].queries.filter((sql) => sql.startsWith('LISTEN'))).toEqual(['LISTEN "asset_reload"']);
    clients[0].emit('notification', { channel: 'asset_price_reload', payload: '1700000000000001' });
    expect(trigger.mock.calls.filter(([job]) => job === QUOTE_JOB)).toEqual([]);
    await module.stop!();
    expect(clients[0].ended).toBe(true);
  });

  it('judges the reloads by the record of the URL the quote job asks, and ends them with the stored prices', async () => {
    answers();
    const { value, log, pending, state, listenClient, calls } = context('prd');
    const { jobs } = await pricesModuleWith(listenClient)(value);
    const url = quotesUrl(readPriceSyncConfig(ENV)!, ['bitcoin']);
    // An answer of the URL was read 10 s ago: the cache of the proxy may still hold it.
    state.answeredAt = NOW - 10_000;
    pending.push('20');
    await jobs[0].run();
    expect(calls('AS "answeredAt"').map(([, params]) => params)).toEqual([[requestKey(url)]]);
    expect(calls('UPDATE "asset_price_reload"')).toEqual([]);
    expect(pending).toEqual(['20']);
    // The run after that cache is gone ends it: the stored prices differ from those before it asked.
    await jest.advanceTimersByTimeAsync(SOURCE_CACHE_MS - 10_000);
    state.stored = ['p0', 'p1'];
    await jobs[0].run();
    expect(calls('UPDATE "asset_price_reload"').map(([, params]) => params)).toEqual([[['20'], 'changed', null]]);
    expect(pending).toEqual([]);
    // A run while nobody asked reads the reloads and nothing for them.
    await jobs[0].run();
    expect(calls('FROM "asset_price_reload"')).toHaveLength(3);
    expect(calls('AS "answeredAt"')).toHaveLength(2);
    expect(calls('UPDATE "asset_price_reload"')).toHaveLength(1);
    // The request of the job is noted in the record like every other one.
    expect(calls('INSERT INTO "price_source_request"')).toHaveLength(3);
    expect(log.messages('warn')).toEqual([]);
  });

  it('ends a reload on the simulator with the next answer, as unchanged when the prices are', async () => {
    answers();
    const { value, pending, state, listenClient, calls } = context('dev', {});
    const { jobs } = await pricesModuleWith(listenClient)(value);
    state.answeredAt = NOW;
    pending.push('20');
    await jobs[0].run();
    // It has no cache: the record of no URL is read, and none is written.
    expect(calls('AS "answeredAt"').map(([, params]) => params)).toEqual([[null]]);
    expect(calls('UPDATE "asset_price_reload"').map(([, params]) => params)).toEqual([[['20'], 'unchanged', null]]);
    expect(calls('INSERT INTO "price_source_request"')).toEqual([]);
  });

  it('reads no request before the migration of the reload has run, and needs no restart after it', async () => {
    answers();
    const { value, log, pending, state, listenClient, calls } = context('prd');
    state.migrated = false;
    const { jobs } = await pricesModuleWith(listenClient)(value);
    pending.push('20');
    // The sync service started before wallet-api ran the migration: the price of Bitcoin is stored as before it.
    await expect(jobs[0].run()).resolves.toEqual({ lagSeconds: 0 });
    expect(calls('"asset_price_reload"')).toEqual([]);
    expect(pending).toEqual(['20']);
    expect(log.messages('warn')).toEqual([]);
    state.migrated = true;
    await jobs[0].run();
    expect(calls('"asset_price_reload"')).toHaveLength(2);
    expect(pending).toEqual([]);
  });

  it('runs no quote job that could end a reload where neither a source nor the simulator is', async () => {
    const { value, clients, listenClient } = context('loc', {});
    const module = await pricesModuleWith(listenClient)(value);
    expect(module.jobs.map((job) => job.name)).not.toContain(QUOTE_JOB);
    await module.start!();
    await settle();
    expect(clients[0].queries.filter((sql) => sql.startsWith('LISTEN'))).toEqual(['LISTEN "asset_reload"']);
    module.stopping!();
    await module.stop!();
  });
});

describe('the schema of the reload of the current prices', () => {
  it('asks the catalog until the table with the result of a reload is there, then keeps the yes', async () => {
    let isThere = false;
    const db = new RecordingDb(() => (isThere ? [{}] : []));
    const schema = new PriceSchema(db);
    await expect(schema.accountReloads()).resolves.toBe(false);
    isThere = true;
    await expect(schema.accountReloads()).resolves.toBe(true);
    await expect(schema.accountReloads()).resolves.toBe(true);
    expect(db.calls).toHaveLength(2);
    expect(db.calls[0].sql).toContain('pg_attribute');
    expect(db.calls[0].params).toEqual(['asset_price_reload', 'result']);
  });
});
