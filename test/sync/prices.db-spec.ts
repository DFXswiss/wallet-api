import { Client, Pool } from 'pg';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import {
  ASSETS_SYNCED,
  LIVE_EVENTS_CHANNEL,
  SYNCED_ASSETS_MAX,
  parseSyncedAssets,
} from '../../src/live-events/live-events.channel';
import { LiveEventsHub } from '../../src/live-events/live-events.hub';
import { poolConnectionSource } from '../../src/live-events/live-events.listener';
import { assetsEvent } from '../../src/live-events/live-events.stream';
import { ASSET_EVENT_FUNCTIONS } from '../../src/migrations/1799535000000-AssetPrice';
import { AssetPriceService } from '../../src/prices/asset-price.service';
import { AssetStateStore } from '../../src/prices/asset-states';
import { PRICE_PERIODS } from '../../src/prices/price-periods';
import { PriceStore } from '../../src/prices/price.store';
import { ReceiptPriceStore } from '../../src/receipts/receipt-price.store';
import { PERIOD_STEP_SECONDS } from '../../src/sync/prices/price-series';
import { HISTORY_REQUESTS_PER_MINUTE, UNLIMITED, historyBudget } from '../../src/sync/prices/history-budget';
import {
  ContractPriceStore,
  MARKET_PRICES_EVENT,
  contractPriceJob,
  deriveContractPrice,
} from '../../src/sync/prices/contract-prices';
import { PriceAccess, readPriceSyncConfig } from '../../src/sync/prices/price-config';
import { PriceSimulator, SIMULATED_PRICE_CONFIG, simulatedPrice } from '../../src/sync/prices/price-simulator';
import { priceJobs, pricesModule } from '../../src/sync/prices/prices.module';
import { PRICE_SERIES_ADVISORY_LOCK, PriceWriter } from '../../src/sync/prices/price-writer';
import {
  SOURCE_CACHE_MS,
  SOURCE_REQUEST_MS,
  SourceRequestStore,
  UncachedRequests,
  requestKey,
} from '../../src/sync/prices/source-requests';
import { SyncDatabase } from '../../src/sync/database';
import { SyncMetrics } from '../../src/sync/metrics';
import type { SyncContext } from '../../src/sync/sync-app';
import { pollUntil } from '../support/poll';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import { BitcoinPriceWriter } from './support/bitcoin-price-writer';
import { freshSchema, syncDatabase, testDatabaseUrl } from './support/database';
import { MemoryLogger } from './support/fakes';

