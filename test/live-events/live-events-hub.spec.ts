import { parseLiveNotification } from '../../src/live-events/live-events.channel';
import { LIVE_EVENTS_LIMITS, LiveEventsHub } from '../../src/live-events/live-events.hub';
import { LiveSink } from '../../src/live-events/live-events.stream';
import { featuresWith } from '../wallet-features.fixtures';
import { FakeConnectionSource, settle } from './live-events.fixtures';

const A = '00000000-0000-4000-8000-00000000a001';
const B = '00000000-0000-4000-8000-00000000b001';

function sink(): LiveSink & { ready: jest.Mock; changed: jest.Mock; close: jest.Mock } {
  return { ready: jest.fn(), changed: jest.fn(), close: jest.fn() };
}

describe('the channel payload', () => {
  it('reads an account id and known kinds, without duplicates', () => {
    expect(parseLiveNotification(`${A}:chain`)).toEqual({ accountId: A, kinds: ['chain'] });
    expect(parseLiveNotification(`${A}:history,fiat,history`)).toEqual({ accountId: A, kinds: ['history', 'fiat'] });
  });

  it('reads a change that concerns every account', () => {
    expect(parseLiveNotification('*:deuroFrankencoin')).toEqual({ accountId: '*', kinds: ['deuroFrankencoin'] });
  });

  it('ignores anything else', () => {
    for (const payload of [
      undefined,
      '',
      A,
      `${A}:`,
      `${A}:balance`,
      `${A}:chain:extra`,
      'not-a-uuid:chain',
      `${A.toUpperCase()}:chain`,
      `${A}:chain,`,
      '*',
      '*:balance',
      '**:chain',
    ]) {
      expect(parseLiveNotification(payload)).toBeUndefined();
    }
  });
});

describe('the live events hub', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('joins the notifications of the window without spark into one, for the streams of the account only', async () => {
    const hub = new LiveEventsHub(featuresWith({}), new FakeConnectionSource());
    const a1 = sink();
    const a2 = sink();
    const b = sink();
    hub.add(A, a1);
    hub.add(A, a2);
    hub.add(B, b);
    hub.notify(`${A}:portfolio`);
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs - 1);
    hub.notify(`${A}:chain`);
    expect(a1.changed).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(a1.changed.mock.calls).toEqual([[['chain', 'portfolio']]]);
    expect(a2.changed.mock.calls).toEqual([[['chain', 'portfolio']]]);
    expect(b.changed).not.toHaveBeenCalled();
    // The next change waits for a window of its own, as the first one did.
    hub.notify(`${A}:history`);
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs - 1);
    expect(a1.changed).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(a1.changed).toHaveBeenLastCalledWith(['history']);
  });

  it('sends what waits at once when spark comes, and a burst of spark once per window after that', async () => {
    const hub = new LiveEventsHub(featuresWith({}), new FakeConnectionSource());
    const a = sink();
    hub.add(A, a);
    hub.notify(`${A}:chain`);
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs / 2);
    hub.notify(`${A}:spark`);
    expect(a.changed.mock.calls).toEqual([[['chain', 'spark']]]);
    hub.notify(`${A}:spark`);
    hub.notify(`${A}:spark`);
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs - 1);
    expect(a.changed).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(a.changed.mock.calls.slice(1)).toEqual([[['spark']]]);
    hub.notify(`${A}:spark`);
    expect(a.changed).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(2 * LIVE_EVENTS_LIMITS.coalesceMs);
    expect(a.changed).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('sends spark at once and joins those of the window after it', async () => {
    const hub = new LiveEventsHub(featuresWith({}), new FakeConnectionSource());
    const a1 = sink();
    const a2 = sink();
    const b = sink();
    hub.add(A, a1);
    hub.add(A, a2);
    hub.add(B, b);
    // No timer stands between a change and the streams.
    hub.notify(`${A}:spark`);
    expect(a1.changed.mock.calls).toEqual([[['spark']]]);
    expect(a2.changed.mock.calls).toEqual([[['spark']]]);

    hub.notify(`${A}:portfolio`);
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs - 1);
    hub.notify(`${A}:chain`);
    expect(a1.changed).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(a1.changed).toHaveBeenLastCalledWith(['chain', 'portfolio']);
    expect(a2.changed).toHaveBeenLastCalledWith(['chain', 'portfolio']);
    expect(a1.changed).toHaveBeenCalledTimes(2);

    // The window ended with it: the next spark is sent at once again.
    hub.notify(`${A}:spark`);
    expect(a1.changed).toHaveBeenLastCalledWith(['spark']);
    expect(a1.changed).toHaveBeenCalledTimes(3);
    expect(b.changed).not.toHaveBeenCalled();
  });

  it('tells every account of a change that belongs to none, each merged with its own changes', async () => {
    const hub = new LiveEventsHub(featuresWith({}), new FakeConnectionSource());
    hub.notify('*:deuroFrankencoin');
    const [a1, a2, b] = [sink(), sink(), sink()];
    hub.add(A, a1);
    hub.add(A, a2);
    hub.add(B, b);
    hub.notify(`${A}:chain`);
    hub.notify('*:deuroFrankencoin');
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
    expect(a1.changed.mock.calls).toEqual([[['chain', 'deuroFrankencoin']]]);
    expect(a2.changed.mock.calls).toEqual([[['chain', 'deuroFrankencoin']]]);
    expect(b.changed.mock.calls).toEqual([[['deuroFrankencoin']]]);
  });

  it('ignores invalid payloads and accounts without a stream', async () => {
    const hub = new LiveEventsHub(featuresWith({}), new FakeConnectionSource());
    const a = sink();
    hub.add(A, a);
    hub.notify('garbage');
    hub.notify(`${B}:chain`);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(a.changed).not.toHaveBeenCalled();
  });

  it('drops the pending change of an account whose last stream closes', async () => {
    const hub = new LiveEventsHub(featuresWith({}), new FakeConnectionSource());
    const a = sink();
    const remove = hub.add(A, a);
    hub.notify(`${A}:chain`);
    hub.notify(`${A}:history`);
    remove();
    remove();
    expect(hub.open).toBe(0);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(a.changed).not.toHaveBeenCalled();
  });

  it('keeps the other streams of an account when one closes', () => {
    const hub = new LiveEventsHub(featuresWith({}), new FakeConnectionSource());
    const remove = hub.add(A, sink());
    hub.add(A, sink());
    remove();
    expect(hub.open).toBe(1);
  });

  it('listens only while the feature is on, tells every stream to reload after a reconnect, and ends all on destroy', async () => {
    const off = new FakeConnectionSource();
    const offHub = new LiveEventsHub(featuresWith({ liveUpdates: false }), off);
    offHub.onModuleInit();
    await settle();
    expect(off.clients).toHaveLength(0);
    expect(offHub.listening).toBe(false);
    offHub.onModuleDestroy();

    const source = new FakeConnectionSource();
    const hub = new LiveEventsHub(featuresWith({}), source);
    hub.onModuleInit();
    await settle();
    expect(hub.listening).toBe(true);
    const a = sink();
    const b = sink();
    hub.add(A, a);
    hub.add(B, b);
    source.last.notify(`${A}:chain`);
    source.last.emit('end');
    await jest.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(source.clients).toHaveLength(2);
    expect(a.ready).toHaveBeenCalledTimes(1);
    expect(b.ready).toHaveBeenCalledTimes(1);
    hub.notify(`${B}:history`);
    hub.notify(`${B}:chain`);
    hub.onModuleDestroy();
    expect(a.close).toHaveBeenCalled();
    expect(b.close).toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(b.changed).not.toHaveBeenCalled();
  });
});
