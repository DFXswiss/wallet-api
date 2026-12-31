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

  it('keep a second request waiting for one second at the longest, however many follow it', () => {
    const begun: number[] = [];
    start.mockImplementation(() => begun.push(Date.now()));
    const first = Date.now();
    starter.request();
    // The longest wait: right after the start of a run. Later requests do not move the end of the gap.
    starter.request();
    for (let passed = 0; passed < 900; passed += 100) {
      jest.advanceTimersByTime(100);
      starter.request();
    }
    expect(begun).toEqual([first]);
    jest.advanceTimersByTime(100);
    expect(begun).toEqual([first, first + 1_000]);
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