/** Runs `sql` as `role` in a transaction that is rolled back; answers the error message or 'ok'. */
async function asRole(source: DataSource, role: string, sql: string): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.startTransaction();
  try {
    await runner.query(`SET LOCAL ROLE "${role}"`);
    await runner.query(sql);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

describe('price tables (step 4)', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(() => source.destroy());

  it('lets only the sync service write the prices, and wallet-api read them', async () => {
    const quote = `INSERT INTO "price_quote" VALUES ('btc', 'chf', 1, now(), now())`;
    const point = `INSERT INTO "price_point" VALUES ('btc', 'chf', '1d', now(), 1, now())`;
    expect(await asRole(source, SYNC_ROLE, quote)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, point)).toBe('ok');
    expect(await asRole(source, API_ROLE, quote)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, point)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, `DELETE FROM "price_point"`)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "price_quote"')).toBe('ok');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "price_point"')).toBe('ok');
  });

  it('lets the sync service only add prices to price_tick, and wallet-api read them', async () => {
    const tick = `INSERT INTO "price_tick" VALUES ('btc', 'chf', '2000-01-01T00:00:00Z', 1, now())`;
    expect(await asRole(source, SYNC_ROLE, tick)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, `UPDATE "price_tick" SET "price" = 2`)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, `DELETE FROM "price_tick"`)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, 'SELECT * FROM "price_tick"')).toBe('ok');
    expect(await asRole(source, API_ROLE, tick)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, `UPDATE "price_tick" SET "price" = 2`)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, `DELETE FROM "price_tick"`)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "price_tick"')).toBe('ok');
    expect(
      await asRole(source, SYNC_ROLE, `INSERT INTO "price_tick" VALUES ('btc', 'chf', now(), 0, now())`),
    ).toContain('check constraint');
  });

  it('refuses a price that is not positive', async () => {
    expect(
      await asRole(source, SYNC_ROLE, `INSERT INTO "price_quote" VALUES ('btc', 'chf', 0, now(), now())`),
    ).toContain('check constraint');
  });

  it('writes through the sync service and reads through wallet-api', async () => {
    const db = syncDatabase();
    try {
      const writer = new BitcoinPriceWriter(db);
      const store = new PriceStore(source);
      await writer.saveQuotes(
        [
          { currency: 'chf', price: 72_000.25 },
          { currency: 'eur', price: 77_000 },
        ],
        new Date('2026-12-01T10:00:00Z'),
      );
      await writer.saveQuotes([{ currency: 'chf', price: 73_000 }], new Date('2026-12-01T10:01:00Z'));
      const quotes = await store.quotes();
      expect(quotes.map(({ currency, price, sourceTime }) => ({ currency, price, sourceTime }))).toEqual([
        { currency: 'chf', price: 73_000, sourceTime: new Date('2026-12-01T10:01:00Z') },
        { currency: 'eur', price: 77_000, sourceTime: new Date('2026-12-01T10:00:00Z') },
      ]);
      expect(quotes[0].syncedAt).toBeInstanceOf(Date);
      // Every current price stays at its source time; the same source time again (10:01, saved with 73,000 above)
      // changes nothing but the sync time of the current price.
      await source.query(`UPDATE "price_quote" SET "synced_at" = '2020-01-01T00:00:00Z' WHERE "currency" = 'chf'`);
      await writer.saveQuotes([{ currency: 'chf', price: 1 }], new Date('2026-12-01T10:01:00Z'));
      expect((await store.quotes()).find((quote) => quote.currency === 'chf')?.syncedAt.getTime()).toBeGreaterThan(
        Date.parse('2021-01-01'),
      );
      expect(
        await source.query(
          `SELECT "currency", "time", "price" FROM "price_tick" WHERE "asset" = 'btc' AND "time" >= '2026-12-01T10:00:00Z'
             AND "time" < '2026-12-01T10:02:00Z' ORDER BY "time", "currency"`,
        ),
      ).toEqual([
        { currency: 'chf', time: new Date('2026-12-01T10:00:00Z'), price: 72_000.25 },
        { currency: 'eur', time: new Date('2026-12-01T10:00:00Z'), price: 77_000 },
        { currency: 'chf', time: new Date('2026-12-01T10:01:00Z'), price: 73_000 },
      ]);
      // The current price keeps it too: both answer the same price for that source time.
      expect((await store.quotes()).find((quote) => quote.currency === 'chf')?.price).toBe(73_000);
      // The current price does not start a series: the history job starts it from the source.
      expect(await store.series('chf', '1d')).toBeNull();
      expect(await store.series('eur', 'all')).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('extends every series with the current price and never changes a past point', async () => {
    const db = syncDatabase();
    try {
      const writer = new BitcoinPriceWriter(db);
      const store = new PriceStore(source);
      // Starts a step of 5 minutes and of an hour.
      const t = 1_679_040_000;
      await writer.addPoints(
        'usd',
        '1d',
        [
          { time: t - 600, price: 1 },
          { time: t - 300, price: 2 },
        ],
        300,
      );
      await writer.addPoints('usd', '1w', [{ time: t - 3600, price: 7 }], 3600);
      await writer.saveQuotes([{ currency: 'usd', price: 3 }], new Date((t + 10) * 1000));
      await writer.saveQuotes([{ currency: 'usd', price: 4 }], new Date((t + 40) * 1000));
      await writer.saveQuotes([{ currency: 'usd', price: 5 }], new Date((t + 300) * 1000));
      // An older price than the newest point does not enter the series.
      await writer.saveQuotes([{ currency: 'usd', price: 9 }], new Date((t + 200) * 1000));
      // The same source time again keeps the price the series holds for it, like price_quote and price_tick; the
      // older source time before did not move the current price back either.
      await writer.saveQuotes([{ currency: 'usd', price: 8 }], new Date((t + 300) * 1000));
      expect((await store.quotes()).find((quote) => quote.currency === 'usd')).toMatchObject({
        price: 5,
        sourceTime: new Date((t + 300) * 1000),
      });
      expect((await store.series('usd', '1d'))?.points).toEqual([
        { time: t - 600, price: 1 },
        { time: t - 300, price: 2 },
        { time: t + 40, price: 4 },
        { time: t + 300, price: 5 },
      ]);
      expect((await store.series('usd', '1w'))?.points).toEqual([
        { time: t - 3600, price: 7 },
        { time: t + 300, price: 5 },
      ]);
      expect(await store.series('usd', 'all')).toBeNull();

      // A step that holds a point takes no source point, at the same second or another one.
      await writer.addPoints(
        'usd',
        '1d',
        [
          { time: t - 900, price: 0.5 },
          { time: t - 600, price: 99 },
          { time: t - 590, price: 42 },
        ],
        300,
      );
      await writer.prune('usd', '1d', t - 400, 900);
      await writer.prune('usd', '1w', t - 400, 10_800);
      const kept = [
        { time: t - 600, price: 1 },
        { time: t - 300, price: 2 },
        { time: t + 40, price: 4 },
        { time: t + 300, price: 5 },
      ];
      expect(await writer.series('usd', '1d')).toEqual(kept);
      expect(await writer.series('usd', '1w')).toEqual([
        { time: t - 3600, price: 7 },
        { time: t + 300, price: 5 },
      ]);
      // The only point before the start stays only when it is close enough; else the start is a hole.
      await writer.prune('usd', '1w', t + 299, 3600);
      expect(await writer.series('usd', '1w')).toEqual([{ time: t + 300, price: 5 }]);

      // The series is as fresh as the write of its newest point, not of any point: a fill of an older step does not
      // make a series fresh whose newest point is old.
      await source.query(
        `UPDATE "price_point" SET "synced_at" = '2020-01-01T00:00:00Z'
         WHERE "currency" = 'usd' AND "resolution" = '1d' AND "time" < to_timestamp($1)`,
        [t],
      );
      expect((await store.series('usd', '1d'))?.syncedAt.getTime()).toBeGreaterThan(Date.parse('2021-01-01'));
      // t + 300 is the newest point of the 1d series (above).
      await source.query(
        `UPDATE "price_point" SET "synced_at" = CASE WHEN "time" = to_timestamp($1) THEN '2020-01-01T00:00:00Z'::timestamptz
           ELSE now() END
         WHERE "currency" = 'usd' AND "resolution" = '1d'`,
        [t + 300],
      );
      expect((await store.series('usd', '1d'))?.syncedAt).toEqual(new Date('2020-01-01T00:00:00Z'));
    } finally {
      await db.close();
    }
  });

  it('keeps the price and the series as they were when a series write fails', async () => {
    const db = syncDatabase();
    // Starts a step of 5 minutes; the failing price lands in the step of the newest point, after its removal.
    const t = 1_679_040_000;
    try {
      // Earlier tests leave newer eur prices, which this one's older source times would not move.
      await source.query(`DELETE FROM "price_point" WHERE "currency" = 'eur'`);
      await source.query(`DELETE FROM "price_quote" WHERE "currency" = 'eur'`);
      await source.query(`CREATE FUNCTION "refuse_13"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW."price" = 13 THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
      await source.query(`CREATE TRIGGER "refuse_13" BEFORE INSERT ON "price_point"
        FOR EACH ROW EXECUTE FUNCTION "refuse_13"()`);
      const writer = new BitcoinPriceWriter(db);
      const store = new PriceStore(source);
      await writer.addPoints('eur', '1d', [{ time: t + 10, price: 100 }], 300);
      await writer.saveQuotes([{ currency: 'eur', price: 100 }], new Date((t + 10) * 1000));
      await expect(writer.saveQuotes([{ currency: 'eur', price: 13 }], new Date((t + 20) * 1000))).rejects.toThrow(
        'refused',
      );
      expect(await writer.series('eur', '1d')).toEqual([{ time: t + 10, price: 100 }]);
      expect((await store.quotes()).find((quote) => quote.currency === 'eur')).toMatchObject({
        price: 100,
        sourceTime: new Date((t + 10) * 1000),
      });
      await expect(writer.addPoints('eur', '1m', [{ time: t, price: -1 }], 3600)).rejects.toThrow(
        'a point of btc in eur has a price that is not a positive finite number',
      );
      expect(await writer.series('eur', '1m')).toEqual([]);
    } finally {
      await source.query(`DROP TRIGGER IF EXISTS "refuse_13" ON "price_point"`);
      await source.query(`DROP FUNCTION IF EXISTS "refuse_13"()`);
      await db.close();
    }
  });

  it('counts a filled point as written at its own time', async () => {
    const db = syncDatabase();
    try {
      const writer = new BitcoinPriceWriter(db);
      const store = new PriceStore(source);
      await source.query(`DELETE FROM "price_point" WHERE "currency" = 'chf' AND "resolution" = '1m'`);
      const now = Math.floor(Date.now() / 1000);
      // A stale end filled from the source: the newest point is two hours old, so the series is not fresh.
      await writer.addPoints('chf', '1m', [{ time: now - 7200, price: 1 }], 3600);
      expect((await store.series('chf', '1m'))?.syncedAt).toEqual(new Date((now - 7200) * 1000));
    } finally {
      await db.close();
    }
  });

  it('never empties a series, and fills one that a stop left behind from the source', async () => {
    const db = syncDatabase();
    try {
      const writer = new BitcoinPriceWriter(db);
      const store = new PriceStore(source);
      // Its own state: one usd 1d point long before the period, no chf and eur 1d series.
      await source.query(`DELETE FROM "price_point" WHERE "resolution" = '1d'`);
      await writer.addPoints(
        'usd',
        '1d',
        [
          { time: 1_679_040_000, price: 4 },
          { time: 1_679_040_300, price: 5 },
        ],
        300,
      );
      // A step of 5 minutes starts here.
      const now = 1_779_040_200;
      const from = now - 86_400;
      await writer.prune('usd', '1d', from, 900);
      expect((await writer.series('usd', '1d')).map((point) => point.time)).toEqual([1_679_040_300]);

      const config = readPriceSyncConfig({
        WALLET_PRICE_URL: 'https://prices.example/simple',
        WALLET_PRICE_HISTORY_URL: 'https://prices.example/chart?c={currency}&d={days}',
        WALLET_PRICE_HOSTS: 'prices.example',
      })!;
      const source1d = Array.from({ length: 289 }, (_, index) => [(from + index * 300) * 1000, 100 + index]);
      const client = {
        getJson: jest.fn(async (_url: URL, _access: PriceAccess, _maxBytes: number) => ({ prices: source1d })),
      };
      // The URLs of this test name no coin, so the jobs ask for Bitcoin alone.
      const jobs = priceJobs(config, client, writer.prices, {
        budget: UNLIMITED,
        requests: new SourceRequestStore(db),
        log: new MemoryLogger(),
        retry: () => undefined,
        now: () => now * 1000,
      });
      const history = jobs.find((job) => job.name === 'price-history-1d')!;

      // The stale end keeps the current price out until the gap is filled.
      await writer.saveQuotes([{ currency: 'usd', price: 7 }], new Date(now * 1000));
      expect((await writer.series('usd', '1d')).map((point) => point.time)).toEqual([1_679_040_300]);

      await history.run();
      expect(client.getJson).toHaveBeenCalledTimes(3);
      const filled = await store.series('usd', '1d');
      expect(filled?.points).toHaveLength(288);
      expect(filled?.points[0]).toEqual({ time: from, price: 100 });
      expect(filled?.points[287]).toEqual({ time: now - 300, price: 387 });

      await writer.saveQuotes([{ currency: 'usd', price: 7 }], new Date(now * 1000));
      const extended = await writer.series('usd', '1d');
      expect(extended[extended.length - 1]).toEqual({ time: now, price: 7 });
      await history.run();
      expect(client.getJson).toHaveBeenCalledTimes(3);
    } finally {
      await db.close();
    }
  });

  it('keeps the mark of a simulated price with the price, across a change of the source and back', async () => {
    const db = syncDatabase();
    try {
      const real = new BitcoinPriceWriter(db);
      const simulator = new BitcoinPriceWriter(db, true);
      const at = (seconds: number) => new Date(1_779_050_000_000 + seconds * 1000);
      const stored = async () =>
        (
          await source.query(
            `SELECT "price", "simulated" FROM "price_quote" WHERE "asset" = 'btc' AND "currency" = 'chf'`,
          )
        )[0];
      await source.query(`DELETE FROM "price_quote" WHERE "currency" = 'chf'`);

      await simulator.saveQuotes([{ currency: 'chf', price: 1 }], at(60));
      expect(await stored()).toEqual({ price: 1, simulated: true });
      // A real price with an older or the same source time replaces neither the price nor its mark.
      await real.saveQuotes([{ currency: 'chf', price: 2 }], at(0));
      await real.saveQuotes([{ currency: 'chf', price: 2 }], at(60));
      expect(await stored()).toEqual({ price: 1, simulated: true });
      await real.saveQuotes([{ currency: 'chf', price: 2 }], at(61));
      expect(await stored()).toEqual({ price: 2, simulated: false });
      // And the other way round.
      await simulator.saveQuotes([{ currency: 'chf', price: 3 }], at(61));
      expect(await stored()).toEqual({ price: 2, simulated: false });
      await simulator.saveQuotes([{ currency: 'chf', price: 3 }], at(120));
      expect(await stored()).toEqual({ price: 3, simulated: true });
    } finally {
      await db.close();
    }
  });

  it('lists the priced assets by migration only, and lets each side do what it needs with the new tables', async () => {
    const listed = `INSERT INTO "price_source" ("asset") VALUES ('NEW')`;
    const contract = `INSERT INTO "price_contract_quote" VALUES ('FPS', 1311.09, now(), now())`;
    const day = `INSERT INTO "price_request_day" VALUES ('2000-01-01', 1)`;
    for (const role of [API_ROLE, SYNC_ROLE]) {
      expect(await asRole(source, role, 'SELECT * FROM "price_source"')).toBe('ok');
      expect(await asRole(source, role, listed)).toContain('permission denied');
      expect(await asRole(source, role, `UPDATE "price_source" SET "market_id" = 'x'`)).toContain('permission denied');
      expect(await asRole(source, role, `DELETE FROM "price_source"`)).toContain('permission denied');
      expect(await asRole(source, role, 'SELECT * FROM "price_contract_quote"')).toBe('ok');
    }
    expect(await asRole(source, SYNC_ROLE, contract)).toBe('ok');
    expect(await asRole(source, API_ROLE, contract)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, day)).toBe('ok');
    expect(await asRole(source, API_ROLE, day)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "price_request_day"')).toContain('permission denied');
    // The record of the requests to the source is the sync service's alone, and it never deletes from it.
    const request = `INSERT INTO "price_source_request" VALUES ('${'a'.repeat(64)}', now(), NULL)`;
    expect(await asRole(source, SYNC_ROLE, request)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, `UPDATE "price_source_request" SET "asked_at" = NULL`)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, `DELETE FROM "price_source_request"`)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, request)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "price_source_request"')).toContain('permission denied');
    expect(
      await asRole(source, SYNC_ROLE, `INSERT INTO "price_source_request" VALUES ('https://prices.example', now())`),
    ).toContain('check constraint');
  });

  it.each(["'Infinity'", "'NaN'", '0', '-1'])('refuses %s as a price in every table that holds one', async (value) => {
    const price = `${value}::float8`;
    const statements = [
      `INSERT INTO "price_quote" VALUES ('X', 'chf', ${price}, now(), now())`,
      `INSERT INTO "price_point" VALUES ('X', 'chf', '1d', now(), ${price}, now())`,
      `INSERT INTO "price_tick" VALUES ('X', 'chf', now(), ${price}, now())`,
      `INSERT INTO "price_contract_quote" VALUES ('X', ${value}::numeric, now(), now())`,
    ];
    for (const statement of statements) {
      expect(await asRole(source, SYNC_ROLE, statement)).toContain('check constraint');
    }
  });

  it('stores the largest number as a price, and a contract without a price as null', async () => {
    const statements = [
      `INSERT INTO "price_quote" VALUES ('X', 'chf', 1.7976931348623157e308, now(), now())`,
      `INSERT INTO "price_contract_quote" VALUES ('X', NULL, now(), now())`,
    ];
    for (const statement of statements) {
      expect(await asRole(source, SYNC_ROLE, statement)).toBe('ok');
    }
  });

  it('stores every price of an answer for the time the answer was read at, whatever the clocks say', async () => {
    const db = syncDatabase();
    try {
      await source.query(`DELETE FROM "price_quote" WHERE "asset" IN ('UNI', 'MKR')`);
      const writer = new PriceWriter(db);
      const [{ now }]: { now: Date }[] = await source.query(`SELECT date_trunc('second', now()) AS "now"`);
      const stored = async (asset: string) =>
        (
          await source.query(
            `SELECT "price", "source_time", "synced_at" FROM "price_quote" WHERE "asset" = $1 AND "currency" = 'chf'`,
            [asset],
          )
        )[0];
      const quotes = (price: number) => [{ currency: 'chf' as const, price }];
      const at = (ms: number) => new Date(now.getTime() + ms);
      // The answer was read five minutes ahead of the clock of this write, and the source names a time after that.
      const ahead = { quotes: quotes(1), sourceTime: at(3_600_000), readAt: at(300_000) };
      // Its prices are stored by two writes, as the job of Bitcoin and that of the other assets do.
      await writer.saveQuotes([{ asset: 'UNI', ...ahead }]);
      await writer.saveQuotes([{ asset: 'MKR', ...ahead }]);
      const first = await stored('UNI');
      expect(first).toEqual({ price: 1, source_time: at(300_000), synced_at: at(300_000) });
      expect(await stored('MKR')).toEqual(first);
      // The same answer written again changes nothing.
      const both = (answer: typeof ahead) => ['UNI', 'MKR'].map((asset) => ({ asset, ...answer }));
      await writer.saveQuotes(both(ahead));
      expect([await stored('UNI'), await stored('MKR')]).toEqual([first, first]);
      // An answer read later with a real time before that read is the newer one, and takes its place in both.
      await writer.saveQuotes(both({ quotes: quotes(2), sourceTime: at(300_001), readAt: at(310_000) }));
      const second = { price: 2, source_time: at(300_001), synced_at: at(310_000) };
      expect([await stored('UNI'), await stored('MKR')]).toEqual([second, second]);
      // An answer read an hour behind the clock of this write keeps the time of its read, and replaces nothing.
      const behind = { quotes: quotes(3), sourceTime: at(0), readAt: at(-3_600_000) };
      await writer.saveQuotes(both(behind));
      expect([await stored('UNI'), await stored('MKR')]).toEqual([second, second]);
      await source.query(`DELETE FROM "price_quote" WHERE "asset" = 'MKR'`);
      await writer.saveQuotes([{ asset: 'MKR', ...behind }]);
      expect(await stored('MKR')).toEqual({ price: 3, source_time: at(-3_600_000), synced_at: at(-3_600_000) });
    } finally {
      await source.query(`DELETE FROM "price_quote" WHERE "asset" IN ('UNI', 'MKR')`);
      await source.query(`DELETE FROM "price_tick" WHERE "asset" IN ('UNI', 'MKR')`);
      await db.close();
    }
  });

  it.each([
    ['the earlier one first', 'UNI', [100, 900]],
    ['the later one first', 'MKR', [900, 100]],
  ])(
    'gives the newest point the current price when two answers of one second are written, %s',
    async (_case, asset, order) => {
      const db = syncDatabase();
      const clean = async () => {
        for (const table of ['price_quote', 'price_point', 'price_tick']) {
          await source.query(`DELETE FROM "${table}" WHERE "asset" = $1`, [asset]);
        }
      };
      try {
        await clean();
        const writer = new PriceWriter(db);
        const service = new AssetPriceService(new PriceStore(source));
        // A second that is over, and a point before it in every series, which the current price then extends.
        const t = Math.floor(Date.now() / 1000) - 5;
        for (const period of PRICE_PERIODS) {
          const step = PERIOD_STEP_SECONDS[period];
          await writer.addPoints(asset, 'chf', period, [{ time: t - step, price: 5 }], step);
        }
        // Two answers whose times differ within the second: the one of 900 ms is the later one, with the price 2.
        for (const ms of order) {
          const quotes = [{ currency: 'chf' as const, price: ms === 900 ? 2 : 1 }];
          await writer.saveQuotes([{ asset, quotes, sourceTime: new Date(t * 1000 + ms) }]);
        }
        expect(
          await source.query(`SELECT "price", "source_time" FROM "price_quote" WHERE "asset" = $1`, [asset]),
        ).toEqual([{ price: 2, source_time: new Date(t * 1000 + 900) }]);
        // One order for both: the newest point of every series is of that second and carries the current price.
        for (const period of PRICE_PERIODS) {
          expect((await writer.series(asset, 'chf', period)).slice(-1)).toEqual([{ time: t, price: 2 }]);
        }
        // So the price the route answers and the head of the chart it answers agree.
        const current = await service.current(asset);
        const chart = await service.history(asset, 'chf', '1d');
        expect(current).toMatchObject({ state: 'known', chf: 2 });
        expect(chart.points.slice(-1)).toEqual([{ time: t, price: current.chf }]);
      } finally {
        await clean();
        await db.close();
      }
    },
  );

  it.each([
    ['a real price replaces a simulated one', false],
    ['a simulated price replaces a real one', true],
  ])(
    'gives the newest point of Bitcoin the mark of its price when, within one second, %s',
    async (_case, laterSimulated) => {
      const db = syncDatabase();
      const tables = ['price_quote', 'price_point', 'price_tick'];
      const own = `"asset" = 'btc' AND "currency" = 'chf'`;
      // What other tests left of Bitcoin in CHF is put back at the end.
      const kept = new Map<string, unknown[]>();
      try {
        for (const table of tables) {
          kept.set(table, await source.query(`SELECT * FROM "${table}" WHERE ${own}`));
          await source.query(`DELETE FROM "${table}" WHERE ${own}`);
        }
        // The series of Bitcoin is the one that keeps the points of both sources: an environment that changes its
        // source writes a real and a simulated price into it, and here both fall into one second, one that is over.
        const t = Math.floor(Date.now() / 1000) - 5;
        const writer = (simulated: boolean) => new PriceWriter(db, simulated);
        const save = (simulated: boolean, ms: number, price: number) =>
          writer(simulated).saveQuotes([
            { asset: 'btc', quotes: [{ currency: 'chf', price }], sourceTime: new Date(t * 1000 + ms) },
          ]);
        const quote = async () =>
          (await source.query(`SELECT "price", "simulated" FROM "price_quote" WHERE ${own}`))[0];
        const heads = () =>
          source.query(
            `SELECT "price", "simulated" FROM "price_point" WHERE ${own} AND "time" = to_timestamp($1)
             ORDER BY "resolution"`,
            [t],
          );
        const all = (point: { price: number; simulated: boolean }) => PRICE_PERIODS.map(() => point);
        // A point before that second in every series, which the current price then extends.
        for (const period of PRICE_PERIODS) {
          const step = PERIOD_STEP_SECONDS[period];
          await writer(!laterSimulated).addPoints('btc', 'chf', period, [{ time: t - step, price: 5 }], step);
        }
        // The price of the former source, 100 ms into the second.
        await save(!laterSimulated, 100, 1);
        expect(await quote()).toEqual({ price: 1, simulated: !laterSimulated });
        expect(await heads()).toEqual(all({ price: 1, simulated: !laterSimulated }));
        // The price of the new source, 900 ms into the same second: the point takes its price and its mark together.
        await save(laterSimulated, 900, 2);
        expect(await quote()).toEqual({ price: 2, simulated: laterSimulated });
        expect(await heads()).toEqual(all({ price: 2, simulated: laterSimulated }));
        // The former source writes its earlier price again, and then one of the same value as the current price: it
        // is not the current price, so neither the price nor the mark of the point follows it.
        await save(!laterSimulated, 100, 1);
        await save(!laterSimulated, 100, 2);
        expect(await quote()).toEqual({ price: 2, simulated: laterSimulated });
        expect(await heads()).toEqual(all({ price: 2, simulated: laterSimulated }));
      } finally {
        for (const table of tables) {
          await source.query(`DELETE FROM "${table}" WHERE ${own}`);
          const rows = kept.get(table) ?? [];
          if (rows.length > 0) {
            await source.query(
              `INSERT INTO "${table}" SELECT * FROM json_populate_recordset(NULL::"${table}", $1::json)`,
              [JSON.stringify(rows)],
            );
          }
        }
        await db.close();
      }
    },
  );

  it('gives a step one point when two fills and the current price write it at once', async () => {
    const db = syncDatabase();
    const other = syncDatabase();
    const holder = new Client({ connectionString: testDatabaseUrl() });
    await holder.connect();
    try {
      await source.query(`DELETE FROM "price_point" WHERE "asset" = 'LINK'`);
      // Starts a step of 5 minutes.
      const t = 1_779_300_000;
      const writers = [new PriceWriter(db), new PriceWriter(other)];
      await writers[0].addPoints('LINK', 'chf', '1d', [{ time: t - 300, price: 1 }], 300);
      // Someone holds the lock of the series of the asset, so every writer has looked before any of them writes.
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))', [
        PRICE_SERIES_ADVISORY_LOCK,
        'LINK',
      ]);
      const fills = [
        writers[0].addPoints('LINK', 'chf', '1d', [{ time: t + 10, price: 10 }], 300),
        writers[1].addPoints('LINK', 'chf', '1d', [{ time: t + 20, price: 20 }], 300),
        // Two points of one step in one fill: the newest of them.
        writers[1].addPoints(
          'LINK',
          'chf',
          '1d',
          [t + 30, t + 40].map((time) => ({ time, price: time - t })),
          300,
        ),
        writers[0].saveQuotes([
          { asset: 'LINK', quotes: [{ currency: 'chf', price: 50 }], sourceTime: new Date((t + 50) * 1000) },
        ]),
      ];
      await pollUntil(async () => {
        const [{ waiting }] = await source.query(
          `SELECT count(*)::int AS "waiting" FROM pg_locks WHERE "locktype" = 'advisory' AND "classid" = $1::oid
             AND NOT "granted"`,
          [PRICE_SERIES_ADVISORY_LOCK],
        );
        return waiting === fills.length;
      });
      await holder.query('COMMIT');
      await Promise.all(fills);
      const points: { time: number }[] = await writers[0].series('LINK', 'chf', '1d');
      const steps = points.map((point) => Math.floor(point.time / 300));
      expect(new Set(steps).size).toBe(steps.length);
      expect(points.filter((point) => point.time >= t)).toHaveLength(1);
      // Of two points of one step in one fill the newest is stored.
      const pair = [
        { time: t + 630, price: 1 },
        { time: t + 640, price: 2 },
      ];
      await writers[0].addPoints('LINK', 'chf', '1d', pair, 300);
      const filled = await writers[0].series('LINK', 'chf', '1d');
      expect(filled.filter((point) => point.time >= t + 600)).toEqual([pair[1]]);
    } finally {
      await holder.end();
      await source.query(`DELETE FROM "price_point" WHERE "asset" = 'LINK'`);
      await source.query(`DELETE FROM "price_quote" WHERE "asset" = 'LINK'`);
      await source.query(`DELETE FROM "price_tick" WHERE "asset" = 'LINK'`);
      await Promise.all([db.close(), other.close()]);
    }
  });

  it('records each request to the source for every job and instance, and lets one of two ask afresh', async () => {
    const [first, second] = [syncDatabase(), syncDatabase()];
    const url = new URL('https://prices.example/simple?ids=bitcoin');
    const read = `SELECT "asked_at", "answered_at" FROM "price_source_request" WHERE "request" = $1`;
    const row = async (): Promise<{ asked_at: Date | null; answered_at: Date | null }> =>
      (await source.query(read, [requestKey(url)]))[0];
    try {
      await source.query(`DELETE FROM "price_source_request"`);
      const instances = [new SourceRequestStore(first), new SourceRequestStore(second)];
      // Two instances ask for a fresh answer at once: one of them may.
      const claims = await Promise.all(instances.map((requests) => requests.beginFresh(url)));
      expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
      const claim = claims.find((entry) => entry !== null)!;
      // While that request is under way no other one asks afresh, and no other URL is held by it.
      await expect(instances[1].beginFresh(url)).resolves.toBeNull();
      await expect(instances[1].beginFresh(new URL(`${url}&x=1`))).resolves.not.toBeNull();
      const shift = (column: string, ms: number) =>
        source.query(
          `UPDATE "price_source_request" SET "${column}" = "${column}" - $1 * interval '1 millisecond'
           WHERE "request" = $2`,
          [ms, claim.request],
        );
      // Its process stopped, maybe after the proxy filled its cache with the answer: the URL stays held after the
      // time a request can take, for the lifetime of the cache as well.
      await shift('asked_at', 20_000);
      await expect(instances[1].beginFresh(url)).resolves.toBeNull();
      // The clock of the database runs on meanwhile: five seconds before the end, and then past it.
      await shift('asked_at', SOURCE_REQUEST_MS - 25_000);
      await expect(instances[1].beginFresh(url)).resolves.toBeNull();
      await shift('asked_at', 5_000);
      const again = await instances[1].beginFresh(url);
      expect(again).not.toBeNull();
      // The answer of the first request: its time is that of the database, and the later request keeps its own note.
      const readAt = (await instances[0].answered(claim, 'fresh'))!;
      const [{ now }]: { now: Date }[] = await source.query(`SELECT clock_timestamp() AS "now"`);
      expect(Math.abs(now.getTime() - readAt.getTime())).toBeLessThan(5000);
      expect(await row()).toMatchObject({ answered_at: readAt });
      expect((await row()).asked_at).not.toBeNull();
      await instances[1].answered(again!, 'fresh');
      expect((await row()).asked_at).toBeNull();
      // Within the cache of the proxy any answer is the stored one: the regular job asks, a fresh answer is refused.
      await expect(instances[0].beginFresh(url)).resolves.toBeNull();
      const regular = await instances[1].begin(url);
      await instances[1].failed(regular);
      expect((await row()).asked_at).toBeNull();
      await expect(instances[0].beginFresh(url)).resolves.toBeNull();
      // Once the cache has let the answer go, a fresh one can be had; a failed request holds nothing.
      await source.query(
        `UPDATE "price_source_request" SET "answered_at" = "answered_at" - $1 * interval '1 millisecond'
         WHERE "request" = $2`,
        [SOURCE_CACHE_MS, claim.request],
      );
      const fresh = await instances[0].beginFresh(url);
      expect(fresh).not.toBeNull();
      await instances[0].failed(fresh!);
      await expect(instances[1].beginFresh(url)).resolves.not.toBeNull();
      // The table holds no address of the source.
      const [{ request }] = await source.query(`SELECT "request" FROM "price_source_request" WHERE "request" = $1`, [
        claim.request,
      ]);
      expect(request).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await source.query(`DELETE FROM "price_source_request"`);
      await Promise.all([first.close(), second.close()]);
    }
  });

  it('leaves the note of a fresh request to a regular one that overtakes it, and reads a hit when its cache was filled', async () => {
    const [first, second] = [syncDatabase(), syncDatabase()];
    const url = new URL('https://prices.example/simple?ids=ethereum');
    const row = async (of = url): Promise<{ asked_at: Date | null; answered_at: Date | null }> =>
      (
        await source.query(`SELECT "asked_at", "answered_at" FROM "price_source_request" WHERE "request" = $1`, [
          requestKey(of),
        ])
      )[0];
    try {
      await source.query(`DELETE FROM "price_source_request"`);
      const [reload, job] = [new SourceRequestStore(first), new SourceRequestStore(second)];
      // A reload holds the URL for a fresh answer; the regular job asks the same URL on another connection.
      const claim = (await reload.beginFresh(url))!;
      const noted = (await row()).asked_at;
      const regular = await job.begin(url);
      // It takes no note: the one of the reload stays, and ending the regular request takes nothing back.
      expect(regular).toEqual({ request: claim.request, askedAt: null, recorded: true, begunAt: expect.any(Date) });
      await job.failed(regular);
      expect(await row()).toEqual({ asked_at: noted, answered_at: null });
      // The proxy answers the regular request first, from the source: that answer is the one that is noted.
      const filled = await job.answered(regular, 'fresh');
      expect(await row()).toEqual({ asked_at: noted, answered_at: filled });
      // The reload then gets it out of the cache: read when the cache was filled, no answer noted, its note taken back.
      await expect(reload.answered(claim, 'hit')).resolves.toEqual(filled);
      expect(await row()).toEqual({ asked_at: null, answered_at: filled });
      await expect(reload.beginFresh(url)).resolves.toBeNull();
      // Half the lifetime of the cache later a hit is still that answer.
      await source.query(
        `UPDATE "price_source_request" SET "answered_at" = "answered_at" - $1 * interval '1 millisecond'`,
        [SOURCE_CACHE_MS / 2],
      );
      const late = (await row()).answered_at;
      await expect(job.answered(await job.begin(url), 'hit')).resolves.toEqual(late);
      // A hit after that: another user of the proxy filled the cache, and nobody here knows when. It has no read time,
      // and none is made up from the clock. The noted answer stays as it is.
      await source.query(`UPDATE "price_source_request" SET "answered_at" = "answered_at" - interval '10 minutes'`);
      const old = (await row()).answered_at;
      await expect(job.answered(await job.begin(url), 'hit')).resolves.toBeNull();
      expect(await row()).toEqual({ asked_at: null, answered_at: old });
      // The same for a URL the record never held: the hit is read, and no answer is noted for it.
      const unknown = new URL(`${url}&x=1`);
      const claimless = { request: requestKey(unknown), askedAt: null, recorded: true };
      await expect(job.answered(claimless, 'hit')).resolves.toBeNull();
      expect(await row(unknown)).toEqual({ asked_at: null, answered_at: null });
      await expect(reload.beginFresh(unknown)).resolves.not.toBeNull();
      // Both at once, on two connections: whichever is first, the URL has one note, never one written over the other.
      for (let round = 0; round < 10; round += 1) {
        const raced = new URL(`${url}&round=${round}`);
        const [fresh, other] = await Promise.all([reload.beginFresh(raced), job.begin(raced)]);
        const notes = [fresh?.askedAt ?? null, other.askedAt].filter((note) => note !== null);
        expect(notes).toHaveLength(1);
        // The note that is stored is that one, so the request that holds it can take it back.
        const [{ same }] = await source.query(
          `SELECT "asked_at" = $2::timestamptz AS "same" FROM "price_source_request" WHERE "request" = $1`,
          [requestKey(raced), notes[0]],
        );
        expect(same).toBe(true);
      }
    } finally {
      await source.query(`DELETE FROM "price_source_request"`);
      await Promise.all([first.close(), second.close()]);
    }
  });

  it('seeds one consistent source per price', async () => {
    const rows: Record<string, unknown>[] = await source.query(`SELECT * FROM "price_source" ORDER BY "asset"`);
    const of = (asset: string) => rows.find((row) => row.asset === asset);
    expect(rows).toHaveLength(1 + 37 + 4 + 3);
    expect(of('BTC')).toMatchObject({ price_asset: 'btc', source: 'market', market_id: 'bitcoin', test_value: false });
    expect(of('test:BTC')).toMatchObject({ price_asset: 'btc', market_id: 'bitcoin', test_value: true });
    expect(of('ETH')).toMatchObject({ price_asset: 'ETH', source: 'market', market_id: 'ethereum' });
    expect(of('WFPS')).toMatchObject({ price_asset: 'FPS', source: 'contract', quote_asset: 'ZCHF' });
    expect(of('DEPS')).toMatchObject({ price_asset: 'nDEPS', source: 'contract', quote_asset: 'dEURO' });
    const without = rows.filter((row) => row.source === null).map((row) => String(row.asset));
    expect(without.sort()).toEqual(['DGC', 'DSC', 'dEURO']);
    expect(of('dEURO')).toMatchObject({ price_asset: null, market_id: null });
    expect(rows.filter((row) => row.test_value !== String(row.asset).startsWith('test:'))).toEqual([]);
    // Assets that share a price share its whole source, and no two prices share a coin of the provider.
    for (const row of rows.filter((entry) => entry.price_asset !== null)) {
      const shared = { ...row };
      delete shared.asset;
      delete shared.test_value;
      for (const other of rows.filter((entry) => entry.price_asset === row.price_asset)) {
        expect(other).toMatchObject(shared);
      }
    }
    const market = rows.filter((row) => row.source === 'market' && row.test_value === false);
    expect(new Set(market.map((row) => row.market_id)).size).toBe(market.length);
  });

  it.each([
    ['a market source without a coin', `('X', 'X', 'market', NULL, NULL, 1)`],
    ['a market source with a quote asset', `('X', 'X', 'market', 'x', 'ZCHF', 1)`],
    ['a contract source without its contract', `('X', 'X', 'contract', NULL, 'ZCHF', 1)`],
    ['a coin without a source', `('X', NULL, NULL, 'x', NULL, NULL)`],
    ['an unknown source', `('X', 'X', 'oracle', 'x', NULL, 1)`],
    ['the key of a fiat balance', `('X', 'eur', 'market', 'x', NULL, 1)`],
    ['an asset key that is none', `('a b', 'X', 'market', 'x', NULL, 1)`],
    ['a coin id that is no path segment', `('X', 'X', 'market', '../x', NULL, 1)`],
    ['a base price of zero', `('X', 'X', 'market', 'x', NULL, 0)`],
  ])('refuses %s', async (_case, values) => {
    await expect(
      source.query(
        `INSERT INTO "price_source" ("asset", "price_asset", "source", "market_id", "quote_asset", "simulated_usd")
         VALUES ${values}`,
      ),
    ).rejects.toThrow('check constraint');
  });

  // `wallet_asset_identity.price_asset` (migration `1799577480000-AssetPriceLink`).
  describe('the price source of an asset of the registry', () => {
    const links = (): Promise<{ id: string; price_asset: string | null }[]> =>
      source.query(`SELECT "id", "price_asset" FROM "wallet_asset_identity" ORDER BY "sort_order"`);

    it('is named by its identity, and every asset with a source of its own key has it', async () => {
      const stored = await links();
      expect(stored.slice(0, 3).map(({ id }) => id)).toEqual(['BTC', 'test:BTC', 'ETH']);
      const withoutSource = stored.filter(({ price_asset }) => price_asset === null).map(({ id }) => id);
      expect(withoutSource.sort()).toEqual(['DGC', 'DSC', 'dEURO']);
      for (const { id, price_asset } of stored.filter((row) => row.price_asset !== null)) {
        expect(price_asset).toBe(id);
      }
      // A later migration that adds an asset names its source too: no price disappears because it was forgotten.
      expect(
        await source.query(
          `SELECT i."id" FROM "wallet_asset_identity" i JOIN "price_source" s ON s."asset" = i."id"
           WHERE i."price_asset" IS NULL AND s."source" IS NOT NULL`,
        ),
      ).toEqual([]);
      await expect(
        source.query(`UPDATE "wallet_asset_identity" SET "price_asset" = 'XYZ' WHERE "id" = 'ETH'`),
      ).rejects.toThrow('wallet_asset_identity_price_asset_fkey');
    });

    it('decides for an asset of the registry; any other listed asset keeps the source of its key', async () => {
      const runner = source.createQueryRunner();
      await runner.startTransaction();
      try {
        // As wallet-api reads it; the owner of the tables changes them in between.
        const read = async (asset: string) => {
          await runner.query(`SET LOCAL ROLE "${API_ROLE}"`);
          const row = await new PriceStore(runner as unknown as DataSource).source(asset);
          await runner.query('RESET ROLE');
          return row;
        };
        const btc = { priceAsset: 'btc', source: 'market', quoteAsset: null };
        expect(await read('BTC')).toEqual({ ...btc, testValue: false });
        expect(await read('test:BTC')).toEqual({ ...btc, testValue: true });
        // Listed for prices, but no asset of the registry.
        await runner.query(`INSERT INTO "price_source" ("asset", "price_asset", "source", "contract_network",
            "contract_address", "contract_decimals", "quote_asset", "simulated_usd")
          SELECT 'XTEST', "price_asset", "source", "contract_network", "contract_address", "contract_decimals",
            "quote_asset", "simulated_usd" FROM "price_source" WHERE "asset" = 'WFPS'`);
        expect(await read('XTEST')).toEqual({
          priceAsset: 'FPS',
          source: 'contract',
          quoteAsset: 'ZCHF',
          testValue: false,
        });
        expect(await read('XYZ')).toBeNull();
        // Another key than its own, and none.
        await runner.query(`UPDATE "wallet_asset_identity" SET "price_asset" = 'WBTC' WHERE "id" = 'ETH'`);
        expect(await read('ETH')).toMatchObject({ priceAsset: 'WBTC', source: 'market' });
        await runner.query(`UPDATE "wallet_asset_identity" SET "price_asset" = NULL WHERE "id" IN ('ETH', 'test:BTC')`);
        const none = { priceAsset: null, source: null, quoteAsset: null };
        expect(await read('ETH')).toEqual({ ...none, testValue: false });
        expect(await read('test:BTC')).toEqual({ ...none, testValue: true });
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    });

    it('goes with its migration and comes back', async () => {
      const before = await links();
      while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'AssetPriceLink%'`)).length > 0) {
        await source.undoLastMigration();
      }
      expect(
        await source.query(
          `SELECT 1 FROM information_schema.columns
           WHERE "table_name" = 'wallet_asset_identity' AND "column_name" = 'price_asset'`,
        ),
      ).toEqual([]);
      await source.runMigrations();
      expect(await links()).toEqual(before);
    });
  });

  it('names each price to keep once, Bitcoin first, and those of contracts only on the simulator', async () => {
    const db = syncDatabase();
    try {
      const real = await new PriceWriter(db).sources();
      expect(real[0]).toEqual({ asset: 'btc', marketId: 'bitcoin', simulatedUsd: 88_000 });
      expect(real).toHaveLength(37);
      expect(new Set(real.map((entry) => entry.asset)).size).toBe(37);
      for (const asset of ['FPS', 'dEURO']) {
        expect(real.map((entry) => entry.asset)).not.toContain(asset);
      }
      const simulated = await new PriceWriter(db, true).sources();
      expect(simulated).toHaveLength(39);
      expect(simulated[0].asset).toBe('btc');
      expect(simulated).toContainEqual({ asset: 'FPS', marketId: 'FPS', simulatedUsd: 1600 });
    } finally {
      await db.close();
    }
  });

  it('stores the prices of several assets at once, and one tick an hour of every asset but Bitcoin', async () => {
    const db = syncDatabase();
    try {
      const writer = new PriceWriter(db);
      const store = new PriceStore(source);
      // Starts an hour.
      const t = 1_779_120_000;
      const save = (seconds: number, price: number) =>
        writer.saveQuotes([
          { asset: 'btc', quotes: [{ currency: 'chf', price }], sourceTime: new Date((t + seconds) * 1000) },
          {
            asset: 'ETH',
            quotes: [
              { currency: 'chf', price: price / 10 },
              { currency: 'usd', price: price / 8 },
            ],
            // Another source time than that of Bitcoin.
            sourceTime: new Date((t + seconds - 5) * 1000),
          },
        ]);
      await writer.addPoints('ETH', 'chf', '1d', [{ time: t, price: 1 }], 300);
      await save(10, 1000);
      await save(70, 2000);
      await save(3700, 4000);
      // The two hours of this test alone: earlier tests leave later prices of Bitcoin.
      const ticks = async (asset: string) =>
        (
          await source.query(
            `SELECT extract(epoch FROM "time")::int - $2::int AS "at", "price" FROM "price_tick"
             WHERE "asset" = $1 AND "currency" = 'chf' AND "time" >= to_timestamp($2::int)
               AND "time" < to_timestamp($2::int + 7200) ORDER BY "time"`,
            [asset, t],
          )
        ).map((row: { at: number; price: number }) => [row.at, row.price]);
      expect(await ticks('btc')).toEqual([
        [10, 1000],
        [70, 2000],
        [3700, 4000],
      ]);
      expect(await ticks('ETH')).toEqual([
        [5, 100],
        [3695, 400],
      ]);
      expect((await store.quotes('ETH')).map(({ currency, price }) => [currency, price])).toEqual([
        ['chf', 400],
        ['usd', 500],
      ]);
      // The points of ETH stay its own: the newest of each step, and the gap of an hour is left to the history job.
      expect((await store.series('chf', '1d', 'ETH'))?.points).toEqual([{ time: t + 65, price: 200 }]);
      expect(await store.series('usd', '1d', 'ETH')).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('counts the history requests of a minute and of a UTC day up to their limits, across a restart', async () => {
    const db = syncDatabase();
    const counted = async () =>
      (
        await source.query(
          `SELECT sum("count")::int AS "day", sum(cardinality("recent"))::int AS "recent" FROM "price_request_day"`,
        )
      )[0];
    // A writer of its own for each request, as after a restart.
    const take = () => historyBudget(new PriceWriter(db)).take();
    try {
      // At the same time, as two instances of the sync service would ask.
      const answers = await Promise.all(Array.from({ length: HISTORY_REQUESTS_PER_MINUTE + 3 }, () => take()));
      expect(answers.filter((answer) => answer === 'granted')).toHaveLength(HISTORY_REQUESTS_PER_MINUTE);
      expect(answers.filter((answer) => answer === 'minute')).toHaveLength(3);
      expect(await counted()).toEqual({ day: 10, recent: 10 });
      // Those of the day before count for the minute, not for the day.
      await source.query(`UPDATE "price_request_day" SET "day" = "day" - 1`);
      expect(await take()).toBe('minute');
      // A minute later the times are dropped with the next request, and the count of the day stays.
      await source.query(
        `UPDATE "price_request_day" SET "day" = "day" + 1, "recent" = ARRAY[now() - interval '1 minute']`,
      );
      expect(await take()).toBe('granted');
      expect(await counted()).toEqual({ day: 11, recent: 1 });
      await source.query(`UPDATE "price_request_day" SET "count" = 359`);
      expect(await take()).toBe('granted');
      expect(await take()).toBe('day');
      expect(await counted()).toMatchObject({ day: 360 });
    } finally {
      await source.query(`DELETE FROM "price_request_day"`);
      await db.close();
    }
  });

  it('fills the prices and a full series of every asset on the simulator, all marked as simulated', async () => {
    const db = syncDatabase();
    try {
      await source.query(`DELETE FROM "price_quote"; DELETE FROM "price_point"`);
      const writer = new PriceWriter(db, true);
      const simulator = new PriceSimulator(() => writer.sources());
      const jobs = priceJobs(SIMULATED_PRICE_CONFIG, simulator, writer, {
        budget: UNLIMITED,
        requests: new UncachedRequests(db),
        log: new MemoryLogger(),
        retry: () => undefined,
      });
      for (const name of ['price-history-1w', 'price-history-assets', 'price-quotes', 'price-quotes-assets']) {
        await jobs.find((job) => job.name === name)!.run();
      }
      const [quotes] = await source.query(
        `SELECT count(*)::int AS "n", count(DISTINCT "asset")::int AS "assets", bool_and("simulated") AS "simulated"
         FROM "price_quote"`,
      );
      expect(quotes).toEqual({ n: 117, assets: 39, simulated: true });
      const series = await source.query(
        `SELECT DISTINCT count(*)::int AS "n" FROM "price_point" WHERE "resolution" = '1w' GROUP BY "asset", "currency"`,
      );
      expect(series.every((row: { n: number }) => row.n >= 168)).toBe(true);
      expect(await source.query(`SELECT DISTINCT "simulated" FROM "price_point"`)).toEqual([{ simulated: true }]);
    } finally {
      await db.close();
    }
    // Four jobs write every series of 39 assets: more than the five seconds of a test without a time of its own.
  }, 60_000);

  describe('beside other assets', () => {
    const now = () => Math.floor(Date.now() / 1000);
    const every = (price: number, time: unknown = now()) => ({
      chf: price,
      eur: price,
      usd: price,
      last_updated_at: time,
    });
    /** Runs jobs of a configured source once each, in this order, with these answers. */
    async function run(names: string[], answer: (url: URL) => unknown): Promise<MemoryLogger> {
      const log = new MemoryLogger();
      const db = syncDatabase();
      try {
        const config = readPriceSyncConfig({
          WALLET_PRICE_URL: 'https://prices.example/simple?ids=bitcoin',
          WALLET_PRICE_HISTORY_URL: 'https://prices.example/coins/bitcoin/chart?c={currency}&d={days}',
          WALLET_PRICE_HOSTS: 'prices.example',
        })!;
        // The simulator of the requests: these tests ask the same URL again at once, as no cache were there.
        const tools = { budget: UNLIMITED, requests: new UncachedRequests(db), log, retry: () => undefined };
        const jobs = priceJobs(config, { getJson: async (url) => answer(url) }, new PriceWriter(db), tools);
        for (const name of names) {
          await jobs.find((job) => job.name === name)!.run();
        }
      } finally {
        await db.close();
      }
      return log;
    }
    async function runQuotes(answer: Record<string, unknown>) {
      const log = await run(['price-quotes', 'price-quotes-assets'], () => answer);
      const troubles = new Map(log.entries.map((entry) => [entry.fields.asset, entry.fields.error]));
      const rows = await source.query(`SELECT DISTINCT "asset" COLLATE "C" AS "asset" FROM "price_quote" ORDER BY 1`);
      return { troubles, assets: rows.map((row: { asset: string }) => row.asset) };
    }

    beforeEach(() => source.query(`DELETE FROM "price_quote"; DELETE FROM "price_point"`));

    it('stores Bitcoin and skips every asset with a source time that is none', async () => {
      const { troubles, assets } = await runQuotes({
        bitcoin: every(88_000),
        ethereum: every(1, 1e13),
        binancecoin: every(1, NaN),
        chainlink: every(1, -1),
        uniswap: every(1, String(now())),
        frankencoin: every(1, now() + 86_400),
        'wrapped-bitcoin': every(88_000),
      });
      expect(assets).toEqual(['WBTC', 'btc']);
      for (const asset of ['ETH', 'BNB', 'LINK', 'UNI', 'ZCHF']) {
        expect(troubles.get(asset)).toBe('malformed price answer: no valid source time');
      }
      expect(troubles.has('btc') || troubles.has('WBTC')).toBe(false);
    });

    it('keeps a point in seconds out of the history of an asset, so it decides no change', async () => {
      const start = now() - 20 * 86_400;
      const prices = Array.from({ length: 20 }, (_, index) => [(start + index * 86_400) * 1000, 100 + index]);
      await run(['price-history-assets'], (url) => {
        const coin = url.pathname.split('/')[2];
        const bad = coin === 'ethereum' ? [[1_700_000_000, 1]] : [];
        return { prices: coin === 'ethereum' ? [...bad, ...prices] : [] };
      });
      const history = await new AssetPriceService(new PriceStore(source)).history('ETH', 'chf', 'all');
      expect(history.points).toHaveLength(20);
      expect(history.change).toMatchObject({ absolute: 19, percent: 19, from: start });
    });

    it('stores Bitcoin and the other assets when the database refuses the row of one', async () => {
      await source.query(`CREATE FUNCTION "refuse_eth"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW."asset" = 'ETH' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
      await source.query(`CREATE TRIGGER "refuse_eth" BEFORE INSERT ON "price_quote"
        FOR EACH ROW EXECUTE FUNCTION "refuse_eth"()`);
      try {
        const answer = { bitcoin: every(88_000), ethereum: every(3000), 'wrapped-bitcoin': every(88_000) };
        const { troubles, assets } = await runQuotes(answer);
        expect(assets).toEqual(['WBTC', 'btc']);
        expect(troubles.get('ETH')).toBe('refused');
      } finally {
        await source.query(`DROP TRIGGER "refuse_eth" ON "price_quote"`);
        await source.query(`DROP FUNCTION "refuse_eth"()`);
      }
    });

    it('stores one answer of the source once, for the time the source names, whoever reads it out of a cache', async () => {
      const config = readPriceSyncConfig({
        WALLET_PRICE_URL: 'https://prices.example/simple?ids=bitcoin',
        WALLET_PRICE_HISTORY_URL: 'https://prices.example/coins/bitcoin/chart?c={currency}&d={days}',
        WALLET_PRICE_HOSTS: 'prices.example',
      })!;
      // The job that derives FPS from the price of ZCHF, which the stored prices of the other assets start: it lives
      // across the reads, as in the service, and says when prices were stored that no event told it of.
      const derived = syncDatabase();
      const contractLog = new MemoryLogger();
      const contracts = contractPriceJob(new ContractPriceStore(derived, false), new PriceWriter(derived), contractLog);
      /**
       * One read of the current prices by each of `instances` new sets of jobs, as after a restart, at the same time.
       * Answers the sync times the jobs told of the prices of the other assets they stored, in ms.
       */
      const read = async (cache: 'fresh' | 'hit', answer: Record<string, unknown>, instances = 1) => {
        const dbs = Array.from({ length: instances }, () => syncDatabase());
        const told: number[] = [];
        try {
          await Promise.all(
            dbs.map(async (db) => {
              const tools = {
                budget: UNLIMITED,
                requests: new SourceRequestStore(db),
                log: new MemoryLogger(),
                retry: () => undefined,
                stored: (syncedAt: Date) => {
                  told.push(syncedAt.getTime());
                  contracts.triggered!({ name: MARKET_PRICES_EVENT, at: syncedAt.getTime() });
                },
              };
              const client = { getJson: async () => answer, getAnswer: async () => ({ body: answer, cache }) };
              const jobs = priceJobs(config, client, new PriceWriter(db), tools);
              for (const name of ['price-quotes', 'price-quotes-assets']) {
                await jobs.find((job) => job.name === name)!.run();
              }
            }),
          );
          await contracts.run();
        } finally {
          await Promise.all(dbs.map((db) => db.close()));
        }
        return told;
      };
      const clock = async (): Promise<number> =>
        new Date((await source.query(`SELECT clock_timestamp() AS "now"`))[0].now).getTime();
      const ticks = async (asset: string): Promise<{ currency: string; time: Date; price: number }[]> =>
        source.query(
          `SELECT "currency", "time", "price"::float8 AS "price" FROM "price_tick" WHERE "asset" = $1
           ORDER BY "time", "currency"`,
          [asset],
        );
      const quote = async (asset: string): Promise<{ price: number; source_time: Date; synced_at: Date }> =>
        (
          await source.query(
            `SELECT "price"::float8 AS "price", "source_time", "synced_at" FROM "price_quote"
             WHERE "asset" = $1 AND "currency" = 'chf'`,
            [asset],
          )
        )[0];
      const clean = `DELETE FROM "price_source_request"; DELETE FROM "price_quote"; DELETE FROM "price_point";
        DELETE FROM "price_tick" WHERE "asset" IN ('btc', 'ETH', 'ZCHF', 'FPS', 'WFPS');
        DELETE FROM "frankencoin_state"; DELETE FROM "price_contract_quote"`;
      await source.query(clean);
      try {
        const all = (time: Date, price: number) => ['chf', 'eur', 'usd'].map((currency) => ({ currency, time, price }));
        // The contract of FPS has a state, and its job has run once: what it finds from now on is new to it.
        await source.query(
          `INSERT INTO "frankencoin_state" VALUES (1, 1, 1, '1324061251906770474102', 2, to_timestamp($1::bigint))`,
          [now() - 60],
        );
        await contracts.run();

        // A quiet price: the source has named it for ten minutes, and ZCHF for a little longer. The cache of the proxy
        // holds that answer, and this service never read it from the source.
        const quiet = new Date((now() - 600) * 1000);
        const quietZchf = new Date(quiet.getTime() - 20_000);
        const still = {
          bitcoin: every(87_000, quiet.getTime() / 1000),
          ethereum: every(2900, quiet.getTime() / 1000),
          frankencoin: every(1.002, quietZchf.getTime() / 1000),
        };
        const begun = await clock();
        const [told] = await read('hit', still);
        const ended = await clock();
        // The price is stored for the time the source names, in the tick the receipts read as well.
        const first = await quote('btc');
        expect(first).toMatchObject({ price: 87_000, source_time: quiet });
        expect(await ticks('btc')).toEqual(all(quiet, 87_000));
        expect(await ticks('ETH')).toEqual(all(quiet, 2900));
        // It counts as synced when the cache that answered can have been filled at the earliest: the lifetime of the
        // cache before the request was begun. So a price that such hits confirm is current, however old its time is.
        expect(first.synced_at.getTime()).toBeGreaterThanOrEqual(begun - SOURCE_CACHE_MS);
        expect(first.synced_at.getTime()).toBeLessThanOrEqual(ended - SOURCE_CACHE_MS);
        // The other assets of the answer have one sync time, each at its own source time, and the event tells exactly
        // that time: the job of the contract prices finds the prices it was told of, and logs no missed event.
        expect(await quote('ETH')).toEqual({ price: 2900, source_time: quiet, synced_at: new Date(told) });
        expect(await quote('ZCHF')).toEqual({ price: 1.002, source_time: quietZchf, synced_at: new Date(told) });
        expect(contractLog.entries).toEqual([]);
        expect((await quote('FPS')).price).toBeCloseTo(1324.0612519 * 1.002, 6);
        // The same answer again, by jobs that started anew, and then by two instances at once: still one price at the
        // one time, and a sync time that only goes on.
        const again = await read('hit', still);
        const twoAtOnce = await read('hit', still, 2);
        expect(await ticks('btc')).toEqual(all(quiet, 87_000));
        expect(await ticks('ETH')).toEqual(all(quiet, 2900));
        expect((await quote('btc')).synced_at.getTime()).toBeGreaterThanOrEqual(first.synced_at.getTime());
        expect(again).toHaveLength(1);
        expect(twoAtOnce).toHaveLength(2);
        expect((await quote('ZCHF')).synced_at.getTime()).toBe(Math.max(told, ...again, ...twoAtOnce));
        expect(contractLog.entries).toEqual([]);
        // A receipt of a transaction near that time reads the price at the time of the source, and none before it.
        const receipts = new ReceiptPriceStore(source);
        const beforeQuiet = new Date(quiet.getTime() - 40_000);
        const atQuiet = { price: 87_000, time: quiet, source: 'tick' };
        await expect(receipts.priceAt('chf', beforeQuiet)).resolves.toEqual(atQuiet);
        await expect(receipts.priceAt('chf', new Date(first.synced_at.getTime() - 60_000))).resolves.toBeNull();

        // The source names a new time for its prices: a few seconds ago, later than the cache can be proved to hold.
        await source.query(`DELETE FROM "price_source_request"`);
        const named = new Date((now() - 5) * 1000);
        const answer = {
          bitcoin: every(88_000, named.getTime() / 1000),
          ethereum: every(3000, named.getTime() / 1000),
          frankencoin: every(1.003, named.getTime() / 1000 - 20),
        };
        const once = [...all(quiet, 87_000), ...all(named, 88_000)];
        // The first read of it out of the cache: a price is never synced before the time it is of.
        const [newer] = await read('hit', answer);
        expect(await ticks('btc')).toEqual(once);
        expect(await quote('btc')).toEqual({ price: 88_000, source_time: named, synced_at: named });
        expect(await quote('ETH')).toEqual({ price: 3000, source_time: named, synced_at: named });
        // ZCHF has its own, earlier time in that answer, and the sync time of the answer: the one the event told.
        expect(newer).toBe(named.getTime());
        expect(await quote('ZCHF')).toEqual({
          price: 1.003,
          source_time: new Date(named.getTime() - 20_000),
          synced_at: named,
        });
        expect(contractLog.entries).toEqual([]);
        // The next read of the same answer, by jobs that started anew, and then by two instances at once: the price has
        // the time of the source at each of them, so it is stored once and nothing counts as read later.
        await read('hit', answer);
        await read('hit', answer, 2);
        expect(await ticks('btc')).toEqual(once);
        expect(await quote('btc')).toEqual({ price: 88_000, source_time: named, synced_at: named });
        expect(contractLog.entries).toEqual([]);
        // A receipt of a transaction before that time reads the price at its own time, and no other one before it.
        const before = new Date(named.getTime() - 40_000);
        await expect(receipts.priceAt('chf', before)).resolves.toEqual({ price: 88_000, time: named, source: 'tick' });
        // Then this service is the one the source answers: the same price at the same time, now read at a known time.
        await read('fresh', answer);
        expect(await ticks('btc')).toEqual(once);
        const synced = (await quote('btc')).synced_at;
        expect(synced.getTime()).toBeGreaterThan(named.getTime());
        expect(await quote('btc')).toEqual({ price: 88_000, source_time: named, synced_at: synced });
        // A hit in the cache that answer filled is that answer, and one after the cache let it go is nobody's again.
        await read('hit', answer);
        await source.query(`UPDATE "price_source_request" SET "answered_at" = "answered_at" - interval '10 minutes'`);
        await read('hit', answer, 2);
        expect(await ticks('btc')).toEqual(once);
        expect(await quote('btc')).toEqual({ price: 88_000, source_time: named, synced_at: synced });
        await expect(receipts.priceAt('chf', before)).resolves.toEqual({ price: 88_000, time: named, source: 'tick' });
        // A newer answer of the source in a cache nobody here filled: one more price, at the time the source names, and
        // the prices count as read no later than the last read this service knows the time of.
        const later = new Date(named.getTime() + 3000);
        await read('hit', { bitcoin: every(88_100, later.getTime() / 1000) });
        await read('hit', { bitcoin: every(88_100, later.getTime() / 1000) }, 2);
        const twice = [...once, ...all(later, 88_100)];
        expect(await ticks('btc')).toEqual(twice);
        expect(await quote('btc')).toEqual({ price: 88_100, source_time: later, synced_at: synced });
        // A time the source names that has not come: nothing of it is stored while nobody knows when it was read.
        await read('hit', { bitcoin: every(90_000, now() + 600) });
        expect(await ticks('btc')).toEqual(twice);
        expect(await quote('btc')).toEqual({ price: 88_100, source_time: later, synced_at: synced });
        // Whatever was read: every sync of the prices of the other assets that was stored was told.
        expect(contractLog.entries).toEqual([]);
      } finally {
        await derived.close();
        await source.query(clean);
      }
    });
  });

  it('never mixes simulated and real points of an asset once the source changes, and keeps those of Bitcoin', async () => {
    const db = syncDatabase();
    try {
      await source.query(`DELETE FROM "price_quote"; DELETE FROM "price_point"; DELETE FROM "price_tick"`);
      const simulator = new PriceWriter(db, true);
      const real = new PriceWriter(db);
      const service = new AssetPriceService(new PriceStore(source));
      // Starts a step of 5 minutes.
      const t = 1_779_120_000;
      const save = (writer: PriceWriter, price: number, seconds: number) =>
        writer.saveQuotes(
          ['btc', 'ETH'].map((asset) => ({
            asset,
            quotes: [{ currency: 'chf' as const, price }],
            sourceTime: new Date((t + seconds) * 1000),
          })),
        );
      const points = async (asset: string) =>
        (
          await source.query(`SELECT "price", "simulated" FROM "price_point" WHERE "asset" = $1 ORDER BY "time"`, [
            asset,
          ])
        ).map((row: { price: number; simulated: boolean }) => [row.price, row.simulated]);
      const history = async (asset: string) => service.history(asset, 'chf', '1d');

      const start = [
        { time: t, price: 1 },
        { time: t + 300, price: 2 },
      ];
      await simulator.addPoints('btc', 'chf', '1d', start, 300);
      await simulator.addPoints('ETH', 'chf', '1d', start, 300);
      // Marked before the first current price is stored.
      expect(await history('ETH')).toMatchObject({ simulated: true, change: { absolute: 1 } });
      await save(simulator, 3, 600);
      const simulated = [
        [1, true],
        [2, true],
        [3, true],
      ];
      expect(await points('btc')).toEqual(simulated);
      expect(await points('ETH')).toEqual(simulated);
      // The ticks have no mark, so a simulated price of another asset than Bitcoin is not kept there.
      expect(await source.query(`SELECT DISTINCT "asset" FROM "price_tick"`)).toEqual([{ asset: 'btc' }]);

      await save(real, 4, 900);
      expect(await points('btc')).toEqual([...simulated, [4, false]]);
      expect(await points('ETH')).toEqual([]);
      expect(await history('BTC')).toMatchObject({ simulated: true, change: null });
      expect(await history('ETH')).toMatchObject({ state: 'unknown', reason: 'not_synced', simulated: false });

      // The history job may come first after the change.
      await simulator.addPoints('ETH', 'chf', '1d', start, 300);
      await real.dropOtherSource('btc', 'chf', '1d');
      await real.dropOtherSource('ETH', 'chf', '1d');
      expect(await points('btc')).toHaveLength(4);
      expect(await points('ETH')).toEqual([]);
      await real.addPoints('ETH', 'chf', '1d', start, 300);
      expect(await history('ETH')).toMatchObject({ simulated: false, change: { absolute: 1 } });
    } finally {
      await db.close();
    }
  });

  it('marks the points the simulator of the previous build wrote without a mark, and no real one', async () => {
    const db = syncDatabase();
    try {
      await source.query(`DELETE FROM "price_quote"; DELETE FROM "price_point"`);
      // Starts a step of 5 minutes.
      const t = 1_779_120_000;
      const service = new AssetPriceService(new PriceStore(source));
      const history = async () => service.history('BTC', 'chf', '1d', (t + 700) * 1000);
      const invented = [t, t + 300].map((time) => ({ time, price: simulatedPrice('chf', time) }));
      // An empty series the previous build filled: its points have no mark, its current price has one.
      await new PriceWriter(db).addPoints('btc', 'chf', '1d', invented, 300);
      expect(await history()).toMatchObject({ simulated: false, change: { from: t } });
      const simulator = new PriceWriter(db, true);
      const quotes = [{ currency: 'chf' as const, price: simulatedPrice('chf', t + 600) }];
      await simulator.saveQuotes([{ asset: 'btc', quotes, sourceTime: new Date((t + 600) * 1000) }]);
      expect(await history()).toMatchObject({ simulated: true, change: null });

      const isSimulated = (currency: 'chf' | 'eur' | 'usd', time: number, price: number) =>
        price === simulatedPrice(currency, time);
      await simulator.markSimulated(isSimulated);
      expect(await history()).toMatchObject({ simulated: true, change: { from: t, to: t + 600 } });

      // A real point, of a time with a source, stays real.
      await new PriceWriter(db).addPoints('btc', 'chf', '1d', [{ time: t - 300, price: 1 }], 300);
      await simulator.markSimulated(isSimulated);
      expect(
        await source.query(`SELECT "price", "simulated" FROM "price_point" WHERE NOT "simulated" OR "price" = 1`),
      ).toEqual([{ price: 1, simulated: false }]);
      expect(await history()).toMatchObject({ simulated: true, change: null });
    } finally {
      await db.close();
    }
  });

  describe('the live event of the assets', () => {
    const T = 1_779_120_000;
    let db: SyncDatabase;
    let listen: Client;
    let received: string[] = [];
    let marker = 0;

    beforeAll(async () => {
      // As the role that writes the prices in production.
      db = SyncDatabase.connect(
        testDatabaseUrl(),
        new MemoryLogger(),
        (config) => new Pool({ ...config, options: `-c role=${SYNC_ROLE}` }),
      );
      listen = new Client({ connectionString: testDatabaseUrl() });
      await listen.connect();
      listen.on('notification', ({ payload }) => received.push(payload ?? ''));
      await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
    });

    afterAll(async () => {
      await listen?.end();
      await db?.close();
    });

    beforeEach(() => source.query(`DELETE FROM "price_quote"; DELETE FROM "price_point"; DELETE FROM "price_tick"`));

    /** Everything committed before a marker of its own arrives before it. */
    async function settle(): Promise<string[]> {
      const last = `marker ${++marker}`;
      await listen.query('SELECT pg_notify($1, $2)', [LIVE_EVENTS_CHANNEL, last]);
      await pollUntil(() => received.includes(last));
      return received.filter((payload) => payload !== last).sort();
    }
    async function notified(write: () => Promise<unknown>): Promise<string[]> {
      await settle();
      received = [];
      await write();
      return (await settle()).filter((payload) => !payload.startsWith(ASSETS_SYNCED));
    }
    // Each write is a read of its own, later than the one before: the sync of a price is announced when its sync time
    // moves, and two writes that read the clock in the same millisecond would have the same one.
    let lastRead = 0;
    const save = (assets: string[], seconds: number, price = 1) => {
      lastRead = Math.max(Date.now(), lastRead + 1);
      const readAt = new Date(lastRead);
      return new PriceWriter(db).saveQuotes(
        assets.map((asset) => ({
          asset,
          quotes: (['chf', 'eur', 'usd'] as const).map((currency) => ({ currency, price })),
          sourceTime: new Date((T + seconds) * 1000),
          readAt,
        })),
      );
    };
    const fill = (asset: string) =>
      new PriceWriter(db).addPoints(asset, 'chf', '1d', [{ time: T - 300, price: 1 }], 300);

    it('names each asset of a stored price once, whatever the currencies, and every asset that shares it', async () => {
      expect(await notified(() => save(['btc', 'ETH', 'FPS'], 0))).toEqual([
        'asset:price:BTC',
        'asset:price:ETH',
        'asset:price:FPS',
        'asset:price:WFPS',
        'asset:price:test:BTC',
      ]);
      // A fiat balance's rate is no asset.
      expect(await notified(() => save(['eur'], 0))).toEqual([]);
    });

    it('names an asset for a newer price, and only announces the sync of one written again', async () => {
      await save(['ETH', 'UNI'], 0);
      expect(await notified(() => save(['ETH', 'UNI'], 0))).toEqual([]);
      const synced = () => received.filter((payload) => payload.startsWith(ASSETS_SYNCED));
      expect(synced()).toEqual(['asset:synced:ETH,UNI']);
      expect(await notified(() => save(['ETH'], 60, 2))).toEqual(['asset:price:ETH']);
      // Nothing was written: the cleaning of a series that has nothing to drop.
      await notified(() => new PriceWriter(db).prune('ETH', 'chf', '1d', T, 900));
      expect(synced()).toEqual([]);
      // A fiat balance's rate is no asset, and every asset that shares a price is named.
      await save(['eur', 'btc'], 0);
      await notified(() => save(['eur'], 0));
      expect(synced()).toEqual([]);
      await notified(() => save(['eur', 'btc'], 0));
      expect(synced()).toEqual(['asset:synced:BTC,test:BTC']);
    });

    it('announces the sync of any number of assets, in as many notifications as they need', async () => {
      // More of the longest keys than one payload of Postgres can hold.
      const count = 400;
      const added = `"asset" LIKE 'test:0%'`;
      await source.query(
        `INSERT INTO "price_source" ("asset", "test_value", "price_asset", "source", "market_id", "simulated_usd")
         SELECT 'test:' || lpad(n::text, 16, '0'), true, 'ETH', 'market', 'ethereum', 1 FROM generate_series(1, $1) AS n`,
        [count],
      );
      try {
        await save(['ETH'], 0);
        expect(await notified(() => save(['ETH'], 0))).toEqual([]);
        const parts = received.filter((payload) => payload.startsWith(ASSETS_SYNCED)).map(parseSyncedAssets);
        expect(parts.map((keys) => keys?.length).sort()).toEqual([1, ...Array(count / SYNCED_ASSETS_MAX).fill(100)]);
        const listed: { asset: string }[] = await source.query(
          `SELECT "asset" FROM "price_source" WHERE "price_asset" = 'ETH'`,
        );
        expect(parts.flat().sort()).toEqual(listed.map(({ asset }) => asset).sort());
      } finally {
        await source.query(`DELETE FROM "price_source" WHERE ${added}`);
      }
    });

    it('tells that a price is known again when its write is committed after it turned stale', async () => {
      // Five seconds before its limit of two minutes.
      await source.query(`INSERT INTO "price_quote" VALUES
        ('ETH', 'chf', 1, now() - interval '10 minutes', now() - interval '115 seconds')`);
      const states = new AssetStateStore(source);
      const hub = new LiveEventsHub(featuresWith({}), networksWith(), poolConnectionSource(source), states);
      const service = new AssetPriceService(new PriceStore(source));
      const events: string[] = [];
      try {
        hub.onModuleInit();
        await pollUntil(() => hub.listening);
        const assets = (event: string) => events.push(event);
        hub.add('account-a', { ready: jest.fn(), changed: jest.fn(), assets, close: jest.fn() });
        await db.transaction(async (tx) => {
          const open = { query: tx.query, transaction: (work: (q: typeof tx) => Promise<unknown>) => work(tx) };
          // The same source time again: this write alone changes no answer.
          const quotes = [{ currency: 'chf' as const, price: 1 }];
          await new PriceWriter(open as never).saveQuotes([{ asset: 'ETH', quotes, sourceTime: new Date(T * 1000) }]);
          await pollUntil(() => events.length === 1);
          expect(await service.current('ETH')).toMatchObject({ state: 'stale' });
        });
        await pollUntil(() => events.length === 2);
        expect(await service.current('ETH')).toMatchObject({ state: 'known' });
        const event = assetsEvent({ price: ['ETH'], history: [] });
        expect(events).toEqual([event, event]);
      } finally {
        hub.onModuleDestroy();
      }
      // The price turns stale five seconds after the start: the test waits for that instant.
    }, 30_000);

    it('logs the event of a stored price that never came, and delivers its answer all the same', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      await source.query(`INSERT INTO "price_quote" VALUES
        ('ETH', 'chf', 1, now() - interval '10 minutes', now() - interval '3 minutes'),
        ('UNI', 'chf', 1, now() - interval '10 minutes', now() - interval '115 seconds')`);
      const states = new AssetStateStore(source);
      const read = jest.spyOn(states, 'read');
      const hub = new LiveEventsHub(featuresWith({}), networksWith(), poolConnectionSource(source), states);
      const events: string[] = [];
      try {
        hub.onModuleInit();
        await pollUntil(() => hub.listening);
        hub.add('a', { ready: jest.fn(), changed: jest.fn(), assets: (event) => events.push(event), close: jest.fn() });
        await read.mock.results[0].value;
        await source.query(`ALTER TABLE "price_quote" DISABLE TRIGGER USER`);
        try {
          await save(['ETH'], 0);
        } finally {
          await source.query(`ALTER TABLE "price_quote" ENABLE TRIGGER USER`);
        }
        // Found when UNI turns stale.
        await pollUntil(() => events.length === 1 && warn.mock.calls.length === 1);
        expect(events).toEqual([assetsEvent({ price: ['ETH', 'UNI'], history: [] })]);
        expect(warn.mock.calls[0][0]).toMatch(/^asset price event missed: .* of ETH$/);
      } finally {
        hub.onModuleDestroy();
        warn.mockRestore();
      }
      // UNI turns stale five seconds after the start: the test waits for that instant.
    }, 30_000);

    it('derives FPS and WFPS from the stored state of the contract and the price of ZCHF, and collects them', async () => {
      const now = Math.floor(Date.now() / 1000);
      const service = new AssetPriceService(new PriceStore(source));
      // `holdings`: the equity and the shares of the contract; without either it has no price.
      const state = (price: string, height: number, seconds: number, holdings: [number, number] = [1, 1]) =>
        source.query(
          `INSERT INTO "frankencoin_state" VALUES (1, $4, $5, $1, $2, to_timestamp($3::bigint)) ON CONFLICT ("id")
           DO UPDATE SET "price" = EXCLUDED."price", "height" = EXCLUDED."height", "block_time" = EXCLUDED."block_time",
             "equity" = EXCLUDED."equity", "total_supply" = EXCLUDED."total_supply"`,
          [price, height, seconds, ...holdings],
        );
      const ONE = '1000000000000000000';
      const zchf = (price: number, seconds: number) =>
        new PriceWriter(db).saveQuotes([
          { asset: 'ZCHF', quotes: [{ currency: 'chf', price }], sourceTime: new Date(seconds * 1000) },
        ]);
      // As the role of the sync service.
      const derive = (simulated = false) =>
        contractPriceJob(
          new ContractPriceStore(db, simulated),
          new PriceWriter(db, simulated),
          new MemoryLogger(),
        ).run();
      const both = ['asset:price:FPS', 'asset:price:WFPS'];
      const history = ['asset:history:FPS', 'asset:history:WFPS'];
      try {
        expect(await notified(derive)).toEqual([]);
        // Without equity or shares the contract answers a constant, which is no price: the route says that it has none.
        await state(ONE, 1, now - 60, [0, 0]);
        expect(await notified(derive)).toEqual(both);
        expect(await service.current('FPS')).toMatchObject({ reason: 'no_price', contractPrice: null });
        expect(await source.query(`SELECT "price" FROM "price_contract_quote"`)).toEqual([{ price: null }]);

        await state('1324061251906770474102', 2, now - 50);
        expect(await notified(derive)).toEqual(both);
        const contractPrice = { price: '1324.061251906770474102', asset: 'ZCHF' };
        const none = { chf: null, eur: null, usd: null };
        for (const asset of ['FPS', 'WFPS']) {
          const price = await service.current(asset);
          expect(price).toMatchObject({ state: 'unknown', reason: 'quote_unknown', contractPrice, ...none });
        }

        await zchf(1.002, now - 40);
        expect(await notified(derive)).toEqual([...history, ...both]);
        const price = await service.current('WFPS');
        expect(price).toMatchObject({ state: 'known', source: 'contract', contractPrice, eur: null, usd: null });
        expect(price.chf).toBeCloseTo(1324.0612519 * 1.002, 6);
        expect(price.sourceTime).toBe(new Date((now - 50) * 1000).toISOString());

        // Another price of ZCHF at the same block: the older time stays, and the price follows, also in the chart.
        await zchf(2, now - 30);
        expect(await notified(derive)).toEqual([...history, ...both]);
        const chart = await service.history('FPS', 'chf', '1d');
        expect(chart).toMatchObject({ source: 'contract', state: 'known', simulated: false });
        expect(chart.points.map(({ time }) => time)).toEqual([now - 50]);
        expect(chart.points[0].price).toBeCloseTo(1324.0612519 * 2, 6);
        expect((await service.history('FPS', 'usd', '1d')).reason).toBe('not_synced');
        // The same again changes no answer.
        expect(await notified(derive)).toEqual([]);

        // The contract loses its equity, or its shares, or has both and a price of zero, which the equity divided by
        // the shares rounds down to: the derived prices are unknown at once, with the reason, and never zero, and never
        // the ones stored before. The open apps are told, and the points of the chart stay.
        for (const [height, holdings, again, without] of [
          [3, [0, 5], 1, ONE],
          [5, [5, 0], 3, ONE],
          [7, [1, 5], 4, '0'],
        ] as [number, [number, number], number, string][]) {
          await state(without, height, now - 28 + height, holdings);
          expect(await notified(derive)).toEqual(both);
          for (const asset of ['FPS', 'WFPS']) {
            expect(await service.current(asset)).toMatchObject({
              state: 'unknown',
              reason: 'no_price',
              contractPrice: null,
              ...none,
            });
          }
          expect(await source.query(`SELECT "price" FROM "price_quote" WHERE "asset" = 'FPS'`)).toEqual([]);
          expect(await source.query(`SELECT "price" FROM "price_contract_quote"`)).toEqual([{ price: null }]);
          expect((await service.history('FPS', 'chf', '1d')).points).not.toHaveLength(0);
          // The same state again tells nothing.
          expect(await notified(derive)).toEqual([]);
          // It has a price again, the first time of exactly one ZCHF: a price as any other.
          await state(`${again}${ONE.slice(1)}`, height + 1, now - 27 + height);
          expect(await notified(derive)).toEqual([...history, ...both]);
          expect(await service.current('WFPS')).toMatchObject({
            state: 'known',
            chf: again * 2,
            contractPrice: { price: String(again), asset: 'ZCHF' },
          });
        }

        // On an environment with the EVM simulator the state is invented, so the price is.
        await state('1350000000000000000000', 9, now - 15);
        await derive(true);
        expect(await service.current('FPS')).toMatchObject({ reason: 'simulated', contractPrice: null, ...none });
        expect((await service.history('FPS', 'chf', '1d')).simulated).toBe(true);
      } finally {
        await source.query(`DELETE FROM "frankencoin_state"; DELETE FROM "price_contract_quote"`);
      }
    });

    it('lets no derivation that read earlier store over that of a newer state, whichever ends first', async () => {
      const now = Math.floor(Date.now() / 1000);
      const state = (price: string, height: number, seconds: number) =>
        source.query(
          `INSERT INTO "frankencoin_state" VALUES (1, 1, 1, $1, $2, to_timestamp($3::bigint)) ON CONFLICT ("id")
           DO UPDATE SET "price" = EXCLUDED."price", "height" = EXCLUDED."height", "block_time" = EXCLUDED."block_time"`,
          [price, height, seconds],
        );
      const store = new ContractPriceStore(db, false);
      const writer = new PriceWriter(db);
      const zchf = (price: number, seconds: number) =>
        writer.saveQuotes([
          { asset: 'ZCHF', quotes: [{ currency: 'chf', price }], sourceTime: new Date((now - seconds) * 1000) },
        ]);
      const inFrancs = async () =>
        (await source.query(`SELECT "price", "source_time" FROM "price_quote" WHERE "asset" = 'FPS'`))[0];
      const inZchf = async () => {
        const rows: { price: string }[] = await source.query(
          `SELECT "price"::text AS "price" FROM "price_contract_quote"`,
        );
        return rows.map((row) => row.price);
      };
      try {
        // The market price has the older time of the two sources, so every price derived with it has that time.
        await zchf(1, 120);
        await state('1300000000000000000000', 2, now - 60);
        const earlier = (await store.read())!;
        await state('1400000000000000000000', 3, now - 30);
        const later = (await store.read())!;
        // The later read ends first. What the earlier one derived is of a state that is stored no more.
        expect(await deriveContractPrice(store, writer, later)).toBe('stored');
        expect(await deriveContractPrice(store, writer, earlier)).toBe('replaced');
        expect(await inFrancs()).toEqual({ price: 1400, source_time: new Date((now - 120) * 1000) });
        expect(await inZchf()).toEqual(['1400']);
        // A stored state that went back to the earlier block: the answer of the later block stays, in both.
        await state('1300000000000000000000', 2, now - 60);
        expect(await deriveContractPrice(store, writer, (await store.read())!)).toBe('older');
        expect(await inFrancs()).toMatchObject({ price: 1400 });
        expect(await inZchf()).toEqual(['1400']);
        // Another market price replaces what a derivation read as well.
        await state('1400000000000000000000', 3, now - 30);
        const before = (await store.read())!;
        await zchf(2, 100);
        expect(await deriveContractPrice(store, writer, before)).toBe('replaced');
        expect(await inFrancs()).toMatchObject({ price: 1400 });
        expect(await deriveContractPrice(store, writer, (await store.read())!)).toBe('stored');
        expect(await inFrancs()).toEqual({ price: 2800, source_time: new Date((now - 100) * 1000) });
      } finally {
        await source.query(`DELETE FROM "frankencoin_state"; DELETE FROM "price_contract_quote"`);
      }
    });

    describe('a block of the same time that took the place of another', () => {
      const now = Math.floor(Date.now() / 1000);
      const state = (price: number, height: number) =>
        source.query(
          `INSERT INTO "frankencoin_state" VALUES (1, 1, 1, $1, $2, to_timestamp($3::bigint)) ON CONFLICT ("id")
           DO UPDATE SET "price" = EXCLUDED."price", "height" = EXCLUDED."height", "block_time" = EXCLUDED."block_time"`,
          [`${price}000000000000000000`, height, now - 60],
        );
      /** The answer of the contract and the price derived from it, as stored and as the route answers them. */
      const stored = async () => {
        const [contract]: { price: string }[] = await source.query(
          `SELECT "price"::text AS "price" FROM "price_contract_quote" WHERE "price_asset" = 'FPS'`,
        );
        const [fiat]: { price: number }[] = await source.query(
          `SELECT "price" FROM "price_quote" WHERE "asset" = 'FPS' AND "currency" = 'chf'`,
        );
        const answer = await new AssetPriceService(new PriceStore(source)).current('FPS');
        return [contract.price, fiat.price, answer.contractPrice?.price, answer.chf];
      };

      afterEach(() => source.query(`DELETE FROM "frankencoin_state"; DELETE FROM "price_contract_quote"`));

      // The price of ZCHF is older than the block, or newer: the derived price has the time of the older of the two.
      it.each([120, 30])(
        'replaces the answer of the contract and the derived price together, both ways (ZCHF %s s old)',
        async (age) => {
          const store = new ContractPriceStore(db, false);
          const writer = new PriceWriter(db);
          const derive = async () => deriveContractPrice(store, writer, (await store.read())!);
          await writer.saveQuotes([
            { asset: 'ZCHF', quotes: [{ currency: 'chf', price: 1 }], sourceTime: new Date((now - age) * 1000) },
          ]);
          await state(1300, 5);
          expect(await derive()).toBe('stored');
          expect(await stored()).toEqual(['1300', 1300, '1300', 1300]);
          // Another block of the same time, with another price.
          await state(1310, 5);
          expect(await notified(derive)).toEqual([
            'asset:history:FPS',
            'asset:history:WFPS',
            'asset:price:FPS',
            'asset:price:WFPS',
          ]);
          expect(await stored()).toEqual(['1310', 1310, '1310', 1310]);
          // And the first one again.
          await state(1300, 5);
          expect(await derive()).toBe('stored');
          expect(await stored()).toEqual(['1300', 1300, '1300', 1300]);
          // The same answer once more is stored already: nothing changes, and nothing is told.
          expect(await notified(async () => expect(await derive()).toBe('stored'))).toEqual([]);
          // A derivation that read the block before it was replaced stores neither of the two.
          const before = (await store.read())!;
          await state(1310, 6);
          expect(await deriveContractPrice(store, writer, before)).toBe('replaced');
          expect(await stored()).toEqual(['1300', 1300, '1300', 1300]);
          expect(await derive()).toBe('stored');
          expect(await stored()).toEqual(['1310', 1310, '1310', 1310]);
        },
      );

      it('answers the price and the answer of the contract of one state while both are replaced again and again', async () => {
        const store = new ContractPriceStore(db, false);
        const writer = new PriceWriter(db);
        await writer.saveQuotes([
          { asset: 'ZCHF', quotes: [{ currency: 'chf', price: 1 }], sourceTime: new Date((now - 120) * 1000) },
        ]);
        const service = new AssetPriceService(new PriceStore(source));
        let writing = true;
        const writes = (async () => {
          for (let round = 0; round < 40; round += 1) {
            await state(round % 2 === 0 ? 1300 : 1310, 5);
            await deriveContractPrice(store, writer, (await store.read())!);
          }
          writing = false;
        })();
        const answers: [string | undefined, number | null][] = [];
        while (writing) {
          const answer = await service.current('WFPS');
          answers.push([answer.contractPrice?.price, answer.chf]);
        }
        await writes;
        const apart = answers.filter(([contract, chf]) => contract !== undefined && Number(contract) !== chf);
        expect(apart).toEqual([]);
        expect(answers.length).toBeGreaterThan(0);
      });

      /** Commits `write` once, right after the first read of the next read snapshot of wallet-api. */
      const commitAfterFirstRead = (write: () => Promise<unknown>) => {
        const create = source.createQueryRunner.bind(source);
        let isDone = false;
        return jest.spyOn(source, 'createQueryRunner').mockImplementation((...args) => {
          const runner = create(...args);
          const query = runner.query.bind(runner) as (...all: unknown[]) => Promise<unknown>;
          runner.query = (async (...all: unknown[]) => {
            const rows = await query(...all);
            if (!isDone && /^\s*SELECT/.test(String(all[0]))) {
              isDone = true;
              await write();
            }
            return rows;
          }) as typeof runner.query;
          return runner;
        });
      };

      it('reads the rows of an asset for the watch as one state, with a commit between its statements', async () => {
        const store = new ContractPriceStore(db, false);
        const writer = new PriceWriter(db);
        await writer.saveQuotes([
          { asset: 'ZCHF', quotes: [{ currency: 'chf', price: 1 }], sourceTime: new Date((now - 120) * 1000) },
        ]);
        await state(1300, 5);
        await deriveContractPrice(store, writer, (await store.read())!);
        const spy = commitAfterFirstRead(async () => {
          await state(1310, 5);
          expect(await deriveContractPrice(store, writer, (await store.read())!)).toBe('stored');
        });
        try {
          const rows = await new AssetStateStore(source).read();
          const fps = rows.find(({ asset }) => asset === 'FPS')!;
          // The answer of the contract is read first, the prices after the commit: both are of the state before it.
          expect([fps.contract?.price, fps.quotes.map(({ price }) => price)]).toEqual(['1300', [1300]]);
          expect(await stored()).toEqual(['1310', 1310, '1310', 1310]);
        } finally {
          spy.mockRestore();
        }
      });

      it('answers a history and the current price it is judged with as one state, with a commit between them', async () => {
        const T0 = now - 600;
        const real = new PriceWriter(db);
        await real.addPoints('ETH', 'chf', '1d', [{ time: T0, price: 5 }], 300);
        await real.saveQuotes([
          { asset: 'ETH', quotes: [{ currency: 'chf', price: 6 }], sourceTime: new Date((now - 30) * 1000) },
        ]);
        // The source of the environment changes: the simulator drops the real series and starts its own.
        const simulator = new PriceWriter(db, true);
        const spy = commitAfterFirstRead(async () => {
          await simulator.dropOtherSource('ETH', 'chf', '1d');
          await simulator.saveQuotes([
            { asset: 'ETH', quotes: [{ currency: 'chf', price: 7 }], sourceTime: new Date((now - 10) * 1000) },
          ]);
        });
        try {
          const service = new AssetPriceService(new PriceStore(source));
          const history = await service.history('ETH', 'chf', '1d');
          expect(history).toMatchObject({ state: 'known', simulated: false });
          expect(history.points.map(({ price }) => price)).toEqual([5, 6]);
          // The next read has the state after the commit.
          expect(await service.history('ETH', 'chf', '1d')).toMatchObject({ reason: 'not_synced', points: [] });
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('names the history that is filled, extended by a price, marked or dropped, and nothing for no change', async () => {
      expect(await notified(() => fill('ETH'))).toEqual(['asset:history:ETH']);
      expect(await notified(() => fill('ETH'))).toEqual([]);
      expect(await notified(() => save(['ETH'], 0))).toEqual(['asset:history:ETH', 'asset:price:ETH']);
      expect(await notified(() => save(['ETH'], 0))).toEqual([]);
      const simulator = new PriceWriter(db, true);
      expect(await notified(() => simulator.dropOtherSource('ETH', 'chf', '1d'))).toEqual(['asset:history:ETH']);
      expect(await notified(() => simulator.dropOtherSource('ETH', 'chf', '1d'))).toEqual([]);
      await fill('btc');
      expect(await notified(() => simulator.markSimulated(() => true))).toEqual([
        'asset:history:BTC',
        'asset:history:test:BTC',
      ]);
    });

    it('sends nothing for a write that rolls back, and lets neither role call the functions', async () => {
      const write = `INSERT INTO "price_quote" VALUES ('ETH', 'chf', 1, now(), now())`;
      expect(await notified(() => asRole(source, SYNC_ROLE, write))).toEqual([]);
      for (const role of [API_ROLE, SYNC_ROLE]) {
        for (const fn of ASSET_EVENT_FUNCTIONS) {
          expect(await asRole(source, role, `SELECT "${fn}"()`)).toContain('permission denied');
        }
      }
    });

    it('reaches every open stream through the listener of the process', async () => {
      const states = new AssetStateStore(source);
      const hub = new LiveEventsHub(featuresWith({}), networksWith(), poolConnectionSource(source), states);
      try {
        hub.onModuleInit();
        await pollUntil(() => hub.listening);
        const arrived = ['account-a', 'account-b'].map(
          (account) =>
            new Promise<unknown>((resolve) => {
              hub.add(account, { ready: jest.fn(), changed: jest.fn(), assets: resolve, close: jest.fn() });
            }),
        );
        await save(['ETH', 'UNI'], 0);
        const event = assetsEvent({ price: ['ETH', 'UNI'], history: [] });
        await expect(Promise.all(arrived)).resolves.toEqual([event, event]);
      } finally {
        hub.onModuleDestroy();
      }
    });

    it('tells every open stream of a price that turns stale while nothing is stored', async () => {
      await save(['ETH', 'UNI', 'btc'], 0);
      // ETH reaches its limit of two minutes in five seconds, the others much later.
      await source.query(`UPDATE "price_quote" SET "source_time" = now() - interval '10 minutes',
        "synced_at" = now() - CASE WHEN "asset" = 'ETH' THEN interval '115 seconds' ELSE interval '0' END`);
      const states = new AssetStateStore(source);
      const hub = new LiveEventsHub(featuresWith({}), networksWith(), poolConnectionSource(source), states);
      try {
        const arrived = new Promise<unknown>((resolve) => {
          hub.add('account-a', { ready: jest.fn(), changed: jest.fn(), assets: resolve, close: jest.fn() });
        });
        const service = new AssetPriceService(new PriceStore(source));
        await expect(arrived).resolves.toBe(assetsEvent({ price: ['ETH'], history: [] }));
        expect(await service.current('ETH')).toMatchObject({ state: 'stale' });
      } finally {
        hub.onModuleDestroy();
      }
      // ETH turns stale five seconds after the start: the test waits for that instant.
    }, 30_000);

    it('reads what the answers rest on as wallet-api, the ends of each series and its marks', async () => {
      const real = new PriceWriter(db);
      const simulator = new PriceWriter(db, true);
      const points = [T - 600, T - 300].map((time) => ({ time, price: 1 }));
      await simulator.addPoints('btc', 'chf', '1d', points.slice(0, 1), 300);
      await real.addPoints('btc', 'chf', '1d', points.slice(1), 300);
      await simulator.addPoints('ETH', 'chf', '1w', points, 300);
      await real.addPoints('UNI', 'usd', 'all', points, 300);
      await source.query(`INSERT INTO "price_contract_quote" VALUES ('FPS', 1300.5, to_timestamp($1), now())`, [T]);
      const runner = source.createQueryRunner();
      try {
        await runner.startTransaction();
        await runner.query(`SET LOCAL ROLE "${API_ROLE}"`);
        const rows = new Map((await new AssetStateStore(runner as never).read()).map((row) => [row.asset, row]));
        expect(rows.size).toBe(42);
        const ends = { oldest: T - 600, newest: T - 300, syncedAt: new Date((T - 300) * 1000) };
        for (const asset of ['BTC', 'test:BTC']) {
          expect(rows.get(asset)?.series).toEqual([{ currency: 'chf', period: '1d', ...ends, simulated: 'some' }]);
        }
        expect(rows.get('ETH')?.series).toEqual([{ currency: 'chf', period: '1w', ...ends, simulated: 'all' }]);
        expect(rows.get('UNI')?.series).toEqual([{ currency: 'usd', period: 'all', ...ends }]);
        expect(rows.get('WFPS')?.contract).toEqual({
          price: '1300.5',
          sourceTime: new Date(T * 1000),
          simulated: false,
        });
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
        await source.query(`DELETE FROM "price_contract_quote"`);
      }
    });
  });

  it('keeps the prices of Bitcoin in a database without the migrations of the asset prices, and the rest after them', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'AssetPrice%'`)).length > 0) {
      await source.undoLastMigration();
    }
    await source.query(`DELETE FROM "price_quote"; DELETE FROM "price_point"; DELETE FROM "price_tick"`);
    expect(await source.query(`SELECT to_regclass('price_source') AS "s", to_regclass('asset_reload') AS "r"`)).toEqual(
      [{ s: null, r: null }],
    );
    // A sync service of this build that starts before wallet-api has migrated, here on the price simulator.
    const db = syncDatabase();
    const log = new MemoryLogger();
    const value = {
      env: {},
      config: { environment: 'dev', databaseUrl: testDatabaseUrl() },
      db,
      log,
      metrics: new SyncMetrics(),
      trigger: jest.fn(),
    } as unknown as SyncContext;
    const assets = async (table: string): Promise<string[]> =>
      (await source.query(`SELECT DISTINCT "asset" FROM "${table}" ORDER BY "asset"`)).map(
        (row: { asset: string }) => row.asset,
      );
    const waits = ['price-quotes-assets', 'price-history-assets', 'price-simulated-marks', 'price-reload'];
    try {
      const { jobs } = await pricesModule(value);
      const run = (name: string) => jobs.find((job) => job.name === name)!.run();
      // The jobs of Bitcoin work as before the migration: its price, its series, and the price that extends them.
      await expect(run('price-quotes')).resolves.toMatchObject({ lagSeconds: expect.any(Number) });
      for (const period of ['1d', '1w', '1m', '1y', 'all']) {
        await run(`price-history-${period}`);
      }
      const filled = await source.query(`SELECT count(*)::int AS "n" FROM "price_point" WHERE "resolution" = '1d'`);
      // Not further back than a price still extends a series (`HOLE_STEPS`).
      const recent = `"resolution" = '1d' AND "time" > now() - interval '6 minutes'`;
      await source.query(`DELETE FROM "price_point" WHERE ${recent}`);
      await run('price-quotes');
      expect(await assets('price_quote')).toEqual(['btc']);
      expect(await assets('price_point')).toEqual(['btc']);
      expect(await assets('price_tick')).toEqual(['btc']);
      expect(filled[0].n).toBeGreaterThan(200);
      // The price wrote the newest point of the series of a day again, in each currency.
      expect(await source.query(`SELECT count(*)::int AS "n" FROM "price_point" WHERE ${recent}`)).toEqual([{ n: 3 }]);
      // Every job of what the migrations add waits, writes nothing, and is no success of its own.
      for (const name of waits) {
        await expect(run(name)).resolves.toEqual({ partial: true });
      }
      expect(log.entries.filter(({ message }) => message.includes('waits for the migration'))).toHaveLength(4);
      expect(log.entries.filter(({ level }) => level === 'error')).toEqual([]);

      await source.runMigrations();
      // The same process, no restart: the points stored before are marked by the migration, the jobs run.
      expect(await source.query(`SELECT DISTINCT "simulated" FROM "price_point"`)).toEqual([{ simulated: true }]);
      for (const name of waits) {
        await run('price-quotes');
        await expect(run(name)).resolves.not.toEqual({ partial: true });
      }
      expect((await assets('price_quote')).length).toBeGreaterThan(30);
      expect(await source.query(`SELECT DISTINCT "simulated" FROM "price_point"`)).toEqual([{ simulated: true }]);
    } finally {
      await db.close();
      await source.runMigrations();
      await source.query(`DELETE FROM "price_quote"; DELETE FROM "price_point"; DELETE FROM "price_tick"`);
      await source.query(`DELETE FROM "price_request_day"`);
    }
  }, 120_000);

  it('drops the prices of the other assets with the list, and keeps those of Bitcoin', async () => {
    const assets = async (table: string) =>
      (await source.query(`SELECT DISTINCT "asset" FROM "${table}" ORDER BY "asset"`)).map(
        (row: { asset: string }) => row.asset,
      );
    await source.query(`DELETE FROM "price_quote"; DELETE FROM "price_point"; DELETE FROM "price_tick"`);
    await source.query(
      `INSERT INTO "price_quote" VALUES ('btc', 'chf', 1, now(), now()), ('ETH', 'chf', 2, now(), now()),
         ('eur', 'chf', 3, now(), now())`,
    );
    await source.query(
      `INSERT INTO "price_tick" VALUES ('btc', 'chf', now(), 1, now()), ('ETH', 'chf', now(), 2, now())`,
    );
    await source.query(
      `INSERT INTO "price_point" VALUES ('btc', 'chf', '1d', now(), 1, now()), ('ETH', 'chf', '1d', now(), 2, now()),
         ('eur', 'chf', '1d', now(), 3, now())`,
    );
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'AssetPrice%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(await assets('price_quote')).toEqual(['btc', 'eur']);
    expect(await assets('price_point')).toEqual(['btc', 'eur']);
    expect(await assets('price_tick')).toEqual(['btc']);
    expect(await source.query(`SELECT to_regclass('price_source') AS t`)).toEqual([{ t: null }]);
    await source.runMigrations();
    expect(await source.query(`SELECT count(*)::int AS "n" FROM "price_source"`)).toEqual([{ n: 45 }]);
  });

  it.each([
    ['simulated', true],
    ['real', false],
  ])('takes the points stored before as %s, as the current price of Bitcoin is', async (_case, simulated) => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'AssetPrice%'`)).length > 0) {
      await source.undoLastMigration();
    }
    await source.query(`DELETE FROM "price_quote"; DELETE FROM "price_point"`);
    await source.query(`INSERT INTO "price_quote" VALUES ('btc', 'chf', 1, now(), now(), $1)`, [simulated]);
    await source.query(
      `INSERT INTO "price_point" VALUES ('btc', 'chf', '1d', now(), 1, now()), ('eur', 'chf', '1d', now(), 2, now())`,
    );
    await source.runMigrations();
    expect(await source.query(`SELECT "asset", "simulated" FROM "price_point" ORDER BY "asset"`)).toEqual([
      { asset: 'btc', simulated },
      { asset: 'eur', simulated: false },
    ]);
  });

  it('marks the prices stored before as real, and drops the simulated ones with the column', async () => {
    const undo = async () => {
      while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'PriceQuoteSimulated%'`)).length > 0) {
        await source.undoLastMigration();
      }
    };
    await source.query(`DELETE FROM "price_quote"`);
    await source.query(
      `INSERT INTO "price_quote" VALUES ('btc', 'chf', 1, now(), now(), true), ('btc', 'eur', 2, now(), now(), false)`,
    );
    await undo();
    expect(await source.query(`SELECT * FROM "price_quote"`)).toEqual([
      { asset: 'btc', currency: 'eur', price: 2, source_time: expect.any(Date), synced_at: expect.any(Date) },
    ]);
    await source.runMigrations();
    expect(await source.query(`SELECT "currency", "simulated" FROM "price_quote"`)).toEqual([
      { currency: 'eur', simulated: false },
    ]);
  });

  it('takes a stored source time ahead of the clock back to its sync time when price_tick comes', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'PriceTick%'`)).length > 0) {
      await source.undoLastMigration();
    }
    await source.query(`DELETE FROM "price_quote" WHERE "currency" IN ('eur', 'usd', 'gbp')`);
    await source.query(`DELETE FROM "price_point" WHERE "currency" = 'eur' AND "resolution" = 'all'`);
    await source.query(`INSERT INTO "price_quote" VALUES ('btc', 'eur', 1, now() + interval '1 day', now())`);
    await source.query(`INSERT INTO "price_quote" VALUES ('btc', 'usd', 2, '2000-01-01T00:00:00Z', now())`);
    // Past, but after its own sync time.
    await source.query(
      `INSERT INTO "price_quote" VALUES ('btc', 'gbp', 5, '2001-01-01T00:00:00Z', '2000-01-01T00:00:00Z')`,
    );
    await source.query(`INSERT INTO "price_point" VALUES ('btc', 'eur', 'all', '2000-01-01T00:00:00Z', 3, now())`);
    await source.query(`INSERT INTO "price_point" VALUES ('btc', 'eur', 'all', now() + interval '1 day', 4, now())`);
    await source.runMigrations();
    const quotes = await source.query(
      `SELECT "currency", "price", "source_time" = "synced_at" AS "capped", "source_time" FROM "price_quote"
       WHERE "asset" = 'btc' AND "currency" IN ('eur', 'gbp', 'usd') ORDER BY "currency"`,
    );
    expect(quotes[0]).toMatchObject({ currency: 'eur', price: 1, capped: true });
    expect(quotes[1]).toMatchObject({ currency: 'gbp', price: 5, source_time: new Date('2000-01-01T00:00:00Z') });
    // A source time before its sync time stays as it is.
    expect(quotes[2]).toMatchObject({ currency: 'usd', price: 2, source_time: new Date('2000-01-01T00:00:00Z') });
    // A series point ahead of the clock is gone, one in the past stays.
    expect(
      await source.query(
        `SELECT "price" FROM "price_point" WHERE "currency" = 'eur' AND "resolution" = 'all' ORDER BY "time"`,
      ),
    ).toEqual([{ price: 3 }]);
  });

  it('migrates down and up again', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'PriceSync%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(
      await source.query(
        `SELECT to_regclass('price_quote') AS q, to_regclass('price_point') AS p, to_regclass('price_tick') AS t`,
      ),
    ).toEqual([{ q: null, p: null, t: null }]);
    await source.runMigrations();
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "price_quote"')).toBe('ok');
  });

  // After the migrations above: the tables are empty.
  describe('an answer of the source that names a time ahead of the clock', () => {
    let db: SyncDatabase;
    let writer: PriceWriter;
    // Every read is over, so the clock of the database decides nothing here.
    const base = Date.now() - 10 * 60_000;
    const at = (seconds: number) => new Date(base + seconds * 1000);
    type Answer = { price: number; sourceTime: Date; readAt: Date };
    // Two answers that name a time far ahead, and one read after them whose time had come.
    const A: Answer = { price: 100, sourceTime: at(3000), readAt: at(0) };
    const B: Answer = { price: 150, sourceTime: at(3300), readAt: at(10) };
    const C: Answer = { price: 200, sourceTime: at(15), readAt: at(20) };
    const save = (asset: string, { price, sourceTime, readAt }: Answer) =>
      writer.saveQuotes([{ asset, quotes: [{ currency: 'usd', price }], sourceTime, readAt }]);
    const quote = async (asset: string) => {
      const [row] = await source.query(
        `SELECT "price", "source_time", "synced_at" FROM "price_quote" WHERE "asset" = $1 AND "currency" = 'usd'`,
        [asset],
      );
      return row;
    };
    const ticks = () =>
      source.query(
        `SELECT "time", "price" FROM "price_tick" WHERE "asset" = 'btc' AND "currency" = 'usd' ORDER BY "time"`,
      );
    /** What is stored once all three were written, in whatever order and however often. */
    const newest = { price: 200, source_time: at(15), synced_at: at(20) };
    const everyTick = [
      { time: at(0), price: 100 },
      { time: at(10), price: 150 },
      { time: at(15), price: 200 },
    ];

    beforeAll(() => {
      db = syncDatabase();
      writer = new PriceWriter(db);
    });
    afterAll(() => db.close());
    beforeEach(() => source.query(`DELETE FROM "price_quote"; DELETE FROM "price_tick"; DELETE FROM "price_point"`));
    afterAll(() => source.query(`DELETE FROM "price_quote"; DELETE FROM "price_tick"; DELETE FROM "price_point"`));

    it('stores the price for the time its answer was read at, however late it is written', async () => {
      await save('btc', A);
      expect(await quote('btc')).toEqual({ price: 100, source_time: at(0), synced_at: at(0) });
      // Without a read time the answer counts as read now, as one that is stored at once.
      await writer.saveQuotes([{ asset: 'ETH', quotes: [{ currency: 'usd', price: 1 }], sourceTime: at(3000) }]);
      const eth = await quote('ETH');
      expect(eth.source_time).toEqual(eth.synced_at);
      expect(eth.source_time.getTime()).toBeGreaterThan(at(20).getTime());
      expect(eth.source_time.getTime()).toBeLessThan(at(3000).getTime());
    });

    it('does not let an asset that waited for its turn replace a newer price that was stored meanwhile', async () => {
      // A reload stored the newer answer while the asset of the shared answer still waited.
      await save('ETH', C);
      await save('ETH', A);
      expect(await quote('ETH')).toEqual(newest);
    });

    it.each<[string, Answer[]]>([
      ['A, B, C, then A again', [A, B, C, A]],
      ['A, B, C, then both again', [A, B, C, A, B, A]],
      ['C first', [C, A, B]],
      ['C between', [B, C, A]],
      ['B, A, C', [B, A, C, B]],
      ['C, B, A', [C, B, A, A]],
    ])('ends with the same price and the same ticks whatever the order of the writes: %s', async (_case, writes) => {
      for (const answer of writes) {
        await save('btc', answer);
      }
      expect(await quote('btc')).toEqual(newest);
      // Each answer left the tick of the time it was stored for, once.
      expect(await ticks()).toEqual(everyTick);
    });

    it('ends with the same price when the writes run at the same time', async () => {
      const writes = Array.from({ length: 8 }, () => [A, C, B]).flat();
      await Promise.all(writes.map((answer) => save('btc', answer)));
      expect(await quote('btc')).toEqual(newest);
      expect(await ticks()).toEqual(everyTick);
      // An answer read before the stored one, written later: the sync time of the newest read stays.
      await save('btc', A);
      expect(await quote('btc')).toEqual(newest);
    });

    it('extends a series by the time a price was read at, and not again when the answer is written later', async () => {
      const step = 300;
      await writer.addPoints('btc', 'usd', '1d', [{ time: Math.floor(at(-600).getTime() / 1000), price: 50 }], step);
      const points = () =>
        source.query(
          `SELECT "time", "price" FROM "price_point" WHERE "asset" = 'btc' AND "currency" = 'usd' ORDER BY "time"`,
        );
      await save('btc', C);
      const after = await points();
      expect(after.map((row: { price: number }) => row.price)).toEqual([50, 200]);
      await save('btc', A);
      await save('btc', B);
      expect(await points()).toEqual(after);
    });
  });
});
