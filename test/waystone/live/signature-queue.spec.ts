import { MAX_LIVE_INPUTS } from '../../../src/waystone/live/live.service';
import { MAX_QUEUED_INPUTS, SignatureQueue } from '../../../src/waystone/live/signature-queue';

/** The bounded check of the submitted signatures (README.md, "Live regtest path"). */
const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    const body = (error as any).getResponse();
    return [(error as any).getStatus(), body.statusCode, body.code, body.retryAfter];
  }
  throw new Error('Expected a refusal');
};

describe('the queue of the signature checks', () => {
  it('checks one input per turn of the event loop, also of two payments at once', async () => {
    const queue = new SignatureQueue();
    // Counts the turns: the count goes on only when the event loop gets a turn between two checks.
    let turn = 0;
    let counting = true;
    const count = () => {
      turn += 1;
      if (counting) {
        setImmediate(count);
      }
    };
    setImmediate(count);
    const turns: number[] = [];
    const checks = () =>
      Array.from({ length: MAX_LIVE_INPUTS }, () => () => {
        turns.push(turn);
        return true;
      });
    expect(await Promise.all([queue.everyValid(checks()), queue.everyValid(checks())])).toEqual([true, true]);
    counting = false;
    expect(turns).toHaveLength(2 * MAX_LIVE_INPUTS);
    expect(new Set(turns).size).toBe(turns.length);
  });

  it('checks each payment as a whole in the order of arrival, so none waits for more checks than the bound', async () => {
    const queue = new SignatureQueue();
    const seen: string[] = [];
    const later: Promise<boolean>[] = [];
    const small = () => {
      seen.push('small');
      return true;
    };
    // After each of its checks another small payment arrives and takes the room that became free.
    const largest = (name: string) =>
      Array.from({ length: MAX_LIVE_INPUTS }, () => () => {
        seen.push(name);
        setImmediate(() => later.push(queue.everyValid([small])));
        return true;
      });
    const waiting = [queue.everyValid(largest('first')), queue.everyValid(largest('second'))];
    expect(await Promise.all(waiting)).toEqual([true, true]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await Promise.all(later)).toEqual(Array(MAX_QUEUED_INPUTS).fill(true));
    expect(seen).toEqual([
      ...Array(MAX_LIVE_INPUTS).fill('first'),
      ...Array(MAX_LIVE_INPUTS).fill('second'),
      ...Array(MAX_QUEUED_INPUTS).fill('small'),
    ]);
  });

  it('ends a payment at its first check that does not hold, and goes on with the next payment', async () => {
    const queue = new SignatureQueue();
    const seen: string[] = [];
    const check = (name: string, valid: boolean) => () => {
      seen.push(name);
      return valid;
    };
    const first = queue.everyValid([check('a0', true), check('a1', false), check('a2', true)]);
    const second = queue.everyValid([check('b0', true)]);
    expect([await first, await second]).toEqual([false, true]);
    expect(seen).toEqual(['a0', 'a1', 'b0']);
  });

  it('refuses a payment beyond the bound with 429 WaystoneRateLimited before any check, and has room again later', async () => {
    const queue = new SignatureQueue();
    const largest = () => Array.from({ length: MAX_LIVE_INPUTS }, () => () => true);
    const waiting = Array.from({ length: MAX_QUEUED_INPUTS / MAX_LIVE_INPUTS }, () => queue.everyValid(largest()));
    const check = jest.fn(() => true);
    expect(await refusal(queue.everyValid([check]))).toEqual([429, 429, 'WaystoneRateLimited', 1]);
    expect(check).not.toHaveBeenCalled();
    expect(await Promise.all(waiting)).toEqual(waiting.map(() => true));
    expect(await queue.everyValid([check])).toBe(true);
  });

  it('gives the room of an ended payment back, whether a check refused it or failed', async () => {
    const queue = new SignatureQueue();
    const full = (first: () => boolean) => [first, ...Array.from({ length: MAX_QUEUED_INPUTS - 1 }, () => () => true)];
    expect(await queue.everyValid(full(() => false))).toBe(false);
    await expect(
      queue.everyValid(
        full(() => {
          throw new Error('broken');
        }),
      ),
    ).rejects.toThrow('broken');
    expect(await queue.everyValid(full(() => true))).toBe(true);
    // Nothing is given back twice: the bound still holds.
    const waiting = queue.everyValid(full(() => true));
    expect(await refusal(queue.everyValid([() => true]))).toEqual([429, 429, 'WaystoneRateLimited', 1]);
    expect(await waiting).toBe(true);
  });
});
