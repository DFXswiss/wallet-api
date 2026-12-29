// A `sleep` on a clock of the test (no real time passes): every pause ends at its scheduled time on that clock, in the
// order of those times, once the promise jobs that are due before it have run; the clock then moves to that time unless
// it is already later (a read of the code under test may move it too). `late` delays each timer by the milliseconds it
// answers for its pause, as on a busy event loop. `sleeps` holds every pause asked for, in that order.
export function scheduledSleep(clock: { now: number }, late: (ms: number) => number = () => 0) {
  const timers: { at: number; order: number; resolve: () => void }[] = [];
  const sleeps: number[] = [];
  let order = 0;
  let ticking = false;
  const tick = () => {
    ticking = false;
    timers.sort((a, b) => a.at - b.at || a.order - b.order);
    const timer = timers.shift();
    if (timer) {
      clock.now = Math.max(clock.now, timer.at);
      timer.resolve();
      schedule();
    }
  };
  const schedule = () => {
    if (!ticking && timers.length > 0) {
      ticking = true;
      setImmediate(tick);
    }
  };
  // A pause whose `signal` aborts ends at once and leaves no timer.
  const sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      sleeps.push(ms);
      const timer = { at: clock.now + ms + late(ms), order: order++, resolve };
      timers.push(timer);
      signal?.addEventListener('abort', () => {
        const at = timers.indexOf(timer);
        if (at >= 0) {
          timers.splice(at, 1);
        }
        resolve();
      });
      schedule();
    });
  /** The pauses that have not ended. */
  const pending = () => timers.length;
  return { sleep, sleeps, pending };
}
