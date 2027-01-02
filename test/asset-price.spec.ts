import { DataSource } from 'typeorm';
import { AssetPriceService, changeOf } from '../src/prices/asset-price.service';
import { QUOTE_FRESH_MS } from '../src/prices/price-periods';
import { PriceQuoteRow, PriceStore } from '../src/prices/price.store';
import { walletCodeAsync } from './bitcoin-fixtures';
import { assetStore, pricePoints } from './price-history.fixtures';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The age of a sync time that is one millisecond beyond the limit of a market price. */
const STALE = QUOTE_FRESH_MS + 1;
const ago = (ms: number) => new Date(NOW - ms);

const quote = (
  currency: string,
  price: number,
  { source = 20_000, synced = 10_000, simulated = false } = {},
): PriceQuoteRow => ({ currency, price, sourceTime: ago(source), syncedAt: ago(synced), simulated });

const service = (store: ReturnType<typeof assetStore>) => new AssetPriceService(store as unknown as PriceStore);
const NO_PRICE = { chf: null, eur: null, usd: null };

describe('the current price of an asset', () => {
  it('answers a known price in every currency with the oldest of its times', async () => {
    const store = assetStore({}, { quotes: [quote('chf', 1), quote('eur', 2, { source: 30_000 }), quote('usd', 3)] });
    await expect(service(store).current('ETH', NOW)).resolves.toEqual({
      asset: 'ETH',
      state: 'known',
      reason: null,
      source: 'market',
      chf: 1,
      eur: 2,
      usd: 3,
      contractPrice: null,
      sourceTime: ago(30_000).toISOString(),
      syncedAt: ago(10_000).toISOString(),
      simulated: false,
      testValue: false,
    });
    // One read of the store has everything the answer shows; no second one can see another state.
    expect(store.current.mock.calls).toEqual([['ETH']]);
    expect(store.source).not.toHaveBeenCalled();
    expect(store.quotes).not.toHaveBeenCalled();
  });

  it('answers a missing currency as null and is known until its source time is an hour old', async () => {
    const rows = [quote('usd', 3, { source: HOUR - 5000 })];
    const price = await service(assetStore({}, { quotes: rows })).current('ETH', NOW);
    expect(price).toMatchObject({ state: 'known', chf: null, eur: null, usd: 3 });
  });

  it('answers one currency alone with its own state, reason and times', async () => {
    const quotes = [quote('chf', 1, { source: 25 * HOUR }), quote('eur', 2, { synced: STALE }), quote('usd', 3)];
    const of = (currency?: 'chf' | 'eur' | 'usd') => service(assetStore({}, { quotes })).current('ETH', NOW, currency);
    expect(await of('chf')).toMatchObject({ ...NO_PRICE, state: 'unknown', reason: 'outdated' });
    expect((await of('chf')).sourceTime).toBe(ago(25 * HOUR).toISOString());
    expect(await of('eur')).toMatchObject({ ...NO_PRICE, eur: 2, state: 'stale', reason: null });
    expect(await of('usd')).toMatchObject({ ...NO_PRICE, usd: 3, state: 'known', reason: null });
    // All of them together are as old as the oldest one answered.
    expect(await of()).toMatchObject({ chf: null, eur: 2, usd: 3, state: 'stale' });
    // At the limit itself the one currency is still known.
    const atLimit = [quote('eur', 2, { synced: QUOTE_FRESH_MS })];
    expect(await service(assetStore({}, { quotes: atLimit })).current('ETH', NOW, 'eur')).toMatchObject({
      ...NO_PRICE,
      eur: 2,
      state: 'known',
      reason: null,
    });
    const price = await service(assetStore({}, { quotes: [quote('usd', 3)] })).current('ETH', NOW, 'chf');
    expect(price).toMatchObject({ ...NO_PRICE, state: 'unknown', reason: 'not_synced', sourceTime: null });
  });

  it.each([
    ['the last sync is older than two minutes', { synced: 2 * MINUTE + 1 }],
    ['its source time is older than an hour', { source: HOUR + 1 }],
  ])('answers a stale price when %s', async (_case, times) => {
    const store = assetStore({}, { quotes: [quote('usd', 3, times)] });
    const price = await service(store).current('ETH', NOW);
    expect(price).toMatchObject({ state: 'stale', reason: null, usd: 3 });
  });

  it('answers no price that is a day old, but says since when', async () => {
    const store = assetStore({}, { quotes: [quote('usd', 3, { source: 24 * HOUR + 1 })] });
    const price = await service(store).current('ETH', NOW);
    expect(price).toMatchObject({ state: 'unknown', reason: 'outdated', ...NO_PRICE });
    expect(price.sourceTime).toBe(ago(24 * HOUR + 1).toISOString());
  });

  it('answers unknown for an asset without a source, without reading a price', async () => {
    const store = assetStore({ priceAsset: null, source: null });
    const price = await service(store).current('DGC', NOW);
    expect(price).toEqual({
      asset: 'DGC',
      state: 'unknown',
      reason: 'no_source',
      source: null,
      ...NO_PRICE,
      contractPrice: null,
      sourceTime: null,
      syncedAt: null,
      simulated: false,
      testValue: false,
    });
    expect(store.quotes).not.toHaveBeenCalled();
  });

  it.each(['market', 'contract'] as const)('answers unknown while no %s price is stored', async (source) => {
    const price = await service(assetStore({ source, quoteAsset: 'ZCHF' })).current('FPS', NOW);
    expect(price).toMatchObject({ state: 'unknown', reason: 'not_synced', source, ...NO_PRICE, contractPrice: null });
  });

  it('withholds a simulated price of a real asset and shows it for a test asset', async () => {
    const quotes = [quote('chf', 1, { simulated: true })];
    const price = await service(assetStore({}, { quotes })).current('ETH', NOW);
    expect(price).toMatchObject({ state: 'unknown', reason: 'simulated', ...NO_PRICE, simulated: true });
    expect([price.sourceTime, price.syncedAt]).toEqual([null, null]);
    const test = assetStore({ priceAsset: 'btc', testValue: true }, { quotes });
    expect(await service(test).current('test:BTC', NOW)).toMatchObject({
      asset: 'test:BTC',
      state: 'known',
      chf: 1,
      simulated: true,
      testValue: true,
    });
    expect(test.current).toHaveBeenCalledWith('test:BTC');
    // A real price beside simulated ones is answered alone.
    const mixed = assetStore({}, { quotes: [...quotes, quote('usd', 2)] });
    expect(await service(mixed).current('ETH', NOW)).toMatchObject({ chf: null, usd: 2, simulated: false });
  });

  it('answers a real asset as a test coin where it is asked for the coins of a chain without value', async () => {
    const store = assetStore({}, { quotes: [quote('chf', 1, { simulated: true })] });
    expect(await service(store).current('ETH', NOW, 'chf', true)).toMatchObject({
      asset: 'ETH',
      state: 'known',
      reason: null,
      chf: 1,
      simulated: true,
      testValue: true,
    });
    // Asked without it, the same rows are the withheld price of a real asset.
    expect(await service(store).current('ETH', NOW, 'chf')).toMatchObject({
      state: 'unknown',
      reason: 'simulated',
      chf: null,
      testValue: false,
    });
  });

  describe('of a contract', () => {
    const FPS = { priceAsset: 'FPS', source: 'contract', quoteAsset: 'ZCHF' } as const;
    const contract = { price: '1311.09', sourceTime: ago(10 * MINUTE), simulated: false };

    it('has the longer limit of its reads, and its price in the quote asset', async () => {
      const quotes = [quote('chf', 1312.4, { source: 10 * MINUTE, synced: 10 * MINUTE })];
      const price = await service(assetStore(FPS, { quotes, contract })).current('WFPS', NOW);
      expect(price).toMatchObject({
        state: 'known',
        source: 'contract',
        chf: 1312.4,
        contractPrice: { price: '1311.09', asset: 'ZCHF' },
      });
    });

    it.each([
      ['no price in fiat', []],
      ['an outdated price in fiat', [quote('chf', 1, { source: 25 * HOUR })]],
    ])('answers its price in the quote asset alone with %s', async (_case, quotes) => {
      const price = await service(assetStore(FPS, { quotes, contract })).current('FPS', NOW);
      expect(price).toMatchObject({
        state: 'unknown',
        reason: 'quote_unknown',
        ...NO_PRICE,
        contractPrice: { price: '1311.09', asset: 'ZCHF' },
      });
    });

    it.each([
      ['a simulated', { ...contract, simulated: true }],
      ['an outdated', { ...contract, sourceTime: ago(25 * HOUR) }],
    ])('answers not %s answer of the contract', async (_case, stored) => {
      const price = await service(assetStore(FPS, { contract: stored })).current('FPS', NOW);
      expect(price).toMatchObject({ reason: 'not_synced', contractPrice: null });
    });

    it('answers no price for a contract that has none, whatever derived price is still stored', async () => {
      const none = { ...contract, price: null };
      const fresh = [quote('chf', 1312.4), quote('usd', 1600)];
      for (const quotes of [[], fresh]) {
        const price = await service(assetStore(FPS, { quotes, contract: none })).current('FPS', NOW);
        expect(price).toMatchObject({ state: 'unknown', reason: 'no_price', ...NO_PRICE, contractPrice: null });
      }
      // An answer without a price that may not be shown says nothing: the stored prices are judged by themselves.
      const old = { ...none, sourceTime: ago(25 * HOUR) };
      const price = await service(assetStore(FPS, { quotes: fresh, contract: old })).current('FPS', NOW);
      expect(price).toMatchObject({ state: 'known', reason: null, chf: 1312.4 });
    });
  });

  it.each<[string, number]>([
    ['infinite', Infinity],
    ['not a number', NaN],
    ['zero', 0],
    ['below zero', -5],
  ])(
    'never answers a stored value that is %s: the price is unknown, not zero and not null beside known',
    async (_c, bad) => {
      const alone = await service(assetStore({}, { quotes: [quote('chf', bad)] })).current('ETH', NOW);
      expect(alone).toMatchObject({ state: 'unknown', reason: 'not_synced', ...NO_PRICE });
      // Beside a price in another currency only that one is known.
      const beside = await service(assetStore({}, { quotes: [quote('chf', bad), quote('usd', 3)] })).current(
        'ETH',
        NOW,
      );
      expect(beside).toMatchObject({ state: 'known', chf: null, eur: null, usd: 3 });
    },
  );

  it.each<[string, number, number]>([
    ['their ratio is infinite', Number.MIN_VALUE, Number.MAX_VALUE],
    ['the first is zero', 0, 1],
    ['the last is infinite', 1, Infinity],
    ['one is not a number', NaN, 1],
    ['one is below zero', -1, 1],
  ])('tells no change between two points when %s', (_case, first, last) => {
    const points = [
      { time: 1, price: first },
      { time: 2, price: last },
    ];
    expect(changeOf(points, '1d', 3)).toBeNull();
    // The largest change that is a number is told.
    const large = [
      { time: 1, price: 1 },
      { time: 2, price: 1e300 },
    ];
    expect(changeOf(large, '1d', 3)).toMatchObject({ absolute: 1e300, percent: 1e302 });
  });

  it.each(['XYZ', 'btc '])('answers 404 for "%s", which is not listed', async (asset) => {
    await expect(walletCodeAsync(() => service(assetStore(null)).current(asset))).resolves.toEqual({
      status: 404,
      code: 'AssetNotFound',
    });
  });

  it('does not look up what cannot be an asset key', async () => {
    const store = assetStore({});
    for (const asset of ['', 'a b', '../BTC', 'BTC\u0000', 'A'.repeat(17), 'test:']) {
      await expect(walletCodeAsync(() => service(store).current(asset))).resolves.toMatchObject({ status: 404 });
    }
    expect(store.current).not.toHaveBeenCalled();
  });
});

