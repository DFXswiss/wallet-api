import { DataSource } from 'typeorm';
import { AssetPriceService } from '../src/prices/asset-price.service';
import {
  AssetRows,
  AssetStateStore,
  SeriesEnds,
  answerStates,
  changedStates,
  nextInstant,
} from '../src/prices/asset-states';
import { QUOTE_FRESH_MS } from '../src/prices/price-periods';
import { PriceSeriesRows, PriceStore } from '../src/prices/price.store';
import { assetStore } from './price-history.fixtures';

const NOW = 1_800_000_000_000;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The first ms at which a market price is stale by its sync time. */
const LIMIT = QUOTE_FRESH_MS + 1;
const at = (ms: number) => new Date(NOW + ms);

const quote = (currency: string, { source = 0, synced = 0, simulated = false } = {}) => ({
  currency,
  price: 1,
  sourceTime: at(source),
  syncedAt: at(synced),
  simulated,
});
/** A series of the whole period whose newest point was written now. */
const ends = (more: Partial<SeriesEnds> = {}): SeriesEnds => ({
  currency: 'chf',
  period: '1d',
  oldest: (NOW - DAY) / 1000,
  newest: NOW / 1000,
  syncedAt: at(0),
  ...more,
});
const rows = (asset: string, more: Partial<AssetRows> = {}): AssetRows => ({
  asset,
  listed: { priceAsset: asset, source: 'market', quoteAsset: null, testValue: false },
  quotes: [],
  contract: null,
  series: [],
  ...more,
});

/** What changes with time alone between two times. */
const changedByTime = (assets: AssetRows[], since: number, now: number) =>
  changedStates(answerStates(assets, since), answerStates(assets, now));

/** Every instant at which time alone changes an answer, until `until`, with what changes then. */
function timeline(assets: AssetRows[], until: number): [number, string[], string[]][] {
  const found: [number, string[], string[]][] = [];
  let since = NOW;
  for (;;) {
    const next = nextInstant(assets, since);
    if (next > NOW + until) {
      return found;
    }
    // Nothing changes up to the ms before.
    expect(changedByTime(assets, since, next - 1)).toEqual({ price: [], history: [] });
    const { price, history } = changedByTime(assets, since, next);
    if (price.length + history.length > 0) {
      found.push([next - NOW, price, history]);
    }
    since = next;
  }
}

