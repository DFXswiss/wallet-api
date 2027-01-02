import { ASSET_PRICE_RELOAD_CHANNEL } from '../../src/migrations/1799561700000-AssetPriceReload';
import { SyncDatabase } from '../../src/sync/database';
import type { JobEvent } from '../../src/sync/job-runner';
import { SyncMetrics } from '../../src/sync/metrics';
import { UNLIMITED } from '../../src/sync/prices/history-budget';
import { HttpJsonClient } from '../../src/sync/prices/http-json';
import { readPriceSyncConfig } from '../../src/sync/prices/price-config';
import { ANNOUNCED_MAX, PriceReloadSyncStore, PriceReloads, RELOAD_GAP_MS } from '../../src/sync/prices/price-reloads';
import { PriceSchema } from '../../src/sync/prices/price-schema';
import { AssetQuotes, PriceSource, PriceWriter } from '../../src/sync/prices/price-writer';
import {
  ASSET_QUOTE_JOB,
  QUOTE_JOB,
  SOURCES_TIMEOUT_MS,
  priceJobs,
  pricesModuleWith,
} from '../../src/sync/prices/prices.module';
import type { SyncContext } from '../../src/sync/sync-app';
import { FakeListenClient, MemoryLogger, RecordingDb } from './support/fakes';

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
  it('reads the pending reloads by the time of their request', async () => {
    const db = new RecordingDb(() => [{ key: '1700000000000001' }, { key: '1700000000000002' }]);
    await expect(new PriceReloadSyncStore(db).pending()).resolves.toEqual(['1700000000000001', '1700000000000002']);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toContain('FROM "asset_price_reload" WHERE "done_at" IS NULL');
    expect(db.calls[0].sql).toContain('"requested_at"');
  });

  it('ends only the named reloads that still wait, and answers which', async () => {
    const db = new RecordingDb(() => [{ key: '5' }]);
    await expect(new PriceReloadSyncStore(db).complete(['5', '6'])).resolves.toEqual(['5']);
    expect(db.calls[0].sql).toContain('UPDATE "asset_price_reload" SET "done_at" = clock_timestamp()');
    expect(db.calls[0].sql).toContain('WHERE "done_at" IS NULL AND');
    expect(db.calls[0].sql).toContain('= ANY($1::text[])');
    expect(db.calls[0].params).toEqual([['5', '6']]);
  });
});

