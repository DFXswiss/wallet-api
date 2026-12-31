import { RELOAD_GAP_MS, ReloadStarter } from '../../../src/sync/evm/reload-starter';

describe('the runs that reloads start', () => {
  let start: jest.Mock;
  let starter: ReloadStarter;

  beforeEach(() => {
    jest.useFakeTimers();
    start = jest.fn();
    starter = new ReloadStarter(start);
  });

  afterEach(() => jest.useRealTimers());

  it('begin at once, then one per gap for all requests that came meanwhile', () => {
    starter.request();
    expect(start).toHaveBeenCalledTimes(1);
    starter.request();
    starter.request();
    jest.advanceTimersByTime(RELOAD_GAP_MS - 1);
    expect(start).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    expect(start).toHaveBeenCalledTimes(2);
    // The run of the waiting requests opens a gap of its own.
    starter.request();
    expect(start).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(RELOAD_GAP_MS);
    expect(start).toHaveBeenCalledTimes(3);
    // Nothing waits: the next gap ends without a run, and the next request starts one at once.
    jest.advanceTimersByTime(RELOAD_GAP_MS);
    expect(start).toHaveBeenCalledTimes(3);
    starter.request();
    expect(start).toHaveBeenCalledTimes(4);
  });

  it('end with the service', () => {
    starter.stop();
    starter.request();
    starter.request();
    starter.stop();
    jest.advanceTimersByTime(RELOAD_GAP_MS);
    expect(start).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
