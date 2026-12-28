// The wait of a test for something that is to happen (A38: a test never fails for a time). A wait has no deadline of its
// own: what never happens ends the test by its jest timeout. Jest does not stop the body of a test that timed out, so a
// wait would go on and the test's `finally` would never close what it opened. Importing this file therefore ends every
// open wait of a test once the test is over (`afterEach` runs after a timeout too): the wait throws, and the test's own
// clean-up runs. Its timer is unref'd, so no wait keeps a process alive. A wait of `beforeAll` or `afterAll` gets a fresh
// signal that no test ends.

let current = new AbortController();

beforeEach(() => {
  current = new AbortController();
});

afterEach(() => {
  current.abort();
  current = new AbortController();
});

/** The signal of the running test: aborted once the test is over, also by its jest timeout. */
export function testEnded(): AbortSignal {
  return current.signal;
}

/** Throws once the test whose `signal` it is is over: an open wait ends with it. */
export function throwIfEnded(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new Error('the test ended while it still waited');
  }
}

/** A pause of a wait; unref'd, so it keeps no process alive. */
export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/** Polls `check` every `intervalMs` until it holds, or until the test is over. */
export async function pollUntil(check: () => boolean | Promise<boolean>, intervalMs = 5): Promise<void> {
  const signal = testEnded();
  while (!(await check())) {
    throwIfEnded(signal);
    await pause(intervalMs);
  }
}
