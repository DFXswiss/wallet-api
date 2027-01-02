import { AssetStateWatch, DEFAULT_ASSET_STATE_WATCH_OPTIONS } from '../../src/live-events/asset-state-watch';
import { LIVE_EVENTS_LIMITS, LiveEventsHub } from '../../src/live-events/live-events.hub';
import { AssetRows } from '../../src/prices/asset-states';
import { QUOTE_FRESH_MS } from '../../src/prices/price-periods';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import { FakeConnectionSource, NO_ACCOUNTS, priced, stateStore } from './live-events.fixtures';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The first ms at which a market price is stale by its sync time: 120 s and one ms. */
const LIMIT = QUOTE_FRESH_MS + 1;

describe('the watch of the prices that grow old', () => {
  beforeEach(() => jest.useFakeTimers({ now: NOW }));
  afterEach(() => jest.useRealTimers());

  /** A watch over `stored`, which a test changes as the sync service would. */
  function setup(stored: AssetRows[]) {
    const state = { stored };
    const read = jest.fn(async () => state.stored);
    const told: [number, string[], string[]][] = [];
    const log = { warn: jest.fn() };
    const watch = new AssetStateWatch(
      { read },
      ({ price, history }) => {
        if (price.length + history.length > 0) {
          told.push([Date.now() - NOW, price, history]);
        }
      },
      undefined,
      log,
    );
    return { state, read, told, log, watch };
  }

  it('tells once of exactly the prices that cross their limit, at that instant', async () => {
    const { told, read, watch } = setup([priced('ETH', NOW), priced('UNI', NOW + 20_000)]);
    watch.start();
    await jest.advanceTimersByTimeAsync(LIMIT - 1);
    expect(told).toEqual([]);
    await jest.advanceTimersByTimeAsync(30 * MINUTE);
    expect(told).toEqual([
      [LIMIT, ['ETH'], []],
      [LIMIT + 20_000, ['UNI'], []],
    ]);
    // It waits for the instants, not for an interval.
    expect(read).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(24 * HOUR);
    // Without a newer price the answer has none any more a day later.
    expect(told.slice(2)).toEqual([
      [24 * HOUR + 1, ['ETH'], []],
      [24 * HOUR + 20_001, ['UNI'], []],
    ]);
    watch.stop();
  });

  it('tells nothing at the former instant of a renewed price, though no event announced that', async () => {
    const { state, told, watch, read, log } = setup([priced('ETH', NOW)]);
    watch.start();
    for (let run = 1; run <= 20; run += 1) {
      await jest.advanceTimersByTimeAsync(30_000);
      state.stored = [priced('ETH', Date.now())];
    }
    expect(told).toEqual([]);
    // One timer at a time: the reads follow the limit, not the writes.
    expect(read.mock.calls.length).toBeLessThanOrEqual(21);
    expect(jest.getTimerCount()).toBe(1);
    // Each read that found a renewed price says that its event was missed.
    expect(log.warn).toHaveBeenCalledTimes(read.mock.calls.length - 1);
    // The sync service stops: the last price still crosses in time.
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(told).toEqual([[10 * MINUTE + LIMIT, ['ETH'], []]]);
    watch.stop();
  });

  it('logs a change it finds by itself, unless the notification arrives within a second', async () => {
    const { state, told, watch, log } = setup([priced('ETH', NOW), priced('UNI', NOW + 30_000)]);
    const missed = 'asset price event missed: stored prices changed without a notification of ETH';
    watch.start();
    // Turned stale, then renewed: the read at the instant of UNI finds ETH known again.
    await jest.advanceTimersByTimeAsync(140_000);
    state.stored = [priced('ETH', NOW + 140_000), state.stored[1]];
    await jest.advanceTimersByTimeAsync(LIMIT + 30_000 - 140_000);
    expect(told.slice(1)).toEqual([[LIMIT + 30_000, ['ETH', 'UNI'], []]]);
    await jest.advanceTimersByTimeAsync(999);
    expect(log.warn).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(log.warn.mock.calls).toEqual([[missed]]);
    // The next one is only on its way when a read of its own finds the change (ETH crosses at 260 s).
    await jest.advanceTimersByTimeAsync(NOW + 260_000 - Date.now());
    state.stored = [priced('ETH', NOW + 260_000), priced('UNI', NOW + 260_000)];
    await jest.advanceTimersByTimeAsync(500);
    // A read that nothing announced, as the one after each event, is none.
    watch.refresh();
    watch.announced(['ETH', 'UNI']);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    watch.stop();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('takes the retry of a failed read for announced when the read was', async () => {
    const { state, watch, read, log } = setup([priced('ETH', NOW)]);
    watch.start();
    await jest.advanceTimersByTimeAsync(1000);
    state.stored = [priced('ETH', NOW + 1000)];
    read.mockRejectedValueOnce(new Error('database down'));
    watch.announced(['ETH']);
    watch.refresh();
    await jest.advanceTimersByTimeAsync(5000);
    expect(log.warn.mock.calls).toEqual([['times of the asset prices not read: Error: database down']]);
    watch.stop();
  });

  it('knows the instants again after a restart, from the stored times alone', async () => {
    const stored = [priced('ETH', NOW)];
    const before = setup(stored);
    before.watch.start();
    await jest.advanceTimersByTimeAsync(40_000);
    before.watch.stop();
    expect(jest.getTimerCount()).toBe(0);
    const after = setup(stored);
    after.watch.start();
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(before.told).toEqual([]);
    expect(after.told).toEqual([[LIMIT, ['ETH'], []]]);
    after.watch.stop();
  });

  it('takes a price that was stored meanwhile and crosses before the one it waits for', async () => {
    const { state, told, watch, read } = setup([priced('ETH', NOW + 10 * MINUTE)]);
    watch.start();
    await jest.advanceTimersByTimeAsync(MINUTE);
    state.stored = [...state.stored, priced('UNI', NOW + MINUTE)];
    watch.refresh();
    // Asked again while it reads: one more read follows, not one per call.
    watch.refresh();
    watch.refresh();
    await jest.advanceTimersByTimeAsync(LIMIT);
    expect(told).toEqual([[MINUTE + LIMIT, ['UNI'], []]]);
    expect(read).toHaveBeenCalledTimes(4);
    watch.stop();
  });

  it('tells that a price is known again when its write is committed only after it turned stale', async () => {
    const { state, told, watch } = setup([priced('ETH', NOW), priced('UNI', NOW + 30_000)]);
    watch.start();
    // Written at 110 s, so not stale for the one who writes; committed at 130 s.
    await jest.advanceTimersByTimeAsync(130_000);
    expect(told).toEqual([[LIMIT, ['ETH'], []]]);
    state.stored = [priced('ETH', NOW + 110_000), state.stored[1]];
    watch.refresh();
    await jest.advanceTimersByTimeAsync(1);
    expect(told.slice(1)).toEqual([[130_000, ['ETH'], []]]);
    // Confirmed again in time, it is told of no more, and it still crosses its new limit.
    state.stored = [priced('ETH', NOW + 130_001), priced('UNI', NOW + 130_001)];
    watch.refresh();
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(told.slice(2)).toEqual([[130_001 + LIMIT, ['ETH', 'UNI'], []]]);
    watch.stop();
  });

  it('tells of every asset when it cannot know what the apps have read before its first states', async () => {
    const all = [
      ['ETH', 'UNI'],
      ['ETH', 'UNI'],
    ];
    const failing = setup([priced('ETH', NOW), priced('UNI', NOW)]);
    failing.read.mockRejectedValueOnce(new Error('database down'));
    failing.watch.start();
    await jest.advanceTimersByTimeAsync(1000);
    expect(failing.told).toEqual([[DEFAULT_ASSET_STATE_WATCH_OPTIONS.minRetryMs, ...all]]);
    failing.watch.stop();
    // Prices were confirmed while the first states were read.
    const early = setup([priced('ETH', Date.now()), priced('UNI', Date.now())]);
    early.watch.start();
    early.watch.refresh();
    await jest.advanceTimersByTimeAsync(1000);
    expect(early.told).toEqual([[1000, ...all]]);
    // The next start begins anew.
    early.watch.stop();
    early.watch.start();
    await jest.advanceTimersByTimeAsync(1000);
    expect(early.told).toHaveLength(1);
    early.watch.stop();
  });

  it('tells of a price that an app read as known and that crossed its limit before the first states were read', async () => {
    const { told, read, watch } = setup([priced('ETH', NOW - 110_000), priced('UNI', NOW)]);
    let answer!: () => void;
    read.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      return [priced('ETH', NOW - 110_000), priced('UNI', NOW)];
    });
    // The stream sends `ready` with the start; the app reads ETH as `known`, 10 s before its limit.
    watch.start();
    await jest.advanceTimersByTimeAsync(15_000);
    expect(told).toEqual([]);
    // The first read ends only now: the limit passed while it was under way, and no write announces that.
    answer();
    await jest.advanceTimersByTimeAsync(0);
    expect(told).toEqual([[15_000, ['ETH'], []]]);
    // Once, and the price that was known at both times is told at its own instant.
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(told.slice(1)).toEqual([[LIMIT, ['UNI'], []]]);
    watch.stop();
  });

  it('tells nothing with its first states when no answer changed since the start', async () => {
    const { told, watch } = setup([priced('ETH', NOW - 3 * MINUTE), priced('UNI', NOW)]);
    watch.start();
    await jest.advanceTimersByTimeAsync(1000);
    // ETH was stale at the start already: an app read it so.
    expect(told).toEqual([]);
    watch.stop();
  });

  it('reads again soon after a failure and loses nothing of the time in between', async () => {
    const { told, read, log, watch } = setup([priced('ETH', NOW)]);
    watch.start();
    await jest.advanceTimersByTimeAsync(LIMIT - 1);
    read.mockRejectedValueOnce(new Error('database down'));
    await jest.advanceTimersByTimeAsync(1000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(told).toEqual([[LIMIT + DEFAULT_ASSET_STATE_WATCH_OPTIONS.minRetryMs, ['ETH'], []]]);
    watch.stop();
  });

  it('asks less and less often while the database does not answer', async () => {
    const { read, watch } = setup([]);
    read.mockRejectedValue(new Error('database down'));
    watch.start();
    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    // 250 ms, doubled up to 30 s.
    expect(read.mock.calls.length).toBeLessThan(30);
    expect(jest.getTimerCount()).toBe(1);
    watch.stop();
  });

  it('tells nothing once stopped, also when it was reading, and nothing before it is started', async () => {
    const { told, read, watch } = setup([priced('ETH', NOW - LIMIT + 1)]);
    watch.refresh();
    expect(read).not.toHaveBeenCalled();
    let answer!: (rows: AssetRows[]) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    watch.start();
    watch.stop();
    await jest.advanceTimersByTimeAsync(10);
    answer([priced('ETH', NOW - LIMIT + 1)]);
    await jest.advanceTimersByTimeAsync(HOUR);
    expect(told).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('reaches the open streams once the database announces the late write, and sends the announcement to none', async () => {
    const stored = [priced('ETH', NOW)];
    const states = stateStore(stored);
    const hub = new LiveEventsHub(featuresWith({}), networksWith(), new FakeConnectionSource(), NO_ACCOUNTS, states);
    const assets = jest.fn();
    hub.notify('asset:synced:ETH');
    expect(states.read).not.toHaveBeenCalled();
    const remove = hub.add('a', { ready: jest.fn(), changed: jest.fn(), assets, close: jest.fn() });
    await jest.advanceTimersByTimeAsync(30_000);
    hub.notify('asset:synced:ETH');
    await jest.advanceTimersByTimeAsync(1000);
    expect(states.read).toHaveBeenCalledTimes(2);
    expect(assets).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(99_000);
    stored[0] = priced('ETH', NOW + 110_000);
    hub.notify('asset:synced:ETH');
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
    const event = 'event: assets\ndata: {"price":["ETH"],"history":[]}\n\n';
    // It turned stale, and is known again.
    expect(assets.mock.calls).toEqual([[event], [event]]);
    remove();
  });

  it('waits for nothing far away in one go', async () => {
    const { read, watch } = setup([]);
    watch.start();
    await jest.advanceTimersByTimeAsync(2 * HOUR);
    expect(read).toHaveBeenCalledTimes(3);
    watch.stop();
  });

  it.each([
    ['a price source', [priced('BTC', NOW), priced('test:BTC', NOW, { testValue: true })], ['BTC', 'test:BTC']],
    [
      'the simulator, which shows a price of the test coin only',
      [priced('BTC', NOW, { simulated: true }), priced('test:BTC', NOW, { simulated: true, testValue: true })],
      ['test:BTC'],
    ],
  ])('reaches every open stream within a second on %s, and reads while one is open', async (_case, stored, price) => {
    const day = {
      currency: 'chf',
      period: '1d' as const,
      oldest: (NOW - 24 * HOUR) / 1000,
      newest: NOW / 1000,
      syncedAt: new Date(NOW),
    };
    const states = stateStore(stored.map((rows) => ({ ...rows, series: [day] })));
    const hub = new LiveEventsHub(featuresWith({}), networksWith(), new FakeConnectionSource(), NO_ACCOUNTS, states);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(states.read).not.toHaveBeenCalled();
    const events: [number, string][] = [];
    const sink = () => ({
      ready: jest.fn(),
      changed: jest.fn(),
      assets: (event: string) => events.push([Date.now() - NOW, event]),
      close: jest.fn(),
    });
    const removals = ['a', 'b'].map((account) => hub.add(account, sink()));
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    const event = (changes: object) => `event: assets\ndata: ${JSON.stringify(changes)}\n\n`;
    const prices = [LIMIT + LIVE_EVENTS_LIMITS.coalesceMs, event({ price, history: [] })];
    // The chart of a day is old after five minutes, on the simulator that of the real coin as well.
    const charts = [5 * MINUTE + 1 + LIVE_EVENTS_LIMITS.coalesceMs, event({ price: [], history: ['BTC', 'test:BTC'] })];
    expect(events).toEqual([prices, prices, charts, charts]);
    // One at the start, and for each event one at its instant and one after it: not one per stream.
    expect(states.read).toHaveBeenCalledTimes(5);
    removals.forEach((remove) => remove());
    expect(jest.getTimerCount()).toBe(0);
  });
});
