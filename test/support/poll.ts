// The wait of a test for something that is to happen (A38: a test never fails for a time). A wait has no deadline of its
// own: what never happens ends the test by its jest timeout. Jest does not stop the body of a test that timed out, so a
// wait would go on and the test's `finally` would never close what it opened. Importing this file therefore ends every
// wait of a test once the test is over (`afterEach` runs after a timeout too): the wait throws, and the test's own
// clean-up runs. Its timer is unref'd, so no wait keeps a process alive.
//
// Each test keeps its own signal: this file wraps `it` and `test` of its test file, so every body runs in an
// asynchronous context of its own (AsyncLocalStorage) that holds the body's signal. A body that goes on after its end
// gets its own aborted signal for every later wait as well, never the one of what runs next.
//
// A hook keeps its own signal the same way. A `beforeEach` is over once its test is (the first `afterEach` of the test
// ends it, also after a timeout of the hook). A `beforeAll` is over once its `describe` block is: the block's `afterAll`
// ends it first, also after a timeout of the hook, so its wait no longer polls what the clean-up closes. Jest runs
// `afterEach` and `afterAll` also when a hook before them failed. A wait in an `afterEach` or `afterAll`, the clean-up
// itself, gets a signal that nothing ends.
import { AsyncLocalStorage } from 'node:async_hooks';

type Body = (...args: unknown[]) => unknown;
type Define = (name: unknown, body?: Body, timeout?: number) => unknown;
type Each = (...table: unknown[]) => Define;
type Api = Define & { only: Define & { each: Each }; each: Each; failing?: Define };
type Block = (name: unknown, body?: Body, ...rest: unknown[]) => unknown;
type BlockEach = (...table: unknown[]) => Block;
type BlockApi = Block & { only: Block & { each: BlockEach }; skip: Block & { each: BlockEach }; each: BlockEach };

const bodySignal = new AsyncLocalStorage<AbortController>();
const outsideBodies = new AbortController();
let running: AbortController | undefined;
/** The signals of the `beforeEach` hooks of the running test. */
const eachHooks: AbortController[] = [];

/** Ends every wait of the test that is over, and of its `beforeEach` hooks. */
function endRunning(): void {
  running?.abort();
  running = undefined;
  for (const hook of eachHooks.splice(0)) {
    hook.abort();
  }
}

/** A `describe` block while jest collects it: the signals of its `beforeAll` hooks that ran. */
type Scope = { allHooks: AbortController[] };
let collecting: Scope = { allHooks: [] };

/** Ends every wait of the `beforeAll` hooks of a block that is over. */
function endScope(scope: Scope): void {
  for (const hook of scope.allHooks.splice(0)) {
    hook.abort();
  }
}

/** `run` with a signal of its own in the context of `run`; its length stays, for a function with `done`. */
function withOwnSignal(run: Body, take: (controller: AbortController) => void): Body {
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    const controller = new AbortController();
    take(controller);
    return bodySignal.run(controller, () => run.apply(this, args));
  };
  Object.defineProperty(wrapped, 'length', { value: run.length });
  return wrapped;
}

/** `run` after `first`; its length stays, for a hook with `done`. */
function after(first: () => void, run: Body): Body {
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    first();
    return run.apply(this, args);
  };
  Object.defineProperty(wrapped, 'length', { value: run.length });
  return wrapped;
}

// Jest runs the innermost `afterEach` first, so every `afterEach` of the file first ends the waits of its test: none
// goes on while a clean-up closes what it uses. Every `afterAll` first ends the waits of the `beforeAll` hooks of its
// block in the same way.
type HookApi = (hook: Body, timeout?: number) => unknown;
const hooks = globalThis as unknown as Record<'afterEach' | 'afterAll' | 'beforeEach' | 'beforeAll', HookApi>;
const ofJest = {
  afterEach: hooks.afterEach,
  afterAll: hooks.afterAll,
  beforeEach: hooks.beforeEach,
  beforeAll: hooks.beforeAll,
};
hooks.afterEach = (hook, timeout) => ofJest.afterEach(after(endRunning, hook), timeout);
hooks.afterAll = (hook, timeout) => {
  const scope = collecting;
  return ofJest.afterAll(
    after(() => endScope(scope), hook),
    timeout,
  );
};
hooks.beforeEach = (hook, timeout) =>
  ofJest.beforeEach(
    withOwnSignal(hook, (controller) => eachHooks.push(controller)),
    timeout,
  );
hooks.beforeAll = (hook, timeout) => {
  const scope = collecting;
  const registered = ofJest.beforeAll(
    withOwnSignal(hook, (controller) => scope.allHooks.push(controller)),
    timeout,
  );
  // A block without an `afterAll` of its own ends the waits of its `beforeAll` hooks as well.
  ofJest.afterAll(() => endScope(scope));
  return registered;
};
ofJest.afterEach(endRunning);

/** The blocks of `describe` collect their hooks in a scope of their own. */
function inScope(body: Body | undefined): Body | undefined {
  if (typeof body !== 'function') {
    return body;
  }
  return function (this: unknown, ...args: unknown[]): unknown {
    const outer = collecting;
    collecting = { allHooks: [] };
    try {
      return body.apply(this, args);
    } finally {
      collecting = outer;
    }
  };
}

function withScope(api: BlockApi): BlockApi {
  const block =
    (block: Block): Block =>
    (name, body, ...rest) =>
      block(name, inScope(body), ...rest);
  const each =
    (each: BlockEach): BlockEach =>
    (...table) =>
      block(each(...table));
  return Object.assign(block(api), api, {
    only: Object.assign(block(api.only), api.only, { each: each(api.only.each) }),
    skip: Object.assign(block(api.skip), api.skip, { each: each(api.skip.each) }),
    each: each(api.each),
  });
}

/** The body runs with a signal of its own, which `afterEach` aborts; its length stays, for a test with `done`. */
function ownSignal(body: Body | undefined): Body | undefined {
  if (typeof body !== 'function') {
    return body;
  }
  return withOwnSignal(body, (controller) => (running = controller));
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

const globals = globalThis as unknown as { it: Api; test: Api; describe: BlockApi };
globals.it = withSignal(globals.it);
globals.test = withSignal(globals.test);
globals.describe = withScope(globals.describe);

/** The signal of the running test or hook: aborted once it is over, also by its jest timeout. */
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

/**
 * A pause before a negative check: the check sees what happened in `ms`. It ends with the test, so a test that is over
 * goes on with no step after it (it mines no block, sends nothing).
 */
export async function observe(ms: number): Promise<void> {
  const signal = testEnded();
  await pause(ms);
  throwIfEnded(signal);
}