describe('what time alone changes in the prices', () => {
  it('is a price two minutes after its sync, an hour and a day after its source time, for that asset only', () => {
    const eth = rows('ETH', { quotes: [quote('chf')] });
    const uni = rows('UNI', { quotes: [quote('chf', { source: -30 * MINUTE, synced: 2 * DAY })] });
    expect(timeline([eth, uni], 2 * DAY)).toEqual([
      [LIMIT, ['ETH'], []],
      [30 * MINUTE + 1, ['UNI'], []],
      // Stale already: the hour of ETH changes nothing, the day takes the price away.
      [DAY - 30 * MINUTE + 1, ['UNI'], []],
      [DAY + 1, ['ETH'], []],
    ]);
  });

  it('is nothing for a price that was renewed meanwhile', () => {
    const renewed = rows('ETH', { quotes: [quote('chf', { source: 30 * SECOND, synced: 30 * SECOND })] });
    expect(changedByTime([renewed], NOW, NOW + LIMIT)).toEqual({ price: [], history: [] });
    expect(nextInstant([renewed], NOW + LIMIT)).toBe(NOW + 30 * SECOND + LIMIT);
  });

  it('is nothing between two answers of the source behind the 60 s cache of the proxy, and the limit when it stops', () => {
    // The source answered at 0. The read at 30 s got the cached answer and renewed nothing; the read at 90 s gets the
    // next answer of the source and has until 120 s to store it.
    const first = rows('ETH', { quotes: [quote('chf')] });
    for (const age of [30 * SECOND, MINUTE, MINUTE + 1, 90 * SECOND, 2 * MINUTE]) {
      expect(changedByTime([first], NOW, NOW + age)).toEqual({ price: [], history: [] });
    }
    expect(nextInstant([first], NOW)).toBe(NOW + LIMIT);
    // The next answer is stored: the state an app was told is still the one that holds, so no event follows.
    const next = rows('ETH', { quotes: [quote('chf', { source: 90 * SECOND, synced: 90 * SECOND })] });
    const told = answerStates([first], NOW);
    for (const age of [90 * SECOND, 2 * MINUTE, LIMIT, 150 * SECOND, 90 * SECOND + 2 * MINUTE]) {
      expect(changedStates(told, answerStates([next], NOW + age))).toEqual({ price: [], history: [] });
    }
    // The source stops: nothing renews the sync time, and the price is stale one ms after its limit.
    expect(changedStates(told, answerStates([next], NOW + 90 * SECOND + LIMIT))).toEqual({
      price: ['ETH'],
      history: [],
    });
  });

  it('is also a currency whose price is a day old, and the price of a contract', () => {
    const listed = { priceAsset: 'FPS', source: 'contract', quoteAsset: 'ZCHF', testValue: false } as const;
    const contract = { price: '1300', sourceTime: at(-DAY + HOUR), simulated: false };
    const fps = rows('FPS', { listed, contract });
    const wfps = rows('WFPS', { listed, quotes: [quote('chf'), quote('usd', { source: -DAY + MINUTE })] });
    expect(timeline([fps, wfps], 2 * HOUR)).toEqual([
      // The old dollar price has made WFPS stale; without it only the franc counts, which is fresh.
      [MINUTE + 1, ['WFPS'], []],
      [15 * MINUTE + 1, ['WFPS'], []],
      [HOUR + 1, ['FPS'], []],
    ]);
  });

  it('is a history at the limit of its period, or an hour after its source time', () => {
    const quotes = [quote('chf', { synced: DAY })];
    const day = rows('ETH', { quotes, series: [ends()] });
    const month = rows('UNI', { quotes, series: [ends({ period: '1m', syncedAt: at(DAY), oldest: 0 })] });
    expect(timeline([day, month], 2 * HOUR)).toEqual([
      [5 * MINUTE + 1, [], ['ETH']],
      [HOUR + 1, ['ETH', 'UNI'], ['UNI']],
    ]);
  });

  it('is a history that starts to cover its period, unless its change is not answered', () => {
    const late = { oldest: (NOW - 23 * HOUR) / 1000, syncedAt: at(DAY), newest: (NOW + DAY) / 1000 };
    const covers = 0.98 * DAY - 23 * HOUR;
    const of = (asset: string, more: Partial<SeriesEnds>) => rows(asset, { series: [ends({ ...late, ...more })] });
    const mixed = of('BTC', { simulated: 'some' });
    const single = of('UNI', { oldest: late.newest });
    expect(timeline([of('ETH', {}), of('test:BTC', { simulated: 'all' }), mixed, single], HOUR)).toEqual([
      [covers, [], ['ETH', 'test:BTC']],
    ]);
    // The whole series always covers itself.
    expect(timeline([of('ETH', { period: 'all' })], HOUR)).toEqual([]);
  });

  it('is on the simulator the price of the test coin, not one that is withheld, and the history of every asset', () => {
    const quotes = [quote('chf', { simulated: true })];
    const series = [ends({ simulated: 'all' })];
    const btc = rows('BTC', { quotes, series });
    const test = rows('test:BTC', { listed: { ...btc.listed, testValue: true }, quotes, series });
    expect(timeline([btc, test], 30 * MINUTE)).toEqual([
      [LIMIT, ['test:BTC'], []],
      [5 * MINUTE + 1, [], ['BTC', 'test:BTC']],
    ]);
  });

  it('is also the end of `stale` when the price was written again, but no price or series the other times lack', () => {
    const at60 = NOW + LIMIT;
    const [old, renewed] = [0, 50 * SECOND].map((synced) =>
      rows('ETH', { quotes: [quote('chf', { synced })], series: [ends({ syncedAt: at(synced) })] }),
    );
    const told = answerStates([old], at60);
    expect(changedStates(told, answerStates([renewed, rows('UNI')], at60))).toEqual({ price: ['ETH'], history: [] });
    const other = { ...renewed, series: [...renewed.series, ends({ currency: 'usd', syncedAt: at(-DAY) })] };
    expect(changedStates(answerStates([renewed], at60), answerStates([other], at60))).toEqual({
      price: [],
      history: [],
    });
  });

  it('is nothing without a stored price', () => {
    expect(nextInstant([rows('ETH')], NOW)).toBe(Infinity);
    expect(nextInstant([], NOW)).toBe(Infinity);
  });

  it('agrees with the answers of the routes', async () => {
    const points = [
      { time: (NOW - DAY + HOUR) / 1000, price: 1 },
      { time: NOW / 1000 - 60, price: 2 },
    ];
    const series: PriceSeriesRows = { points, syncedAt: at(-MINUTE) };
    const quotes = [quote('chf', { source: -20 * MINUTE, synced: -10 * SECOND })];
    const service = new AssetPriceService(assetStore({}, { quotes, series }) as unknown as PriceStore);
    const eth = rows('ETH', {
      quotes,
      series: [ends({ oldest: points[0].time, newest: points[1].time, syncedAt: series.syncedAt })],
    });
    const prices = async (ms: number) => JSON.stringify(await service.current('ETH', ms));
    const histories = async (ms: number) => JSON.stringify(await service.history('ETH', 'chf', '1d', ms));
    for (const [instant, price, history] of timeline([eth], 2 * DAY)) {
      const now = NOW + instant;
      expect((await prices(now)) !== (await prices(now - 1))).toBe(price.length > 0);
      expect((await histories(now)) !== (await histories(now - 1))).toBe(history.length > 0);
    }
    expect(timeline([eth], 2 * DAY)).toHaveLength(4);
  });
});

