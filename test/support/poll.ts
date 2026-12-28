// The wait of a test for something that is to happen (A38: a test never fails for a time). A wait has no deadline of its
// own: what never happens ends the test by its jest timeout. Jest does not stop the body of a test that timed out, so a
// wait would go on and the test's `finally` would never close what it opened. Importing this file therefore ends every
// wait of a test once the test is over (`afterEach` runs after a timeout too): the wait throws, and the test's own
// clean-up runs. Its timer is unref'd, so no wait keeps a process alive.
//
// Each test keeps its own signal: this file wraps `it` and `test` of its test file, so every body runs in an
// asynchronous context of its own (AsyncLocalStorage) that holds the body's signal. A body that goes on after its end
// gets its own aborted signal for every later wait as well, never the one of what runs next. A wait outside a body, in a
// hook, gets a signal that no test ends.
import { AsyncLocalStorage } from 'node:async_hooks';

type Body = (...args: unknown[]) => unknown;
type Define = (name: unknown, body?: Body, timeout?: number) => unknown;
type Each = (...table: unknown[]) => Define;
type Api = Define & { only: Define & { each: Each }; each: Each; failing?: Define };

const bodySignal = new AsyncLocalStorage<AbortController>();
const outsideBodies = new AbortController();
let running: AbortController | undefined;

/** Ends every wait of the test that is over. */
function endRunning(): void {
  running?.abort();
  running = undefined;
}

// Jest runs the innermost `afterEach` first, so every `afterEach` of the file first ends the waits of its test: none
// goes on while a clean-up closes what it uses. Its length stays, for a hook with `done`.
type Hook = (...args: unknown[]) => unknown;
type HookApi = (hook: Hook, timeout?: number) => unknown;
const hooks = globalThis as unknown as { afterEach: HookApi };
const afterEachOfJest = hooks.afterEach;
hooks.afterEach = (hook, timeout) => {
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    endRunning();
    return hook.apply(this, args);
  };
  Object.defineProperty(wrapped, 'length', { value: hook.length });
  return afterEachOfJest(wrapped, timeout);
};
afterEachOfJest(endRunning);

/** The body runs with a signal of its own, which `afterEach` aborts; its length stays, for a test with `done`. */
function ownSignal(body: Body | undefined): Body | undefined {
  if (typeof body !== 'function') {
    return body;
  }
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    const controller = new AbortController();
    running = controller;
    return bodySignal.run(controller, () => body.apply(this, args));
  };
  Object.defineProperty(wrapped, 'length', { value: body.length });
  return wrapped;
}

function withSignal(api: Api): Api {
  const define =
    (define: Define): Define =>
    (name, body, timeout) =>
      define(name, ownSignal(body), timeout);
  const each =
    (each: Each): Each =>
    (...table) =>
      define(each(...table));
  return Object.assign(define(api), api, {
    only: Object.assign(define(api.only), api.only, { each: each(api.only.each) }),
    each: each(api.each),
    ...(api.failing ? { failing: define(api.failing) } : {}),
  });
}

const globals = globalThis as unknown as { it: Api; test: Api };
globals.it = withSignal(globals.it);
globals.test = withSignal(globals.test);

/** The signal of the running test: aborted once the test is over, also by its jest timeout. */
export function testEnded(): AbortSignal {
  return (bodySignal.getStore() ?? outsideBodies).signal;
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

/**
 * Polls `check` every `intervalMs` until it holds, or until the test is over. The end is checked before and after every
 * step, so a wait of a test that is over never answers, not even when its check holds after the end.
 */
export async function pollUntil(check: () => boolean | Promise<boolean>, intervalMs = 5): Promise<void> {
  const signal = testEnded();
  for (;;) {
    throwIfEnded(signal);
    const holds = await check();
    throwIfEnded(signal);
    if (holds) {
      return;
    }
    await pause(intervalMs);
  }
}
