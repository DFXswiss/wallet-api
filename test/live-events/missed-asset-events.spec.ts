import { Logger } from '@nestjs/common';
import { MISSED_ASSETS_NAMED } from '../../src/live-events/asset-state-watch';
import { LIVE_EVENTS_LIMITS, LiveEventsHub } from '../../src/live-events/live-events.hub';
import { AssetRows } from '../../src/prices/asset-states';
import { QUOTE_FRESH_MS } from '../../src/prices/price-periods';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import { FakeConnectionSource, NO_ACCOUNTS, priced, stateStore } from './live-events.fixtures';

const NOW = 1_800_000_000_000;
/** The first ms at which a market price is stale by its sync time. */
const LIMIT = QUOTE_FRESH_MS + 1;
/** When the read at the instant of UNI finds what was stored meanwhile. */
const FOUND = LIMIT + 30_000;
const MISSED = 'asset price event missed: stored prices changed without a notification of ';
const event = (price: string[]) => `event: assets\ndata: ${JSON.stringify({ price, history: [] })}\n\n`;

/** The hub with its own watch: what one sends the other is never stood in for. */
describe('a notification of a stored price that never reaches the hub', () => {
  let stored: AssetRows[];
  let source: FakeConnectionSource;
  let states: ReturnType<typeof stateStore>;
  let hub: LiveEventsHub;
  let events: [number, string][];
  let warn: jest.SpyInstance;
  let remove: () => void;

  const open = () =>
    hub.add('a', {
      ready: jest.fn(),
      changed: jest.fn(),
      assets: (text: string) => events.push([Date.now() - NOW, text]),
      close: jest.fn(),
    });
  const to = (at: number) => jest.advanceTimersByTimeAsync(NOW + at - Date.now());
  /** The sync service stores a price of the asset, and its notification is lost. */
  const store = (...assets: string[]) => {
    for (const asset of assets) {
      stored[stored.findIndex((rows) => rows.asset === asset)] = priced(asset, Date.now());
    }
  };
  const logged = () => warn.mock.calls.map(([message]) => message);

  beforeEach(async () => {
    jest.useFakeTimers({ now: NOW });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    events = [];
    stored = [priced('ETH', NOW), priced('GRT', NOW), priced('UNI', NOW + 30_000)];
    source = new FakeConnectionSource();
    states = stateStore(stored);
    hub = new LiveEventsHub(featuresWith({}), networksWith(), source, NO_ACCOUNTS, states);
    hub.onModuleInit();
    await jest.advanceTimersByTimeAsync(0);
    remove = open();
  });
  afterEach(() => {
    hub.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** ETH has turned stale and is known again, which only the read at the instant of UNI finds. */
  async function found() {
    await to(LIMIT + 20_000);
    store('ETH');
    await to(FOUND);
  }

  it('is logged when the watch delivers the changed answer instead, though the hub then reads again itself', async () => {
    await found();
    await to(FOUND + LIVE_EVENTS_LIMITS.coalesceMs);
    expect(events).toEqual([
      [LIMIT + LIVE_EVENTS_LIMITS.coalesceMs, event(['ETH', 'GRT'])],
      [FOUND + LIVE_EVENTS_LIMITS.coalesceMs, event(['ETH', 'UNI'])],
    ]);
    const reads = states.read.mock.calls.length;
    await to(FOUND + 999);
    expect(logged()).toEqual([]);
    await to(FOUND + 1000);
    expect(logged()).toEqual([`${MISSED}ETH`]);
    // The hub had read before that, and nothing is logged twice.
    expect(states.read).toHaveBeenCalledTimes(reads);
    await to(FOUND + 30_000);
    expect(logged()).toHaveLength(1);
  });

  it('is logged when no answer changes, so that nothing is delivered', async () => {
    await to(50_000);
    store('ETH');
    await to(LIMIT + 1000);
    expect(events).toEqual([[LIMIT + LIVE_EVENTS_LIMITS.coalesceMs, event(['GRT'])]]);
    expect(logged()).toEqual([`${MISSED}ETH`]);
  });

  it.each(['asset:synced:GRT,UNI', 'asset:price:UNI', 'asset:history:GRT', 'a:chain'])(
    'is not excused by a notification of something else: %s',
    async (payload) => {
      await found();
      await to(FOUND + 500);
      hub.notify(payload);
      await to(FOUND + 1000);
      expect(logged()).toEqual([`${MISSED}ETH`]);
    },
  );

  it.each(['asset:synced:ETH,UNI', 'asset:price:ETH', 'asset:history:ETH'])(
    'was only late when it comes within a second: %s',
    async (payload) => {
      await found();
      await to(FOUND + 999);
      hub.notify(payload);
      await to(FOUND + 5000);
      expect(logged()).toEqual([]);
    },
  );

  it.each(['asset:synced:UNI', 'asset:price:UNI'])(
    'is logged when the read that finds it was started by %s, which is not blamed itself',
    async (payload) => {
      await to(50_000);
      store('ETH', 'UNI');
      hub.notify(payload);
      await to(52_000);
      expect(logged()).toEqual([`${MISSED}ETH`]);
    },
  );

  it('is logged for exactly the assets that stay without one, each from the read that found it', async () => {
    await to(50_000);
    store('ETH', 'GRT', 'UNI');
    hub.notify('asset:synced:UNI');
    await to(50_400);
    hub.notify('asset:synced:GRT');
    // ETH changes once more, and UNI for the first time without one.
    store('ETH', 'UNI');
    hub.notify('asset:synced:GRT');
    await to(51_000);
    expect(logged()).toEqual([`${MISSED}ETH`]);
    await to(51_400);
    expect(logged()).toEqual([`${MISSED}ETH`, `${MISSED}UNI`]);
  });

  it('is not expected for a write that was announced while the rows were read, before or after they were', async () => {
    await to(50_000);
    let answer!: (rows: AssetRows[]) => void;
    states.read.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    hub.notify('asset:synced:UNI');
    // The read sees this write already.
    store('ETH');
    hub.notify('asset:synced:ETH');
    const seen = [...stored];
    // This one it does not see: the next read does.
    store('GRT');
    hub.notify('asset:synced:GRT');
    answer(seen);
    await to(55_000);
    expect(logged()).toEqual([]);
  });

  it('names a bounded number of assets', async () => {
    const more = Array.from({ length: MISSED_ASSETS_NAMED + 1 }, (_, index) => `A${index}`);
    // Assets that are listed only now have no rows to compare with.
    stored.push(...more.map((asset) => priced(asset, NOW)));
    hub.notify('asset:synced:UNI');
    await to(50_000);
    expect(logged()).toEqual([]);
    store('ETH', ...more);
    hub.notify('asset:synced:UNI');
    await to(51_000);
    const names = ['ETH', ...more].slice(0, MISSED_ASSETS_NAMED).join(', ');
    expect(logged()).toEqual([`${MISSED}${names} and 2 more`]);
  });

  it('is logged also when the last app closes within the second, and a new one says nothing of the time between', async () => {
    await found();
    remove();
    await to(FOUND + 10_000);
    expect(logged()).toEqual([`${MISSED}ETH`]);
    // Nobody reads while no app is open: the next start is a new beginning.
    store('ETH', 'GRT', 'UNI');
    open();
    await to(FOUND + 20_000);
    expect(logged()).toHaveLength(1);
  });

  it('is not expected for a write announced while no app was open, when an older read ends after that', async () => {
    await to(50_000);
    const former = [...stored];
    let answer!: (rows: AssetRows[]) => void;
    states.read.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    hub.notify('asset:synced:UNI');
    remove();
    store('ETH');
    hub.notify('asset:synced:ETH');
    open();
    answer(former);
    await to(55_000);
    expect(logged()).toEqual([]);
  });

  it('is excused when the lost connection is back within the second: every app then reads all it shows', async () => {
    await to(50_000);
    source.last.emit('end');
    store('ETH');
    await to(55_000);
    expect(source.clients).toHaveLength(2);
    expect(logged().filter((message) => String(message).startsWith(MISSED))).toEqual([]);
    // Also one that a read finds just before the connection is back.
    source.last.emit('end');
    await to(55_100);
    store('ETH');
    hub.notify('asset:synced:UNI');
    await to(60_000);
    expect(source.clients).toHaveLength(3);
    expect(logged().filter((message) => String(message).startsWith(MISSED))).toEqual([]);
  });

  it('is logged when the connection is back only later than a second after the read that finds the change', async () => {
    await to(LIMIT - 500);
    source.failures = [new Error('connection refused')];
    source.last.emit('end');
    // Stored while nobody listens, and found by the read at the instant of the others.
    store('ETH');
    const missed = () => logged().filter((message) => String(message).startsWith(MISSED));
    await to(LIMIT + 999);
    expect(missed()).toEqual([]);
    await to(LIMIT + 1000);
    expect(source.clients).toHaveLength(1);
    expect(missed()).toEqual([`${MISSED}ETH`]);
    // The connection is back: the apps read again, and nothing more is logged.
    await to(LIMIT + 20_000);
    expect(source.clients).toHaveLength(2);
    expect(missed()).toHaveLength(1);
  });

  it('is logged no more once the process ends, which leaves no timer', async () => {
    await found();
    hub.onModuleDestroy();
    remove();
    expect(jest.getTimerCount()).toBe(0);
    await to(FOUND + 5000);
    expect(logged()).toEqual([]);
  });
});