describe('AssetStateStore', () => {
  it('reads the rows of every asset with three statements', async () => {
    const listed = { source: 'market', quote_asset: null, test_value: false, contract_price: null };
    const time = at(0).toISOString();
    const price = { currency: 'chf', price: 1, source_time: time, synced_at: time, simulated: false };
    const point = { currency: 'chf', resolution: '1d', oldest: '100', newest: '200', synced_at: time };
    const answers = [
      [
        { ...listed, asset: 'BTC', price_asset: 'btc' },
        { ...listed, asset: 'ETH', price_asset: 'ETH' },
        {
          asset: 'WFPS',
          price_asset: 'FPS',
          source: 'contract',
          quote_asset: 'ZCHF',
          test_value: false,
          contract_price: '1300.5',
          contract_time: time,
          contract_simulated: true,
        },
      ],
      [
        { ...price, asset: 'btc' },
        { ...price, asset: 'ETH' },
      ],
      [
        { ...point, asset: 'btc', some_simulated: true, all_simulated: false },
        { ...point, asset: 'ETH', some_simulated: false, all_simulated: false },
        { ...point, asset: 'FPS', some_simulated: true, all_simulated: true },
      ],
    ];
    const query = jest.fn(async () => answers[query.mock.calls.length - 1]);
    const store = new AssetStateStore({ query } as unknown as DataSource);
    const series = { currency: 'chf', period: '1d', oldest: 100, newest: 200, syncedAt: at(0) };
    await expect(store.read()).resolves.toEqual([
      {
        asset: 'BTC',
        listed: { priceAsset: 'btc', source: 'market', quoteAsset: null, testValue: false },
        quotes: [quote('chf')],
        contract: null,
        series: [{ ...series, simulated: 'some' }],
      },
      {
        asset: 'ETH',
        listed: { priceAsset: 'ETH', source: 'market', quoteAsset: null, testValue: false },
        quotes: [quote('chf')],
        contract: null,
        series: [series],
      },
      {
        asset: 'WFPS',
        listed: { priceAsset: 'FPS', source: 'contract', quoteAsset: 'ZCHF', testValue: false },
        quotes: [],
        contract: { price: '1300.5', sourceTime: at(0), simulated: true },
        series: [{ ...series, simulated: 'all' }],
      },
    ]);
    expect(query).toHaveBeenCalledTimes(3);
  });
});
