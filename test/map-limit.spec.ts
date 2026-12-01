import { mapLimit } from '../src/bitcoin/map-limit';

describe('mapLimit', () => {
  it('keeps order and the concurrency bound', async () => {
    let running = 0;
    let peak = 0;
    const result = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (value) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      return value * 2;
    });
    expect(result).toEqual([2, 4, 6, 8, 10, 12]);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('stops starting new items after a failure', async () => {
    const run = jest.fn(async (value: number) => {
      if (value === 1) {
        throw new Error('failed');
      }
      return value;
    });
    await expect(mapLimit([1, 2, 3], 1, run)).rejects.toThrow('failed');
    expect(run).toHaveBeenCalledTimes(1);
  });
});
