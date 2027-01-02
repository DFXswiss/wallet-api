import type { Hex } from '../../../src/evm/evm-hex';
import { EvmParents } from '../../../src/sync/evm/evm-ancestry';
import { EVENT_GRACE_MS, EvmHeadSubscription, HEAD_PACE_MS } from '../../../src/sync/evm/evm-head-subscription';
import { EvmHeadListener, EvmProviderUnavailable } from '../../../src/sync/evm/evm-provider';
import { SyncMetrics } from '../../../src/sync/metrics';
import { MemoryLogger } from '../support/fakes';

const NETWORK = { network: 'Base' };
/** `fork` makes another block of the same height. */
const block = (height: number, fork = 0) => ({
  height,
  hash: `0x${fork}${height.toString(16).padStart(63, '0')}` as Hex,
  parentHash: `0x${fork}${(height - 1).toString(16).padStart(63, '0')}` as Hex,
  time: new Date(height * 1000),
});

describe('the subscription to the new blocks of an EVM network', () => {
  let listeners: EvmHeadListener[];
  let closed: number[];
  let wake: jest.Mock;
  let log: MemoryLogger;
  let metrics: SyncMetrics;
  let heads: EvmHeadSubscription;

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    // The longest pause of the spread.
    jest.spyOn(Math, 'random').mockReturnValue(1);
    listeners = [];
    closed = [];
    wake = jest.fn();
    log = new MemoryLogger();
    metrics = new SyncMetrics();
    const provider = {
      subscribeHeads: (listener: EvmHeadListener) => {
        const at = listeners.push(listener) - 1;
        return () => void closed.push(at);
      },
    };
    heads = new EvmHeadSubscription({ network: 'Base', provider, wake, metrics, log });
  });

  afterEach(() => {
    heads.stop();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const current = () => listeners.at(-1);
  const break_ = () => current().onEnd(new EvmProviderUnavailable('Base eth_subscribe: connection closed'));
  const subscribed = () => metrics.get('wallet_sync_evm_head_subscribed', NETWORK);
  const gaps = () => metrics.get('wallet_sync_evm_head_event_gaps_total', NETWORK) ?? 0;

  it('wakes the head job at once for the opening and for a block, and hands the newest block over once', () => {
    heads.start();
    heads.start();
    expect(listeners).toHaveLength(1);
    expect(wake).not.toHaveBeenCalled();
    current().onOpen();
    expect(wake).toHaveBeenCalledTimes(1);
    expect(heads.take()).toBeNull();
    expect(subscribed()).toBe(1);
    expect(log.entries).toEqual([{ level: 'info', message: 'evm head subscription open', fields: NETWORK }]);
    jest.advanceTimersByTime(HEAD_PACE_MS);
    current().onHead(block(7));
    expect(wake).toHaveBeenCalledTimes(2);
    expect(heads.take()).toEqual(block(7));
    expect(heads.take()).toBeNull();
  });

  it('lets blocks that come faster than the pace share one run, which takes the newest', () => {
    heads.start();
    current().onOpen();
    for (const height of [1, 2, 3]) {
      jest.advanceTimersByTime(100);
      current().onHead(block(height));
    }
    expect(wake).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(HEAD_PACE_MS - 300);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(heads.take()).toEqual(block(3));
    jest.advanceTimersByTime(60_000);
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it('names the parent of every block it is told of, also of one no run takes', () => {
    const provider = { subscribeHeads: (listener: EvmHeadListener) => (listeners.push(listener), () => undefined) };
    const parents = new EvmParents();
    const naming = new EvmHeadSubscription({ network: 'Base', provider, parents, wake, metrics, log });
    naming.start();
    current().onOpen();
    for (const height of [1, 2, 3]) {
      current().onHead({ ...block(height), parentHash: block(height - 1).hash });
    }
    expect(naming.take()).toMatchObject(block(3));
    expect([1, 2, 3].map((height) => parents.parentOf(block(height).hash))).toEqual(
      [0, 1, 2].map((height) => block(height).hash),
    );
    naming.stop();
  });

  it('wakes the head job for a request of a user in the pace of the blocks, also without a connection, until the stop', () => {
    heads.asked();
    expect(wake).toHaveBeenCalledTimes(1);
    for (let count = 0; count < 50; count += 1) {
      heads.asked();
    }
    jest.advanceTimersByTime(HEAD_PACE_MS - 1);
    expect(wake).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    expect(wake).toHaveBeenCalledTimes(2);
    // Nothing was told, so the run asks for the newest block.
    expect(heads.take()).toBeNull();
    heads.stop();
    heads.asked();
    jest.advanceTimersByTime(60_000);
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it('wakes the head job once after the pause for a request the provider did not answer, and not after the stop', () => {
    heads.askAgain(1_000);
    heads.askAgain(5_000);
    jest.advanceTimersByTime(999);
    expect(wake).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(wake).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(60_000);
    expect(wake).toHaveBeenCalledTimes(1);
    heads.askAgain(2_000);
    heads.stop();
    heads.askAgain(2_000);
    expect(jest.getTimerCount()).toBe(0);
  });

  describe('a request of a user the head job found by itself', () => {
    const reloadGaps = () => metrics.get('wallet_sync_evm_reload_event_gaps_total', NETWORK) ?? 0;
    const gap = { level: 'warn', message: 'evm reload event gap', fields: NETWORK };

    it('says once per run whether a request was notified, and yes at the start, when none could be heard', () => {
      expect(heads.takeAsked()).toBe(true);
      expect(heads.takeAsked()).toBe(false);
      heads.asked();
      heads.asked();
      expect(heads.takeAsked()).toBe(true);
      expect(heads.takeAsked()).toBe(false);
    });

    it('is logged and counted once as a gap when its notification has not come after the grace', () => {
      heads.takeAsked();
      heads.foundRequest();
      // Found again by the next run before the grace is over: still one.
      heads.foundRequest();
      jest.advanceTimersByTime(EVENT_GRACE_MS - 1);
      expect(log.entries).toEqual([]);
      jest.advanceTimersByTime(1);
      expect(log.entries).toEqual([gap]);
      expect(reloadGaps()).toBe(1);
      jest.advanceTimersByTime(60_000);
      expect(reloadGaps()).toBe(1);
      // The next one that is lost counts again.
      heads.foundRequest();
      jest.advanceTimersByTime(EVENT_GRACE_MS);
      expect(reloadGaps()).toBe(2);
    });

    it('is no gap when its notification was only slower than the run, or came before it', () => {
      heads.takeAsked();
      heads.foundRequest();
      jest.advanceTimersByTime(EVENT_GRACE_MS - 1);
      heads.asked();
      jest.advanceTimersByTime(60_000);
      // It came, and no run has begun since.
      heads.foundRequest();
      jest.advanceTimersByTime(60_000);
      expect(log.entries).toEqual([]);
      expect(reloadGaps()).toBe(0);
    });

    it('is not waited for after the stop', () => {
      heads.takeAsked();
      heads.foundRequest();
      heads.stop();
      heads.foundRequest();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('waits no longer than the pace when the clock was set back', () => {
    heads.start();
    current().onOpen();
    jest.setSystemTime(Date.now() - 3_600_000);
    current().onHead(block(1));
    jest.advanceTimersByTime(HEAD_PACE_MS);
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it('comes back by itself with a growing pause, reads at once what it missed, and logs a loss once', () => {
    heads.start();
    current().onOpen();
    current().onHead(block(1));
    for (const pause of [250, 500, 1_000, 2_000, 2_000]) {
      const before = listeners.length;
      break_();
      expect(subscribed()).toBe(0);
      jest.advanceTimersByTime(pause - 1);
      expect(listeners).toHaveLength(before);
      jest.advanceTimersByTime(1);
      expect(listeners).toHaveLength(before + 1);
    }
    expect(log.messages('warn')).toEqual(['evm head subscription lost']);
    wake.mockClear();
    current().onOpen();
    expect(wake).toHaveBeenCalledTimes(1);
    // It opened and delivered nothing, so the pause stays long; the first block shortens it again.
    break_();
    jest.advanceTimersByTime(1_999);
    const before = listeners.length;
    jest.advanceTimersByTime(1);
    expect(listeners).toHaveLength(before + 1);
    current().onOpen();
    current().onHead(block(2));
    break_();
    jest.advanceTimersByTime(250);
    expect(listeners).toHaveLength(before + 2);
    expect(log.messages('warn')).toHaveLength(3);
  });

  it('hands over no block that was told before a loss, neither while it is down nor after the opening', () => {
    heads.start();
    current().onOpen();
    // Within the pace, so no run has taken it when the connection breaks.
    current().onHead(block(1));
    break_();
    jest.advanceTimersByTime(HEAD_PACE_MS);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(heads.take()).toBeNull();
    current().onOpen();
    current().onHead(block(3));
    expect(heads.take()).toEqual(block(3));
    current().onHead(block(4));
    break_();
    jest.advanceTimersByTime(HEAD_PACE_MS);
    current().onOpen();
    expect(heads.take()).toBeNull();
  });

  it('reports no gap while the first connection opens, while an event is on the way, and for a told block', () => {
    heads.start();
    heads.found(block(8));
    heads.found(block(9));
    current().onOpen();
    heads.found(block(10));
    heads.found(block(11));
    // Both events were only slower than the job.
    current().onHead(block(10));
    current().onHead(block(11));
    heads.found(block(11));
    jest.advanceTimersByTime(EVENT_GRACE_MS);
    heads.found(block(12));
    expect(gaps()).toBe(0);
    expect(closed).toEqual([]);
    expect(log.messages('warn')).toEqual([]);
  });

  it('logs a single lost event as soon as a later block is told, and keeps the subscription', () => {
    heads.start();
    current().onOpen();
    heads.take();
    // A network with a block every 12 s: the safety net finds block 6, the next event is that of block 7.
    current().onHead(block(5));
    heads.take();
    jest.advanceTimersByTime(15_000);
    heads.take();
    heads.found(block(6));
    expect(gaps()).toBe(0);
    jest.advanceTimersByTime(EVENT_GRACE_MS - 1);
    current().onHead(block(7));
    expect(gaps()).toBe(1);
    expect(log.entries.filter(({ level }) => level === 'warn')).toEqual([
      { level: 'warn', message: 'evm head event gap', fields: { ...NETWORK, height: 6, connected: true } },
    ]);
    current().onHead(block(8));
    jest.advanceTimersByTime(EVENT_GRACE_MS);
    expect(gaps()).toBe(1);
    expect(closed).toEqual([]);
  });

  it('counts each lost event, not the one that comes after all', () => {
    heads.start();
    current().onOpen();
    [2, 3, 4, 5].forEach((height) => heads.found(block(height)));
    current().onHead(block(4));
    expect(gaps()).toBe(2);
    current().onHead(block(5));
    current().onHead(block(6));
    expect(gaps()).toBe(2);
  });

  it('reports no gap for what the runs begun before and right after an opening catch up with', () => {
    heads.start();
    heads.take();
    current().onOpen();
    // This run began before the subscription was open.
    heads.found(block(10));
    heads.take();
    heads.found(block(11));
    current().onHead(block(12));
    expect(gaps()).toBe(0);
    // The next one has nothing to catch up with.
    heads.take();
    heads.take();
    heads.found(block(13));
    current().onHead(block(14));
    expect(gaps()).toBe(1);
  });

  it('logs a block that no event named when its grace ends, and replaces the silent subscription by itself', () => {
    heads.start();
    current().onOpen();
    current().onHead(block(1));
    heads.found(block(5));
    // An older block does not explain it.
    current().onHead(block(4));
    jest.advanceTimersByTime(EVENT_GRACE_MS - 1);
    heads.found(block(9));
    expect(gaps()).toBe(0);
    jest.advanceTimersByTime(1);
    expect(gaps()).toBe(2);
    expect(log.entries.filter(({ level }) => level === 'warn')).toEqual([
      {
        level: 'warn',
        message: 'evm head subscription lost',
        fields: { ...NETWORK, error: new EvmProviderUnavailable('Base eth_subscribe: silent') },
      },
      { level: 'warn', message: 'evm head event gap', fields: { ...NETWORK, height: 5, connected: true } },
      { level: 'warn', message: 'evm head event gap', fields: { ...NETWORK, height: 9, connected: true } },
    ]);
    expect(closed).toEqual([0]);
    expect(subscribed()).toBe(0);
    jest.advanceTimersByTime(250);
    expect(listeners).toHaveLength(2);
    // The grace of the second one ended with the subscription.
    current().onOpen();
    jest.advanceTimersByTime(EVENT_GRACE_MS);
    expect(gaps()).toBe(2);
    expect(closed).toEqual([0]);
  });

  it('logs the blocks whose event is still awaited when the connection is lost', () => {
    heads.start();
    current().onOpen();
    current().onHead(block(1));
    heads.found(block(2));
    heads.found(block(3));
    break_();
    expect(gaps()).toBe(2);
    expect(log.messages('warn').filter((message) => message === 'evm head event gap')).toHaveLength(2);
    jest.advanceTimersByTime(60_000);
    expect(gaps()).toBe(2);
  });

  it('tells a block from the one it replaced at the same height', () => {
    heads.start();
    current().onOpen();
    current().onHead(block(5));
    heads.found(block(5));
    heads.found(block(5, 1));
    // The late event of the replaced block says nothing about the new one.
    current().onHead(block(5));
    expect(gaps()).toBe(0);
    current().onHead(block(5, 1));
    jest.advanceTimersByTime(EVENT_GRACE_MS);
    expect(gaps()).toBe(0);
    expect(closed).toEqual([]);
    heads.found(block(5, 2));
    current().onHead(block(6, 2));
    expect(gaps()).toBe(1);
    // A reorg can also end below the newest told block.
    heads.found(block(4, 3));
    jest.advanceTimersByTime(EVENT_GRACE_MS);
    expect(gaps()).toBe(2);
    expect(closed).toEqual([0]);
  });

  it('logs every block the safety net finds while the subscription is down', () => {
    heads.start();
    break_();
    heads.found(block(5));
    heads.found(block(6));
    expect(gaps()).toBe(2);
    expect(log.entries.at(-1).fields).toEqual({ ...NETWORK, height: 6, connected: false });
    expect(closed).toEqual([]);
  });

  it('ends its connection and its timers, and does not begin again', () => {
    heads.start();
    current().onOpen();
    current().onHead(block(1));
    heads.found(block(2));
    expect(jest.getTimerCount()).toBe(2);
    heads.stop();
    expect(closed).toEqual([0]);
    expect(jest.getTimerCount()).toBe(0);
    heads.start();
    expect(listeners).toHaveLength(1);
  });

  it('ends the wait for the next attempt too, and stops without having begun', () => {
    heads.start();
    break_();
    heads.stop();
    expect(jest.getTimerCount()).toBe(0);
    const subscribeHeads = jest.fn();
    const never = new EvmHeadSubscription({ network: 'Base', provider: { subscribeHeads }, wake, metrics, log });
    never.stop();
    never.start();
    expect(subscribeHeads).not.toHaveBeenCalled();
  });
});