describe('the price history of an asset', () => {
  const start = NOW / 1000 - 7 * 24 * 3600;
  const series = { points: pricePoints(169, start, 3600), syncedAt: ago(MINUTE) };

  it('answers the downsampled series and its change over the period', async () => {
    const store = assetStore({}, { series, quotes: [quote('chf', 1)] });
    const history = await service(store).history('ETH', 'chf', '1w', NOW);
    expect(store.series).toHaveBeenCalledWith('chf', '1w', 'ETH');
    expect(history.points).toHaveLength(120);
    expect(history).toMatchObject({
      asset: 'ETH',
      currency: 'chf',
      period: '1w',
      state: 'known',
      reason: null,
      source: 'market',
      change: { absolute: 168, percent: 168, from: start, to: NOW / 1000, wholePeriod: true },
      simulated: false,
      testValue: false,
    });
  });

  it('marks an old series as stale and a simulated one as simulated, and answers both', async () => {
    const old = { ...series, syncedAt: ago(HOUR), simulated: 'all' as const };
    const store = assetStore({}, { series: old, quotes: [quote('chf', 1, { simulated: true })] });
    const history = await service(store).history('ETH', 'chf', '1w', NOW);
    expect(history).toMatchObject({ state: 'stale', reason: null, simulated: true, change: { absolute: 168 } });
    expect(history.points).toHaveLength(120);
  });

  it.each([
    ['before the first current price', []],
    ['beside a real current price', [quote('chf', 1)]],
  ])('marks a simulated series by its own points %s', async (_case, quotes) => {
    const store = assetStore({}, { series: { ...series, simulated: 'all' }, quotes });
    const history = await service(store).history('ETH', 'chf', '1w', NOW);
    expect(history).toMatchObject({ simulated: true, change: { absolute: 168 } });
  });

  it('marks a series with simulated and real points as simulated and answers no change of it', async () => {
    const store = assetStore({}, { series: { ...series, simulated: 'some' }, quotes: [quote('chf', 1)] });
    const history = await service(store).history('BTC', 'chf', '1w', NOW);
    expect(history).toMatchObject({ state: 'known', simulated: true, change: null });
    expect(history.points).toHaveLength(120);
  });

  it('marks points without a mark as simulated beside a simulated current price, and answers no change', async () => {
    // The simulator of the previous build filled an empty series: it marks its current prices, not its points.
    const store = assetStore({}, { series, quotes: [quote('chf', 1, { simulated: true })] });
    const history = await service(store).history('BTC', 'chf', '1w', NOW);
    expect(history).toMatchObject({ state: 'known', simulated: true, change: null });
    expect(history.points).toHaveLength(120);
  });

  it('answers points without a mark as real beside a real price, whatever another currency has', async () => {
    const quotes = [quote('chf', 1), quote('eur', 1, { simulated: true })];
    const history = await service(assetStore({}, { series, quotes })).history('BTC', 'chf', '1w', NOW);
    expect(history).toMatchObject({ simulated: false, change: { absolute: 168 } });
  });

  it('judges a simulated series by its newest point while only a real current price is stored', async () => {
    const old = { points: pricePoints(2, NOW / 1000 - 2 * 3600), syncedAt: ago(1000), simulated: 'all' as const };
    const history = await service(assetStore({}, { series: old, quotes: [quote('chf', 1)] })).history(
      'ETH',
      'chf',
      '1d',
      NOW,
    );
    expect(history).toMatchObject({ state: 'stale', simulated: true });
  });

  it.each([
    ['an hour', 'stale', HOUR + 1],
    ['a day', 'unknown', 24 * HOUR + 1],
  ])('is stale once the source has no newer price for %s, as the price is', async (_case, state, age) => {
    // The sync service has just written the same price again.
    const rows = { series: { ...series, syncedAt: ago(1000) }, quotes: [quote('chf', 1, { source: age })] };
    const price = await service(assetStore({}, rows)).current('ETH', NOW);
    expect(price.state).toBe(state);
    const history = await service(assetStore({}, rows)).history('ETH', 'chf', '1w', NOW);
    expect(history).toMatchObject({ state: 'stale', reason: null });
  });

  it('is known until its source time is an hour old', async () => {
    const rows = { series, quotes: [quote('chf', 1, { source: HOUR - 5000 })] };
    const history = await service(assetStore({}, rows)).history('ETH', 'chf', '1w', NOW);
    expect(history.state).toBe('known');
  });

  it('takes the time of its newest point while the currency has no current price', async () => {
    const old = { points: pricePoints(2, NOW / 1000 - 2 * 3600 - 300), syncedAt: ago(1000) };
    const rows = { series: old, quotes: [quote('usd', 1)] };
    const stale = await service(assetStore({}, rows)).history('ETH', 'chf', '1d', NOW);
    expect(stale.state).toBe('stale');
    const recent = { ...old, points: pricePoints(2, NOW / 1000 - 600) };
    const known = await service(assetStore({}, { ...rows, series: recent })).history('ETH', 'chf', '1d', NOW);
    expect(known.state).toBe('known');
  });

  it.each([
    ['no_source', { priceAsset: null, source: null }],
    ['not_synced', { source: 'contract' as const }],
  ])('answers no points with the reason %s', async (reason, source) => {
    const history = await service(assetStore(source)).history('FPS', 'usd', 'all', NOW);
    expect(history).toMatchObject({ state: 'unknown', reason, points: [], change: null, simulated: false });
  });

  it('checks the currency, the period and then the asset', async () => {
    const code = (...query: [string, unknown, unknown]) =>
      walletCodeAsync(() => service(assetStore(null)).history(...query));
    await expect(code('XYZ', 'CHF', '2d')).resolves.toEqual({ status: 400, code: 'CurrencyInvalid' });
    await expect(code('XYZ', 'chf', '2d')).resolves.toEqual({ status: 400, code: 'PeriodInvalid' });
    await expect(code('XYZ', 'chf', '1d')).resolves.toEqual({ status: 404, code: 'AssetNotFound' });
  });
});

