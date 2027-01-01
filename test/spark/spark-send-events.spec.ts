import { SPARK_SEND_LISTEN_OPTIONS, SparkSendEvents } from '../../src/spark/spark-send-events';
import { SPARK_SEND_WAIT_CHANNEL } from '../../src/spark/spark-send-wait.channel';
import { SparkSendWatch } from '../../src/spark/spark-send-watch';
import { FakeConnectionSource, settle } from '../live-events/live-events.fixtures';
import { allFamiliesOff, allFamiliesOn } from '../wallet-families.fixtures';

// The listener of the waiting `GET send/:id` (src/spark/spark-send-events.ts), on a fake connection.
function setup(families = allFamiliesOn()) {
  const source = new FakeConnectionSource();
  const watch = { notify: jest.fn(), resync: jest.fn(async () => undefined) };
  const log = { log: jest.fn(), warn: jest.fn() };
  const events = new SparkSendEvents(
    families,
    source,
    watch as unknown as SparkSendWatch,
    SPARK_SEND_LISTEN_OPTIONS,
    log,
  );
  return { source, watch, log, events };
}

describe('SparkSendEvents', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('listens on the channel of the waits, compares once after the connect, and hands over every event', async () => {
    const { source, watch, events } = setup();
    events.onModuleInit();
    await settle();
    expect(events.listening).toBe(true);
    expect(source.last.queries).toEqual([`LISTEN "${SPARK_SEND_WAIT_CHANNEL}"`]);
    expect(watch.resync).toHaveBeenCalledTimes(1);
    source.last.notify('send:1', SPARK_SEND_WAIT_CHANNEL);
    source.last.notify('account:chain');
    expect(watch.notify.mock.calls).toEqual([['send:1']]);
    events.onModuleDestroy();
    expect(events.listening).toBe(false);
    expect(source.released).toHaveLength(1);
  });

  it('connects again after a lost connection and compares once more, and not at a beat', async () => {
    const { source, watch, log, events } = setup();
    events.onModuleInit();
    await settle();
    source.last.emit('error', new Error('terminated'));
    expect(log.warn).toHaveBeenCalledWith('spark send wait listener lost: terminated');
    await jest.advanceTimersByTimeAsync(SPARK_SEND_LISTEN_OPTIONS.minBackoffMs);
    await settle();
    expect(source.clients).toHaveLength(2);
    expect(watch.resync).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(20_000);
    expect(watch.resync).toHaveBeenCalledTimes(2);
    events.onModuleDestroy();
  });

  it('takes no connection while the family spark is off', async () => {
    const { source, events } = setup(allFamiliesOff());
    events.onModuleInit();
    await settle();
    expect(source.clients).toHaveLength(0);
    events.onModuleDestroy();
  });

  it('has defaults for its timing and its log', () => {
    const source = new FakeConnectionSource();
    const events = new SparkSendEvents(allFamiliesOn(), source, {} as SparkSendWatch);
    expect(events.listening).toBe(false);
  });
});
