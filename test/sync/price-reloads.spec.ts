import { SyncDatabase } from '../../src/sync/database';
import { JobEvent, JobRunner } from '../../src/sync/job-runner';
import { JobStateStore } from '../../src/sync/job-state.store';
import { SyncMetrics } from '../../src/sync/metrics';
import { UNLIMITED } from '../../src/sync/prices/history-budget';
import { HttpJsonClient, SourceAnswer, StaleAnswerError } from '../../src/sync/prices/http-json';
import { quotesUrl } from '../../src/sync/prices/market-source';
import { readPriceSyncConfig } from '../../src/sync/prices/price-config';
import {
  NONE_OPEN,
  NO_RELOADS,
  OpenReloads,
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
  reloadStatus,
} from '../../src/sync/prices/prices.module';
import { ReadStatus, SOURCE_CACHE_MS } from '../../src/sync/prices/source-requests';
import type { SyncContext } from '../../src/sync/sync-app';
import { FakeListenClient, MemoryLogger, MemoryRequests, RecordingDb } from './support/fakes';
import { ManualTimers } from './support/timers';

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

  it('reads the stored prices and the clock in one statement, and the record of no request', async () => {
    const db = new RecordingDb(() => [{ now: '1700000000500.25', prices: 'abc' }]);
    await expect(new PriceReloadSyncStore(db).sight()).resolves.toEqual({ now: 1_700_000_000_500.25, prices: 'abc' });
    expect(db.calls).toHaveLength(1);
    const [{ sql, params }] = db.calls;
    expect(params).toEqual([]);
    expect(sql).toContain('clock_timestamp()');
    // Whether an answer is a comparison says the answer, not the record of the requests.
    expect(sql).not.toContain('price_source_request');
    // The prices the source is asked for, not those derived from a contract.
    expect(sql).toContain('FROM "price_quote"');
    expect(sql).toContain(`WHERE s."source" = 'market'`);
  });

  it('reads the stored prices as the same value again', async () => {
    const db = new RecordingDb(() => [{ now: 5, prices: 'abc' }]);
    const store = new PriceReloadSyncStore(db);
    await expect(store.prices()).resolves.toBe('abc');
    await store.sight();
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
  /** The first instant at which a reload asked for at `ASKED` is late. */
  const LATE = ASKED + RELOAD_BOUND_MS + 1;

  function tracker() {
    const read: { pending: PendingPriceReload[]; sight: ReloadSight }[] = [];
    const store = {
      pending: jest.fn(async () => read[0].pending),
      sight: jest.fn(async () => read[0].sight),
      prices: jest.fn(async () => 'before'),
      end: jest.fn(async (keys: readonly string[], _result: string, _reason: string | null) => [...keys]),
    };
    const log = new MemoryLogger();
    const reloads = new PriceReloads(store, log, QUOTE_JOB);
    /** What a run at `now` reads before it asks the source. */
    const open = async (now: number, found: { pending?: PendingPriceReload[]; prices?: string } = {}) => {
      const { pending = [{ key: '20', requestedAt: ASKED }], prices = 'before' } = found;
      read[0] = { pending, sight: { now, prices } };
      return reloads.open();
    };
    return { store, log, reloads, open };
  }
  const ended = (reloads: number, reason: string) => ({
    level: 'warn',
    message: 'price reloads ended without a comparison',
    fields: { job: QUOTE_JOB, reloads, reason },
  });

  it('ends a reload with the next answer the source gave to a request that was sent after it', async () => {
    const { store, log, reloads, open } = tracker();
    const found = await open(NOW);
    expect(found).toEqual({ reloads: ['20'], late: [], prices: 'before' });
    // The source answered the request of this run (MISS, or a source without a cache).
    const run = await reloads.answered(found, 'fresh');
    expect(run).toEqual({ reloads: ['20'], prices: 'before' });
    // Nothing ends before the prices of the answer are stored.
    expect(store.end).not.toHaveBeenCalled();
    store.prices.mockResolvedValueOnce('stored anew');
    await reloads.complete(run);
    expect(store.end.mock.calls).toEqual([[['20'], 'changed', null]]);
    expect(log.entries).toEqual([]);
  });

  it('ends it as unchanged when the stored prices are those from before the source was asked', async () => {
    const { store, reloads, open } = tracker();
    const run = await reloads.answered(await open(NOW, { prices: 'same' }), 'fresh');
    store.prices.mockResolvedValueOnce('same');
    await reloads.complete(run);
    expect(store.end.mock.calls).toEqual([[['20'], 'unchanged', null]]);
  });

  it('never ends a reload with an answer out of the cache: it waits for the next answer of the source', async () => {
    const { store, log, reloads, open } = tracker();
    // HIT: what the source said to an earlier request, which may be older than the reload.
    await expect(reloads.answered(await open(NOW), 'hit')).resolves.toBe(NO_RELOADS);
    await expect(reloads.answered(await open(NOW + QUOTE_INTERVAL_MS), 'hit')).resolves.toBe(NO_RELOADS);
    await reloads.complete(NO_RELOADS);
    expect(store.end).not.toHaveBeenCalled();
    expect(store.prices).not.toHaveBeenCalled();
    // The next run is answered by the source: that is the comparison.
    const run = await reloads.answered(await open(NOW + 2 * QUOTE_INTERVAL_MS), 'fresh');
    await reloads.complete(run);
    expect(store.end.mock.calls).toEqual([[['20'], 'unchanged', null]]);
    expect(log.entries).toEqual([]);
  });

  it('reads the reloads alone while nobody asked, and ends none then', async () => {
    const { store, reloads, open } = tracker();
    const found = await open(NOW, { pending: [] });
    expect(found).toBe(NONE_OPEN);
    expect(store.pending).toHaveBeenCalledTimes(1);
    expect(store.sight).not.toHaveBeenCalled();
    await expect(reloads.answered(found, 'fresh')).resolves.toBe(NO_RELOADS);
    await expect(reloads.answered(found, 'hit')).resolves.toBe(NO_RELOADS);
    await reloads.unanswered(found);
    expect(store.end).not.toHaveBeenCalled();
  });

  it('remembers nothing between two runs: another instance ends what the first one left', async () => {
    const { store, reloads, open } = tracker();
    await reloads.answered(await open(NOW), 'hit');
    const other = new PriceReloads(store, new MemoryLogger(), QUOTE_JOB);
    await other.complete(await other.answered(await open(NOW + QUOTE_INTERVAL_MS), 'fresh'));
    expect(store.end.mock.calls).toEqual([[['20'], 'unchanged', null]]);
  });

  it('takes a reload as late one millisecond beyond the bound, not at it', async () => {
    const { store, open } = tracker();
    await expect(open(ASKED + RELOAD_BOUND_MS)).resolves.toEqual({ reloads: ['20'], late: [], prices: 'before' });
    await expect(open(LATE)).resolves.toEqual({ reloads: ['20'], late: ['20'], prices: 'before' });
    // Reading alone ends nothing: the answer of the run decides.
    expect(store.end).not.toHaveBeenCalled();
  });

  it('ends a late reload as failed with limit when the run is answered from the cache', async () => {
    const { store, log, reloads, open } = tracker();
    await expect(reloads.answered(await open(LATE), 'hit')).resolves.toBe(NO_RELOADS);
    expect(store.end.mock.calls).toEqual([[['20'], 'failed', 'limit']]);
    expect(log.entries).toEqual([ended(1, 'limit')]);
  });

  it('ends a late reload as failed with source_failed when the run got no answer of the source', async () => {
    const { store, log, reloads, open } = tracker();
    await reloads.unanswered(await open(LATE));
    expect(store.end.mock.calls).toEqual([[['20'], 'failed', 'source_failed']]);
    expect(log.entries).toEqual([ended(1, 'source_failed')]);
  });

  it('still ends a late reload with the comparison when the source answers the run after all', async () => {
    const { store, log, reloads, open } = tracker();
    const run = await reloads.answered(await open(LATE), 'fresh');
    expect(run.reloads).toEqual(['20']);
    expect(store.end).not.toHaveBeenCalled();
    store.prices.mockResolvedValueOnce('stored anew');
    await reloads.complete(run);
    expect(store.end.mock.calls).toEqual([[['20'], 'changed', null]]);
    expect(log.entries).toEqual([]);
  });

  it('ends in one run only what is late, and leaves the others waiting', async () => {
    const pending = [
      { key: '10', requestedAt: NOW - RELOAD_BOUND_MS - 1 },
      { key: '11', requestedAt: NOW - RELOAD_BOUND_MS },
      { key: '20', requestedAt: NOW - 1000 },
    ];
    const cached = tracker();
    const found = await cached.open(NOW, { pending });
    expect(found).toEqual({ reloads: ['10', '11', '20'], late: ['10'], prices: 'before' });
    await cached.reloads.answered(found, 'hit');
    expect(cached.store.end.mock.calls).toEqual([[['10'], 'failed', 'limit']]);
    const failed = tracker();
    await failed.reloads.unanswered(await failed.open(NOW, { pending }));
    expect(failed.store.end.mock.calls).toEqual([[['10'], 'failed', 'source_failed']]);
    // A fresh answer is the comparison for all of them.
    const fresh = tracker();
    const run = await fresh.reloads.answered(await fresh.open(NOW, { pending }), 'fresh');
    expect(run.reloads).toEqual(['10', '11', '20']);
    expect(fresh.store.end).not.toHaveBeenCalled();
  });

  it('ends nothing without a comparison while no reload is late', async () => {
    const { store, log, reloads, open } = tracker();
    await reloads.unanswered(await open(NOW));
    await reloads.answered(await open(ASKED + RELOAD_BOUND_MS), 'hit');
    expect(store.end).not.toHaveBeenCalled();
    expect(log.entries).toEqual([]);
  });

  it('says nothing of a late reload the account asked for again meanwhile', async () => {
    const { store, log, reloads, open } = tracker();
    // The request was replaced after the run read it: nothing is ended under the old name.
    store.end.mockResolvedValueOnce([]);
    await reloads.answered(await open(LATE), 'hit');
    expect(store.end).toHaveBeenCalledTimes(1);
    expect(log.entries).toEqual([]);
  });

  it('leaves room in the bound for two cache lifetimes and two intervals of the quote job', () => {
    expect(RELOAD_BOUND_MS).toBe(180_000);
    expect(RELOAD_BOUND_MS).toBeGreaterThanOrEqual(2 * SOURCE_CACHE_MS + 2 * QUOTE_INTERVAL_MS);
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
    const notEnded = { level: 'warn', message: 'price reloads not ended', fields: { job: QUOTE_JOB, error } };
    const run = await reloads.answered(await open(NOW), 'fresh');
    store.end.mockRejectedValueOnce(failure);
    await expect(reloads.complete(run)).resolves.toBeUndefined();
    expect(log.entries).toEqual([notEnded]);
    // The next run ends them, also when the stored prices cannot be read first.
    store.prices.mockRejectedValueOnce(failure);
    const next = await reloads.answered(await open(NOW + 30_000), 'fresh');
    await expect(reloads.complete(next)).resolves.toBeUndefined();
    await reloads.complete(await reloads.answered(await open(NOW + 60_000), 'fresh'));
    expect(store.end).toHaveBeenLastCalledWith(['20'], 'unchanged', null);
    // Nor does a reload that cannot be ended as failed stop the run, and it is not said to have ended.
    log.entries.length = 0;
    store.end.mockRejectedValueOnce(failure);
    await expect(reloads.answered(await open(LATE), 'hit')).resolves.toBe(NO_RELOADS);
    store.end.mockRejectedValueOnce(failure);
    await expect(reloads.unanswered(await open(LATE))).resolves.toBeUndefined();
    expect(log.entries).toEqual([notEnded, notEnded]);
  });
});

