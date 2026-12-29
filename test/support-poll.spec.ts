import { observe, pollUntil, testEnded } from './support/poll';

// The waits of test/support/poll.ts end with what started them: a test body, a `beforeEach` with its test, a
// `beforeAll` with its `describe` block. Each wait here never holds, so only that end can settle it; jest runs the
// children of a block in their order, so a later test reads how an earlier wait ended. No time is part of this test.

/** How a wait that never holds ended: the message it threw. */
function neverHolds(): Promise<string> {
  return pollUntil(() => false).then(
    () => 'held',
    (error: Error) => error.message,
  );
}

const ENDED = 'the test ended while it still waited';

describe('waits of test/support/poll.ts', () => {
  let ofBeforeAll: Promise<string>;
  let beforeAllSignal: AbortSignal;
  let ofBeforeEach: Promise<string>;
  let beforeEachSignal: AbortSignal;
  let ofBody: Promise<string>;

  describe('a block whose hooks wait', () => {
    beforeAll(() => {
      beforeAllSignal = testEnded();
      ofBeforeAll = neverHolds();
    });

    beforeEach(() => {
      beforeEachSignal = testEnded();
      ofBeforeEach = neverHolds();
    });

    it('keeps the waits of its hooks while its test runs', () => {
      ofBody = neverHolds();
      expect(beforeAllSignal.aborted).toBe(false);
      expect(beforeEachSignal.aborted).toBe(false);
      expect(testEnded()).not.toBe(beforeEachSignal);
      expect(testEnded()).not.toBe(beforeAllSignal);
    });
  });

  it('ends the wait of a test body and of its beforeEach with the test', async () => {
    expect(await ofBody).toBe(ENDED);
    expect(await ofBeforeEach).toBe(ENDED);
    expect(beforeEachSignal.aborted).toBe(true);
  });

  it('ends the wait of a beforeAll with its block', async () => {
    expect(await ofBeforeAll).toBe(ENDED);
    expect(beforeAllSignal.aborted).toBe(true);
  });

  describe('a block with an afterAll of its own', () => {
    let signal: AbortSignal;

    beforeAll(() => {
      signal = testEnded();
    });

    afterAll(() => {
      // The waits of the block's beforeAll end before its clean-up runs.
      expect(signal.aborted).toBe(true);
    });

    it('keeps the signal of its beforeAll while it runs', () => {
      expect(signal.aborted).toBe(false);
    });
  });

  describe('a pause before a negative check', () => {
    let pending: Promise<string>;

    // The clock is held, so the pause ends only when the next test lets it; how fast anything runs plays no part.
    beforeAll(() => jest.useFakeTimers());
    afterAll(() => jest.useRealTimers());

    it('starts a pause and ends', () => {
      pending = observe(3_000).then(
        () => 'went on',
        (error: Error) => error.message,
      );
    });

    it('ends the pause of a test that is over instead of going on', async () => {
      await jest.advanceTimersByTimeAsync(3_000);
      expect(await pending).toBe(ENDED);
    });
  });
});