describe('the change over a period', () => {
  const day = 24 * 3600;
  const now = NOW / 1000;

  it('has no change with fewer than two points', () => {
    expect(changeOf([], '1d', now)).toBeNull();
    expect(changeOf([{ time: now, price: 1 }], '1d', now)).toBeNull();
  });

  it('answers a fall without the digits of a binary subtraction', () => {
    const points = [
      { time: now - day, price: 0.3 },
      { time: now - 100, price: 7 },
      { time: now, price: 0.1 },
    ];
    expect(changeOf(points, '1d', now)).toEqual({
      absolute: -0.2,
      percent: -66.67,
      from: now - day,
      to: now,
      wholePeriod: true,
    });
  });

  it('says when the history starts later than the period; the whole series always covers itself', () => {
    const since = (days: number) => [
      { time: now - days * day, price: 1 },
      { time: now, price: 2 },
    ];
    expect(changeOf(since(358), '1y', now)?.wholePeriod).toBe(true);
    expect(changeOf(since(300), '1y', now)?.wholePeriod).toBe(false);
    expect(changeOf(since(3), 'all', now)?.wholePeriod).toBe(true);
  });
});

describe('PriceStore, per asset', () => {
  function store(rows: unknown[]) {
    const query = jest.fn(async () => rows);
    return { query, store: new PriceStore({ query } as unknown as DataSource) };
  }

  it('reads the source of an asset, or null when it is not listed', async () => {
    const { query, store: prices } = store([
      { price_asset: 'FPS', source: 'contract', quote_asset: 'ZCHF', test_value: false },
    ]);
    await expect(prices.source('WFPS')).resolves.toEqual({
      priceAsset: 'FPS',
      source: 'contract',
      quoteAsset: 'ZCHF',
      testValue: false,
    });
    // The registry's own source first (test/sync/prices.db-spec.ts runs the statement).
    expect(query).toHaveBeenCalledWith(expect.stringMatching(/"wallet_asset_identity"[^]*"price_source"/), ['WFPS']);
    await expect(store([]).store.source('XYZ')).resolves.toBeNull();
  });

  it('reads the listing, the prices and the exact answer of the contract of an asset in one statement', async () => {
    const listing = { price_asset: 'FPS', source: 'contract', quote_asset: 'ZCHF', test_value: false };
    const times = { sourceMs: String(NOW - 20_000), syncedMs: NOW - 10_000 };
    const { query, store: prices } = store([
      {
        ...listing,
        quotes: [{ currency: 'chf', price: 1312.4, ...times, simulated: false }],
        contract: { price: '1311.09', sourceMs: NOW, simulated: false },
      },
    ]);
    await expect(prices.current('WFPS')).resolves.toEqual({
      listed: { priceAsset: 'FPS', source: 'contract', quoteAsset: 'ZCHF', testValue: false },
      quotes: [{ currency: 'chf', price: 1312.4, sourceTime: ago(20_000), syncedAt: ago(10_000), simulated: false }],
      contract: { price: '1311.09', sourceTime: ago(0), simulated: false },
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [[sql, params]] = query.mock.calls as unknown as [[string, unknown[]]];
    expect(params).toEqual(['WFPS']);
    for (const table of ['price_quote', 'price_contract_quote']) {
      expect(sql).toContain(`FROM "${table}"`);
    }
    // The listing is the one `source` reads: the registry's own source first.
    expect(sql).toMatch(/"wallet_asset_identity"[^]*"price_source"/);
    // Without a contract, and an asset that is not listed.
    const market = store([{ ...listing, source: 'market', quote_asset: null, quotes: [], contract: null }]);
    await expect(market.store.current('ETH')).resolves.toMatchObject({ quotes: [], contract: null });
    await expect(store([]).store.current('XYZ')).resolves.toBeNull();
  });

  it('reads through a query runner as it is: the snapshot is that of whoever opened it', async () => {
    const { query, store: prices } = store([]);
    await expect(prices.snapshot((inner) => inner.quotes('ETH'))).resolves.toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['all', [true, true]],
    ['some', [true, false]],
    [undefined, [false, false]],
  ])('says that %s points of a series are simulated', async (simulated, marks) => {
    const rows = marks.map((mark, index) => ({ time: index, price: 1, synced_at: ago(0), simulated: mark }));
    expect((await store(rows).store.series('chf', '1d', 'ETH'))?.simulated).toBe(simulated);
  });

  it('reads the prices and the series of another asset than Bitcoin', async () => {
    const { query, store: prices } = store([]);
    await expect(prices.quotes('ETH')).resolves.toEqual([]);
    await expect(prices.series('chf', '1d', 'ETH')).resolves.toBeNull();
    expect(query).toHaveBeenNthCalledWith(1, expect.any(String), ['ETH']);
    expect(query).toHaveBeenNthCalledWith(2, expect.any(String), ['ETH', 'chf', '1d']);
  });
});