describe('the quote job with reloads', () => {
  const config = readPriceSyncConfig(ENV)!;
  const OPEN: OpenReloads = { reloads: ['7'], late: [], prices: 'p7' };
  const RUN: ReloadRun = { reloads: ['7'], prices: 'p7' };

  function setup(sources: PriceSource[] = [BTC, ETH], cache?: SourceAnswer['cache']) {
    const clock = NOW;
    const getJson = jest.fn(async (): Promise<unknown> => ANSWER);
    // A client that says where its answer comes from, as the one of the price proxy does; without `cache` a source
    // that has no cache in front of it.
    const getAnswer = jest.fn(async (): Promise<SourceAnswer> => ({ body: ANSWER, cache: cache ?? 'fresh' }));
    const client = cache ? { getJson, getAnswer } : { getJson };
    const writer = {
      sources: jest.fn(async () => sources),
      // The sync time of the write, or null when it stored nothing.
      saveQuotes: jest.fn(async (_prices: readonly AssetQuotes[]): Promise<Date | null> => new Date(clock)),
      series: jest.fn(async () => []),
      addPoints: jest.fn(async () => undefined),
      prune: jest.fn(async () => undefined),
      dropOtherSource: jest.fn(async () => undefined),
    };
    const reloads = {
      open: jest.fn(async (): Promise<OpenReloads> => OPEN),
      // As `PriceReloads` answers: the open ones for an answer of the source, none for one out of the cache.
      answered: jest.fn(async (open: OpenReloads, from: ReadStatus): Promise<ReloadRun> =>
        from === 'fresh' && open.reloads.length > 0 ? { reloads: open.reloads, prices: open.prices } : NO_RELOADS,
      ),
      unanswered: jest.fn(async (_open: OpenReloads) => undefined),
      complete: jest.fn(async (_run: ReloadRun) => undefined),
    };
    const requests = new MemoryRequests(() => clock);
    const log = new MemoryLogger();
    const job = (name: string) => jobs.find((entry) => entry.name === name)!;
    const retry = jest.fn((name: string, _afterMs: number, event?: JobEvent) => job(name).triggered?.(event));
    // The event of a write of the other assets.
    const stored = jest.fn((_syncedAt: Date) => undefined);
    const jobs = priceJobs(config, client, writer, {
      budget: UNLIMITED,
      requests,
      log,
      retry,
      reloads,
      stored,
      now: () => clock,
    });
    return { getJson, getAnswer, writer, reloads, requests, log, stored, job };
  }

  it('reads the reloads before it asks the source, and ends them once the prices of every asset are stored', async () => {
    const { getJson, writer, reloads, requests, job, log } = setup();
    const order: string[] = [];
    reloads.open.mockImplementation(async () => {
      order.push('opened');
      return OPEN;
    });
    getJson.mockImplementation(async () => {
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
    // A source without a cache answers every request itself.
    expect(reloads.answered.mock.calls).toEqual([[OPEN, 'fresh']]);
    expect(reloads.unanswered).not.toHaveBeenCalled();
    expect(requests.begun).toEqual([quotesUrl(config, ['bitcoin', 'ethereum']).toString()]);
    expect(log.entries).toEqual([]);
  });

  it('ends them with an answer the price proxy says the source gave to this request (MISS)', async () => {
    const { getAnswer, reloads, job } = setup([BTC], 'fresh');
    await job(QUOTE_JOB).run();
    expect(getAnswer).toHaveBeenCalledTimes(1);
    expect(reloads.answered.mock.calls).toEqual([[OPEN, 'fresh']]);
    expect(reloads.complete.mock.calls).toEqual([[RUN]]);
  });

  it('ends none with an answer out of the cache of the price proxy (HIT), though its prices are stored', async () => {
    const { writer, reloads, job, log } = setup([BTC, ETH], 'hit');
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: expect.any(Number) });
    await job(ASSET_QUOTE_JOB).run();
    // The answer is read and stored like any other; it is only no comparison for a reload.
    expect(writer.saveQuotes).toHaveBeenCalledTimes(2);
    expect(reloads.answered.mock.calls).toEqual([[OPEN, 'hit']]);
    expect(reloads.unanswered).not.toHaveBeenCalled();
    expect(reloads.complete.mock.calls).toEqual([[NO_RELOADS]]);
    expect(log.entries).toEqual([]);
  });

  it('ends none with a hit whose fill nobody noted: it has no read time, and is stored without one', async () => {
    const { writer, reloads, requests, job, log } = setup([BTC, ETH], 'hit');
    const answered = jest.spyOn(requests, 'answered');
    await job(QUOTE_JOB).run();
    await job(ASSET_QUOTE_JOB).run();
    // The record holds no answer of the source for the URL, so the read has no time.
    await expect(answered.mock.results[0].value).resolves.toBeNull();
    const stored = writer.saveQuotes.mock.calls.map(([[prices]]) => prices);
    expect(stored.map(({ asset, readAt }) => [asset, readAt])).toEqual([
      ['btc', null],
      ['ETH', null],
    ]);
    expect(stored.map(({ filledAfter }) => filledAfter)).toEqual([
      new Date(NOW - SOURCE_CACHE_MS),
      new Date(NOW - SOURCE_CACHE_MS),
    ]);
    expect(reloads.answered.mock.calls).toEqual([[OPEN, 'hit']]);
    expect(reloads.unanswered).not.toHaveBeenCalled();
    expect(reloads.complete.mock.calls).toEqual([[NO_RELOADS]]);
    expect(log.entries).toEqual([]);
  });

  it('ends none with a hit of a fill the service noted either: its read time is that of the fill', async () => {
    const { getAnswer, writer, reloads, job } = setup([BTC], 'hit');
    // The source answers the first run, which ends the reloads; the second run is answered out of that cache.
    getAnswer.mockResolvedValueOnce({ body: ANSWER, cache: 'fresh' });
    await job(QUOTE_JOB).run();
    await job(QUOTE_JOB).run();
    expect(writer.saveQuotes.mock.calls.map(([[{ readAt }]]) => readAt)).toEqual([new Date(NOW), new Date(NOW)]);
    expect(reloads.answered.mock.calls).toEqual([
      [OPEN, 'fresh'],
      [OPEN, 'hit'],
    ]);
    expect(reloads.complete.mock.calls).toEqual([[RUN], [NO_RELOADS]]);
  });

  it('takes an answer without a read time as a hit whatever is said of it, and fails no late reload for it', async () => {
    expect(reloadStatus({ cache: 'fresh', readAt: new Date(NOW) })).toBe('fresh');
    expect(reloadStatus({ cache: 'hit', readAt: new Date(NOW) })).toBe('hit');
    expect(reloadStatus({ cache: 'hit', readAt: null })).toBe('hit');
    expect(reloadStatus({ cache: 'fresh', readAt: null })).toBe('hit');
    // A record that has no time for the read of this run: the answer is no comparison, and it is no failure of the
    // source either when its price cannot be stored.
    const { writer, reloads, requests, job } = setup([BTC], 'fresh');
    jest.spyOn(requests, 'answered').mockResolvedValue(null);
    await job(QUOTE_JOB).run();
    expect(reloads.answered.mock.calls).toEqual([[OPEN, 'hit']]);
    expect(reloads.complete.mock.calls).toEqual([[NO_RELOADS]]);
    writer.saveQuotes.mockRejectedValueOnce(new Error('database is gone'));
    await expect(job(QUOTE_JOB).run()).rejects.toThrow('database is gone');
    expect(reloads.unanswered).not.toHaveBeenCalled();
  });

  it('takes a stale copy of the price proxy as no answer: the run fails, and no reload is compared', async () => {
    const { getAnswer, writer, reloads, job } = setup([BTC], 'fresh');
    getAnswer.mockResolvedValueOnce({ body: ANSWER, cache: 'stale' });
    await expect(job(QUOTE_JOB).run()).rejects.toThrow(StaleAnswerError);
    expect(writer.saveQuotes).not.toHaveBeenCalled();
    expect(reloads.unanswered.mock.calls).toEqual([[OPEN]]);
    expect(reloads.answered).not.toHaveBeenCalled();
    expect(reloads.complete).not.toHaveBeenCalled();
  });

  it('ends them with the price of Bitcoin when the source is asked for no other asset', async () => {
    const { reloads, job } = setup([BTC]);
    await job(QUOTE_JOB).run();
    expect(reloads.complete).toHaveBeenCalledWith(RUN);
    await job(ASSET_QUOTE_JOB).run();
    expect(reloads.complete).toHaveBeenCalledTimes(1);
  });

  it('sends one request a run, whatever is asked for: a reload costs the source nothing', async () => {
    const { getJson, reloads, requests, job } = setup([BTC]);
    reloads.open.mockResolvedValueOnce(NONE_OPEN);
    await job(QUOTE_JOB).run();
    await job(QUOTE_JOB).run();
    await job(QUOTE_JOB).run();
    expect(getJson).toHaveBeenCalledTimes(3);
    expect(requests.begun).toHaveLength(3);
  });

  it('asks for Bitcoin also when the reloads cannot be read, and ends none then', async () => {
    const { writer, reloads, job, log } = setup([BTC]);
    reloads.open.mockRejectedValueOnce(new Error('database down'));
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 0 });
    expect(writer.saveQuotes).toHaveBeenCalledTimes(1);
    expect(reloads.answered.mock.calls).toEqual([[NONE_OPEN, 'fresh']]);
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
    // Its answer holds no price of the other assets, so it is no comparison of the current prices.
    expect(requests.begun).toEqual([quotesUrl(config, ['bitcoin']).toString()]);
    expect(reloads.open).not.toHaveBeenCalled();
    expect(reloads.answered.mock.calls).toEqual([[NONE_OPEN, 'fresh']]);
    expect(reloads.complete.mock.calls).toEqual([[NO_RELOADS]]);
  });

  it('ends no reload when the price of Bitcoin is not stored, though the other prices are', async () => {
    const { writer, reloads, job } = setup();
    writer.saveQuotes.mockRejectedValueOnce(new Error('database down'));
    await expect(job(QUOTE_JOB).run()).rejects.toThrow('database down');
    await job(ASSET_QUOTE_JOB).run();
    expect(writer.saveQuotes).toHaveBeenCalledTimes(2);
    expect(reloads.complete.mock.calls).toEqual([[NO_RELOADS]]);
    // An answer of the source that could not be stored is none for a reload that is late.
    expect(reloads.unanswered.mock.calls).toEqual([[OPEN]]);
  });

  it('takes a write that stored nothing of Bitcoin as no sync: no lag, and no reload ends as compared', async () => {
    const { writer, reloads, stored, job } = setup();
    // The writer stored nothing: the answer has no read time and names a source time that has not come yet.
    writer.saveQuotes.mockResolvedValueOnce(null);
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ partial: true });
    // Neither compared nor failed: the reloads stay pending, also for the job of the other assets.
    expect(reloads.complete).not.toHaveBeenCalled();
    expect(reloads.unanswered).not.toHaveBeenCalled();
    await job(ASSET_QUOTE_JOB).run();
    expect(reloads.complete.mock.calls).toEqual([[NO_RELOADS]]);
    // The next run, whose price is stored, finds them again and ends them.
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 0 });
    await job(ASSET_QUOTE_JOB).run();
    expect(reloads.complete.mock.calls).toEqual([[NO_RELOADS], [RUN]]);
    expect(stored).toHaveBeenCalledTimes(2);
  });

  it('records such a run as no success of the job: state, lag and health stay those of the last sync', async () => {
    const { writer, job } = setup([BTC]);
    let now = NOW;
    const db = new RecordingDb(() => []);
    const metrics = new SyncMetrics();
    const timers = new ManualTimers();
    const state = new JobStateStore(db);
    const runner = new JobRunner([job(QUOTE_JOB)], state, metrics, new MemoryLogger(), 60_000, () => now, timers);
    const count = (result: string) => metrics.get('wallet_sync_job_runs_total', { job: QUOTE_JOB, result });
    const lastSuccess = () => metrics.get('wallet_sync_job_last_success_timestamp_seconds', { job: QUOTE_JOB });
    runner.start();
    await timers.fire();
    // A run that stored the price: a success with its lag.
    expect(db.calls.map((call) => call.params)).toEqual([[QUOTE_JOB], [QUOTE_JOB, 0]]);
    const lastSuccessAt = new Date(NOW).toISOString();
    expect(runner.health()).toEqual([{ job: QUOTE_JOB, lastSuccessAt, lastError: null, healthy: true }]);
    // Two runs whose write stored nothing: only that they ran is written, no success and no lag.
    const before = db.calls.length;
    writer.saveQuotes.mockResolvedValue(null);
    now += QUOTE_INTERVAL_MS;
    await timers.fire();
    expect(runner.health()).toEqual([{ job: QUOTE_JOB, lastSuccessAt, lastError: null, healthy: true }]);
    // The job that stores nothing any more goes unhealthy by the age of its last sync, like one that fails.
    now = NOW + 3 * QUOTE_INTERVAL_MS + 1;
    await timers.fire();
    expect(runner.health()).toEqual([{ job: QUOTE_JOB, lastSuccessAt, lastError: null, healthy: false }]);
    expect(db.calls.slice(before).map((call) => call.params)).toEqual([[QUOTE_JOB], [QUOTE_JOB]]);
    expect([count('ok'), count('partial')]).toEqual([1, 2]);
    expect(lastSuccess()).toBe(NOW / 1000);
    expect(metrics.get('wallet_sync_job_lag_seconds', { job: QUOTE_JOB })).toBe(0);
    await runner.stop();
  });

  it('tells no event of a write of the other assets that stored nothing, and ends no reload on it', async () => {
    const { writer, reloads, stored, job } = setup();
    await job(QUOTE_JOB).run();
    // Nothing of the other assets is stored, neither together nor after a refusal one by one.
    writer.saveQuotes.mockResolvedValueOnce(null);
    await expect(job(ASSET_QUOTE_JOB).run()).resolves.toEqual({ partial: true });
    expect(stored).not.toHaveBeenCalled();
    expect(reloads.complete).not.toHaveBeenCalled();
    // The next answer is stored: its event is told with its sync time, and the reloads end with it.
    await job(QUOTE_JOB).run();
    await expect(job(ASSET_QUOTE_JOB).run()).resolves.toBeUndefined();
    expect(stored.mock.calls).toEqual([[new Date(NOW)]]);
    expect(reloads.complete.mock.calls).toEqual([[RUN]]);
  });

  it('takes an answer of the source that cannot be read as none', async () => {
    const { getJson, reloads, job } = setup([BTC]);
    getJson.mockResolvedValueOnce({ bitcoin: 'no prices' });
    await expect(job(QUOTE_JOB).run()).rejects.toThrow();
    expect(reloads.unanswered.mock.calls).toEqual([[OPEN]]);
    expect(reloads.complete).not.toHaveBeenCalled();
  });

  it('ends no reload when the source gave no answer, and tells the reloads so', async () => {
    const { getJson, reloads, job } = setup();
    getJson.mockRejectedValueOnce(new Error('source down'));
    await expect(job(QUOTE_JOB).run()).rejects.toThrow('source down');
    await job(ASSET_QUOTE_JOB).run();
    expect(reloads.unanswered.mock.calls).toEqual([[OPEN]]);
    expect(reloads.answered).not.toHaveBeenCalled();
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
    reloads.open.mockResolvedValueOnce({ reloads: ['8'], late: [], prices: 'p8' });
    await job(QUOTE_JOB).run();
    await job(ASSET_QUOTE_JOB).run();
    // Compared with the prices that were stored before the earlier answer.
    expect(reloads.complete.mock.calls).toEqual([[{ reloads: ['7', '8'], prices: 'p7' }]]);
  });

  it('keeps the comparison of the later answer when the one it replaced ended no reload', async () => {
    const { reloads, job } = setup();
    reloads.open.mockResolvedValueOnce(NONE_OPEN);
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
    /** `age`: how long ago the pending reloads were asked for, in ms. */
    const state = { migrated: true, stored: ['p0', 'p0'], age: 1000 };
    const query = jest.fn(async (sql: string, _params?: readonly unknown[]) => {
      if (sql.includes('pg_attribute')) {
        return { rows: state.migrated ? [{}] : [] };
      }
      if (sql.includes('UPDATE "asset_price_reload"')) {
        return { rows: pending.splice(0).map((key) => ({ key })) };
      }
      if (sql.includes('FROM "asset_price_reload"')) {
        return { rows: pending.map((key) => ({ key, requestedAt: Date.now() - state.age })) };
      }
      if (sql.includes('FROM "price_quote"')) {
        // The stored prices before the source is asked, with the clock, and after its answer is stored.
        const isSight = sql.includes('clock_timestamp()');
        return { rows: [isSight ? { now: Date.now(), prices: state.stored[0] } : { prices: state.stored[1] }] };
      }
      if (sql.includes('"price_source_request"')) {
        return { rows: [{ asked_at: 'asked', read_at: new Date() }] };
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
  /** The sources answer; the price proxy says with each answer where it comes from. */
  const answers = () => {
    const body = { bitcoin: every(88_000) };
    const proxy = jest.spyOn(HttpJsonClient.prototype, 'getAnswer').mockResolvedValue({ body, cache: 'fresh' });
    jest.spyOn(PriceSimulator.prototype, 'getJson').mockResolvedValue(body);
    jest.spyOn(PriceWriter.prototype, 'saveQuotes').mockResolvedValue(new Date(NOW));
    jest.spyOn(PriceWriter.prototype, 'sources').mockResolvedValue([BTC]);
    // The clock of the answer: a source time ahead of it would be no price.
    jest.useFakeTimers({ now: NOW });
    return { body, proxy };
  };
  const SIGHT = 'clock_timestamp()) * 1000)::float8 AS "now"';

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

  it('ends a reload with the first answer the proxy says is of the source, not with one out of its cache', async () => {
    const { body, proxy } = answers();
    const { value, log, pending, state, listenClient, calls } = context('prd');
    const { jobs } = await pricesModuleWith(listenClient)(value);
    pending.push('20');
    // The proxy answers from its cache: the prices are stored, the reload waits.
    proxy.mockResolvedValueOnce({ body, cache: 'hit' });
    await jobs[0].run();
    expect(PriceWriter.prototype.saveQuotes).toHaveBeenCalledTimes(1);
    expect(calls(SIGHT)).toHaveLength(1);
    expect(calls('UPDATE "asset_price_reload"')).toEqual([]);
    expect(pending).toEqual(['20']);
    // The next run is answered by the source: the stored prices differ from those before it asked.
    await jest.advanceTimersByTimeAsync(QUOTE_INTERVAL_MS);
    state.stored = ['p0', 'p1'];
    await jobs[0].run();
    expect(calls('UPDATE "asset_price_reload"').map(([, params]) => params)).toEqual([[['20'], 'changed', null]]);
    expect(pending).toEqual([]);
    // A run while nobody asked reads the reloads and nothing for them.
    await jobs[0].run();
    expect(calls('FROM "asset_price_reload"')).toHaveLength(3);
    expect(calls(SIGHT)).toHaveLength(2);
    expect(calls('UPDATE "asset_price_reload"')).toHaveLength(1);
    // The request of the job is noted in the record like every other one, and a reload adds none.
    expect(calls('("request", "asked_at")')).toHaveLength(3);
    expect(proxy).toHaveBeenCalledTimes(3);
    expect(log.messages('warn')).toEqual([]);
  });

  it('ends a late reload as failed with the reason of the run: the cache, or no answer of the source', async () => {
    const { body, proxy } = answers();
    const { value, pending, state, listenClient, calls } = context('prd');
    const { jobs } = await pricesModuleWith(listenClient)(value);
    const ends = () => calls('UPDATE "asset_price_reload"').map(([, params]) => params);
    // At the bound a reload still waits, whatever the run is answered with.
    state.age = RELOAD_BOUND_MS;
    pending.push('20');
    proxy.mockResolvedValueOnce({ body, cache: 'hit' });
    await jobs[0].run();
    expect(ends()).toEqual([]);
    state.age = RELOAD_BOUND_MS + 1;
    proxy.mockResolvedValueOnce({ body, cache: 'hit' });
    await jobs[0].run();
    expect(ends()).toEqual([[['20'], 'failed', 'limit']]);
    pending.push('20');
    proxy.mockRejectedValueOnce(new Error('source down'));
    await expect(jobs[0].run()).rejects.toThrow('source down');
    expect(ends().slice(1)).toEqual([[['20'], 'failed', 'source_failed']]);
    pending.push('20');
    proxy.mockResolvedValueOnce({ body, cache: 'stale' });
    await expect(jobs[0].run()).rejects.toThrow(StaleAnswerError);
    expect(ends().slice(2)).toEqual([[['20'], 'failed', 'source_failed']]);
    // A late one the source answers after all is compared.
    pending.push('20');
    await jobs[0].run();
    expect(ends().slice(3)).toEqual([[['20'], 'unchanged', null]]);
  });

  it('ends a reload on the simulator with the next answer, as unchanged when the prices are', async () => {
    answers();
    const { value, pending, listenClient, calls } = context('dev', {});
    const { jobs } = await pricesModuleWith(listenClient)(value);
    pending.push('20');
    await jobs[0].run();
    // It has no cache: every answer is its own, and no request is recorded.
    expect(calls(SIGHT)).toHaveLength(1);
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