describe('the price reloads between the notification and the quote job', () => {
  function tracker(pending: string[] = []) {
    const store = {
      pending: jest.fn(async () => pending),
      complete: jest.fn(async (keys: readonly string[]) => [...keys]),
    };
    const log = new MemoryLogger();
    return { store, log, reloads: new PriceReloads(store, log, QUOTE_JOB) };
  }
  const missed = (reloads: number) => [
    { level: 'warn', message: 'price reload event missed', fields: { job: QUOTE_JOB, reloads } },
  ];

  it('ends the reloads a notification named without a word', async () => {
    const { store, log, reloads } = tracker(['20']);
    reloads.listening('10');
    reloads.requested('20');
    await expect(reloads.pending()).resolves.toEqual(['20']);
    await reloads.complete(['20']);
    expect(store.complete).toHaveBeenCalledWith(['20']);
    expect(log.entries).toEqual([]);
  });

  it('says that the event was missed for a reload no notification named although the listener heard', async () => {
    const { log, reloads } = tracker(['20', '30']);
    reloads.listening('10');
    reloads.requested('20');
    await reloads.complete(await reloads.pending());
    expect(log.entries).toEqual(missed(1));
  });

  it('blames no reload asked for before the listener connected, and none while it never did', async () => {
    const first = tracker(['20']);
    await first.reloads.complete(['20']);
    expect(first.log.entries).toEqual([]);
    const second = tracker(['20']);
    second.reloads.listening('20');
    await second.reloads.complete(['20']);
    expect(second.log.entries).toEqual([]);
  });

  it('judges a reload once: the notification of a reload that is over is forgotten', async () => {
    const { store, log, reloads } = tracker([]);
    reloads.listening('10');
    reloads.requested('20');
    // The account asked again meanwhile, so 20 is no longer pending and nothing ends it.
    await expect(reloads.pending()).resolves.toEqual([]);
    store.complete.mockResolvedValueOnce(['20']);
    await reloads.complete(['20']);
    expect(log.entries).toEqual(missed(1));
  });

  it('knows whether a notification named a request that no run has looked for', async () => {
    const { reloads } = tracker([]);
    expect(reloads.isAnnounced).toBe(false);
    reloads.requested('20');
    expect(reloads.isAnnounced).toBe(true);
    await reloads.pending();
    expect(reloads.isAnnounced).toBe(false);
  });

  it('asks the database for nothing when no reload is to end', async () => {
    const { store, reloads } = tracker();
    await reloads.complete([]);
    expect(store.complete).not.toHaveBeenCalled();
  });

  it.each([
    ['an error', new Error('database down'), 'database down'],
    ['anything else', 'gone', 'gone'],
  ])('never fails when the reloads cannot be ended with %s: they stay pending', async (_case, failure, error) => {
    const { store, log, reloads } = tracker(['20']);
    store.complete.mockRejectedValueOnce(failure);
    await expect(reloads.complete(['20'])).resolves.toBeUndefined();
    expect(log.entries).toEqual([
      { level: 'warn', message: 'price reloads not ended', fields: { job: QUOTE_JOB, error } },
    ]);
  });

  it('keeps a bounded number of names and judges nothing as old as one it forgot', async () => {
    const { store, log, reloads } = tracker();
    reloads.listening('0');
    for (let key = 1; key <= ANNOUNCED_MAX + 1; key += 1) {
      reloads.requested(String(key));
    }
    // Named again, a request is the most recently used one.
    reloads.requested('2');
    reloads.requested(String(ANNOUNCED_MAX + 2));
    store.complete.mockImplementation(async (keys) => [...keys]);
    // 1 was forgotten and is not judged; 3 was forgotten after it, and a request later than both is judged.
    await reloads.complete(['1', '2', String(ANNOUNCED_MAX + 3)]);
    expect(log.entries).toEqual(missed(1));
  });

  it('pauses for the given time, and no longer than the service runs', async () => {
    jest.useFakeTimers();
    try {
      const { reloads } = tracker();
      let ended = 0;
      void reloads.pause(999.2).then(() => (ended += 1));
      await jest.advanceTimersByTimeAsync(999);
      expect(ended).toBe(0);
      await jest.advanceTimersByTimeAsync(1);
      expect(ended).toBe(1);
      void reloads.pause(5000).then(() => (ended += 1));
      reloads.stop();
      await jest.advanceTimersByTimeAsync(0);
      expect(ended).toBe(2);
      expect(jest.getTimerCount()).toBe(0);
      // Without a pause it does nothing.
      reloads.stop();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the quote job with reloads', () => {
  const config = readPriceSyncConfig(ENV)!;

  function setup(sources: PriceSource[] = [BTC, ETH], pending: string[] = ['7']) {
    let clock = NOW;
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
      pending: jest.fn(async () => pending),
      complete: jest.fn(async (_keys: readonly string[]) => undefined),
      pause: jest.fn(async (ms: number) => {
        clock += ms;
      }),
    };
    const log = new MemoryLogger();
    const job = (name: string) => jobs.find((entry) => entry.name === name)!;
    const retry = jest.fn((name: string, _afterMs: number, event?: JobEvent) => job(name).triggered?.(event));
    const jobs = priceJobs(config, client, writer, { budget: UNLIMITED, log, retry, reloads, now: () => clock });
    const pass = (ms: number) => {
      clock += ms;
    };
    return { client, writer, reloads, log, job, pass };
  }

  it('ends the reloads it found before it asked the source, once the prices of every asset are stored', async () => {
    const { client, writer, reloads, job, log } = setup();
    const order: string[] = [];
    reloads.pending.mockImplementation(async () => {
      order.push('pending');
      return ['7'];
    });
    client.getJson.mockImplementation(async () => {
      order.push('asked');
      return ANSWER;
    });
    writer.saveQuotes.mockImplementation(async ([{ asset }]) => {
      order.push(`stored ${asset}`);
      return new Date(NOW);
    });
    reloads.complete.mockImplementation(async (keys) => {
      order.push(`ended ${keys.join()}`);
    });
    await job(QUOTE_JOB).run();
    // Bitcoin alone does not end them while other assets are in the answer.
    expect(reloads.complete).not.toHaveBeenCalled();
    await job(ASSET_QUOTE_JOB).run();
    expect(order).toEqual(['pending', 'asked', 'stored btc', 'stored ETH', 'ended 7']);
    expect(log.entries).toEqual([]);
  });

  it('ends them with the price of Bitcoin when the source is asked for no other asset', async () => {
    const { reloads, job } = setup([BTC]);
    await job(QUOTE_JOB).run();
    expect(reloads.complete).toHaveBeenCalledWith(['7']);
    await job(ASSET_QUOTE_JOB).run();
    expect(reloads.complete).toHaveBeenCalledTimes(1);
  });

  it('lets the request a reload asks for begin a gap after the one before it, never the first or a later one', async () => {
    const { client, reloads, job, pass } = setup([BTC]);
    await job(QUOTE_JOB).run();
    expect(reloads.pause).not.toHaveBeenCalled();
    pass(4000);
    await job(QUOTE_JOB).run();
    expect(reloads.pause).toHaveBeenCalledWith(RELOAD_GAP_MS - 4000);
    expect(client.getJson).toHaveBeenCalledTimes(2);
    // The pause took the rest of the gap, so the next run after a full gap begins at once.
    pass(RELOAD_GAP_MS);
    await job(QUOTE_JOB).run();
    expect(reloads.pause).toHaveBeenCalledTimes(1);
    // A clock set back never makes the pause longer than the gap.
    pass(-3_600_000);
    await job(QUOTE_JOB).run();
    expect(reloads.pause).toHaveBeenLastCalledWith(RELOAD_GAP_MS);
    // Four requests a minute at most, whatever is asked for: 5,760 a day, the bound of docs/asset-prices.md.
    expect(60_000 / RELOAD_GAP_MS).toBe(4);
    expect((24 * 60 * 60_000) / RELOAD_GAP_MS).toBe(5760);
  });

  it('asks for Bitcoin also when the reloads cannot be read, and ends none then', async () => {
    const { writer, reloads, job, log } = setup([BTC]);
    reloads.pending.mockRejectedValueOnce(new Error('database down'));
    await expect(job(QUOTE_JOB).run()).resolves.toEqual({ lagSeconds: 0 });
    expect(writer.saveQuotes).toHaveBeenCalledTimes(1);
    expect(reloads.complete).toHaveBeenCalledWith([]);
    expect(log.entries).toEqual([
      { level: 'warn', message: 'price reloads left out of a run', fields: { error: 'database down' } },
    ]);
  });

  it('does not wait for the reloads longer than for the list of the assets', async () => {
    jest.useFakeTimers({ now: NOW });
    try {
      const { writer, reloads, job, log } = setup([BTC]);
      reloads.pending.mockReturnValueOnce(new Promise(() => undefined));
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

  it('ends no reload in a run that compared Bitcoin alone because the list of the assets could not be read', async () => {
    const { writer, reloads, job } = setup([BTC, ETH]);
    writer.sources.mockRejectedValueOnce(new Error('database down'));
    await job(QUOTE_JOB).run();
    await job(ASSET_QUOTE_JOB).run();
    expect(reloads.complete).toHaveBeenCalledTimes(1);
    expect(reloads.complete).toHaveBeenCalledWith([]);
  });

  it('ends no reload when the price of Bitcoin is not stored, though the other prices are', async () => {
    const { writer, reloads, job } = setup();
    writer.saveQuotes.mockRejectedValueOnce(new Error('database down'));
    await expect(job(QUOTE_JOB).run()).rejects.toThrow('database down');
    await job(ASSET_QUOTE_JOB).run();
    expect(writer.saveQuotes).toHaveBeenCalledTimes(2);
    expect(reloads.complete).toHaveBeenCalledTimes(1);
    expect(reloads.complete).toHaveBeenCalledWith([]);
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
    reloads.pending.mockResolvedValueOnce(['8']);
    await job(QUOTE_JOB).run();
    await job(ASSET_QUOTE_JOB).run();
    expect(reloads.complete).toHaveBeenCalledTimes(1);
    expect(reloads.complete).toHaveBeenCalledWith(['7', '8']);
  });
});

describe('the prices module and the reloads', () => {
  function context(environment: string, env: Record<string, string | undefined> = ENV) {
    const log = new MemoryLogger();
    const pending: string[] = [];
    const schema = { migrated: true };
    const query = jest.fn(async (sql: string, _params?: readonly unknown[]) => {
      if (sql.includes('pg_attribute')) {
        return { rows: schema.migrated ? [{}] : [] };
      }
      if (sql.includes('UPDATE "asset_price_reload"')) {
        return { rows: pending.splice(0).map((key) => ({ key })) };
      }
      if (sql.includes('"asset_price_reload"')) {
        return { rows: pending.map((key) => ({ key })) };
      }
      return { rows: sql.includes('now()') ? [{ now: new Date() }] : [] };
    });
    const connect = jest.fn(async () => ({ query, release: jest.fn() }));
    const db = new SyncDatabase({ query, connect, end: jest.fn() });
    const trigger = jest.fn();
    const config = { environment, databaseUrl: 'postgres://sync@db/wallet' };
    const value = { env, config, db, log, metrics: new SyncMetrics(), trigger } as unknown as SyncContext;
    const clients: FakeListenClient[] = [];
    const urls: string[] = [];
    const listenClient = (url: string) => {
      urls.push(url);
      clients.push(new FakeListenClient());
      return clients[clients.length - 1];
    };
    return { value, log, query, trigger, pending, schema, clients, urls, listenClient };
  }
  const quoteStarts = (trigger: jest.Mock) => trigger.mock.calls.filter(([job]) => job === QUOTE_JOB);
  const settle = async () => {
    for (let turn = 0; turn < 50; turn += 1) {
      await Promise.resolve();
    }
  };

  it.each([
    ['a configured source', 'prd', ENV],
    ['the simulator', 'dev', {}],
  ])(
    'listens for reloads with %s and starts the quote job for each one it is told of',
    async (_case, environment, env) => {
      const { value, trigger, clients, urls, listenClient } = context(environment, env);
      const module = await pricesModuleWith(listenClient)(value);
      await module.start!();
      await settle();
      // The one connection of the module, which also hears the reloads of an asset.
      expect(urls).toEqual(['postgres://sync@db/wallet']);
      expect(clients[0].queries).toContain(`LISTEN "${ASSET_PRICE_RELOAD_CHANNEL}"`);
      // The connect itself names no request: the interval finds what was asked before.
      expect(quoteStarts(trigger)).toEqual([]);
      clients[0].emit('notification', { channel: ASSET_PRICE_RELOAD_CHANNEL, payload: '1700000000000001' });
      expect(quoteStarts(trigger)).toEqual([[QUOTE_JOB]]);
      await module.stop!();
      expect(clients[0].ended).toBe(true);
    },
  );

  it('ends the reloads with the run, and says which of them no notification named', async () => {
    jest.spyOn(HttpJsonClient.prototype, 'getJson').mockResolvedValue({ bitcoin: every(88_000) });
    jest.spyOn(PriceWriter.prototype, 'saveQuotes').mockResolvedValue(new Date(NOW));
    jest.spyOn(PriceWriter.prototype, 'sources').mockResolvedValue([BTC]);
    // The clock of the answer: a source time ahead of it would be no price.
    jest.useFakeTimers({ now: NOW });
    try {
      const { value, log, query, pending, listenClient } = context('prd');
      const module = await pricesModuleWith(listenClient)(value);
      // The listener heard everything from the time 10 on.
      const client = new FakeListenClient();
      client.time = '10';
      const heard = await pricesModuleWith(() => client)(value);
      await heard.start!();
      await settle();
      pending.push('20', '30');
      client.emit('notification', { channel: ASSET_PRICE_RELOAD_CHANNEL, payload: '20' });
      await heard.jobs[0].run();
      expect(query.mock.calls.filter(([sql]) => sql.includes('UPDATE "asset_price_reload"'))).toHaveLength(1);
      expect(pending).toEqual([]);
      expect(log.entries.filter((entry) => entry.level === 'warn')).toEqual([
        { level: 'warn', message: 'price reload event missed', fields: { job: QUOTE_JOB, reloads: 1 } },
      ]);
      await heard.stop!();
      // A module that never started hears nothing and blames nothing.
      pending.push('40');
      await module.jobs[0].run();
      expect(pending).toEqual([]);
      expect(log.messages('warn')).toHaveLength(1);
    } finally {
      jest.useRealTimers();
      jest.restoreAllMocks();
    }
  });

  it('ends the pause of a run when the service begins to stop', async () => {
    jest.spyOn(HttpJsonClient.prototype, 'getJson').mockResolvedValue({ bitcoin: every(88_000) });
    jest.spyOn(PriceWriter.prototype, 'saveQuotes').mockResolvedValue(new Date(NOW));
    jest.spyOn(PriceWriter.prototype, 'sources').mockResolvedValue([BTC]);
    jest.useFakeTimers({ now: NOW });
    try {
      const { value, clients, listenClient } = context('prd');
      const { jobs, start, stopping, stop } = await pricesModuleWith(listenClient)(value);
      await start!();
      await settle();
      await jobs[0].run();
      // A run that no notification started keeps no gap: it is that of the interval.
      await jobs[0].run();
      clients[0].emit('notification', { channel: ASSET_PRICE_RELOAD_CHANNEL, payload: '20' });
      let ended = false;
      const third = jobs[0].run().then(() => (ended = true));
      await jest.advanceTimersByTimeAsync(RELOAD_GAP_MS - 1000);
      expect(ended).toBe(false);
      stopping!();
      await jest.advanceTimersByTimeAsync(0);
      await third;
      expect(ended).toBe(true);
      await stop!();
    } finally {
      jest.useRealTimers();
      jest.restoreAllMocks();
    }
  });

  it('reads no request before the migration of the reload has run, and needs no restart after it', async () => {
    jest.spyOn(HttpJsonClient.prototype, 'getJson').mockResolvedValue({ bitcoin: every(88_000) });
    jest.spyOn(PriceWriter.prototype, 'saveQuotes').mockResolvedValue(new Date(NOW));
    jest.spyOn(PriceWriter.prototype, 'sources').mockResolvedValue([BTC]);
    jest.useFakeTimers({ now: NOW });
    try {
      const { value, log, query, pending, schema, listenClient } = context('prd');
      const reads = () => query.mock.calls.filter(([sql]) => sql.includes('"asset_price_reload"'));
      schema.migrated = false;
      const { jobs } = await pricesModuleWith(listenClient)(value);
      pending.push('20');
      // The sync service started before wallet-api ran the migration: the price of Bitcoin is stored as before it.
      await expect(jobs[0].run()).resolves.toEqual({ lagSeconds: 0 });
      expect(reads()).toEqual([]);
      expect(pending).toEqual(['20']);
      expect(log.messages('warn')).toEqual([]);
      schema.migrated = true;
      await jest.advanceTimersByTimeAsync(RELOAD_GAP_MS);
      await jobs[0].run();
      expect(reads()).toHaveLength(2);
      expect(pending).toEqual([]);
    } finally {
      jest.useRealTimers();
      jest.restoreAllMocks();
    }
  });

  it('hears no reload of the current prices where no quote job runs', async () => {
    const { value, trigger, clients, listenClient } = context('loc', {});
    const module = await pricesModuleWith(listenClient)(value);
    expect(module.jobs.map((job) => job.name)).not.toContain(QUOTE_JOB);
    await module.start!();
    await settle();
    expect(clients[0].queries).not.toContain(`LISTEN "${ASSET_PRICE_RELOAD_CHANNEL}"`);
    expect(quoteStarts(trigger)).toEqual([]);
    // No run pauses there: the stop of the service ends none.
    module.stopping!();
    await module.stop!();
  });
});

describe('the schema of the reload of the current prices', () => {
  it('asks the catalog until the table is there, then keeps the yes', async () => {
    let isThere = false;
    const db = new RecordingDb(() => (isThere ? [{}] : []));
    const schema = new PriceSchema(db);
    await expect(schema.accountReloads()).resolves.toBe(false);
    isThere = true;
    await expect(schema.accountReloads()).resolves.toBe(true);
    await expect(schema.accountReloads()).resolves.toBe(true);
    expect(db.calls).toHaveLength(2);
    expect(db.calls[0].sql).toContain('pg_attribute');
    expect(db.calls[0].params).toEqual(['asset_price_reload', 'done_at']);
  });
});
