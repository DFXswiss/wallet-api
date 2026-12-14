import { ELECTRUM_METHODS, STORED_HISTOGRAM_VB, topOfHistogram } from '../../../src/sync/bitcoin/bitcoin-chain-sync';

describe('the stored top of the mempool fee histogram', () => {
  it('keeps the pairs down to the first one that reaches the stored vsize, that one included', () => {
    const histogram = [
      [50, 1_000_000],
      [20, 2_000_000],
      [10, 1_000_000],
      [5, 1_000_000],
      [1, 30_000_000],
    ] as const;
    expect(topOfHistogram(histogram)).toEqual([
      [50, 1_000_000],
      [20, 2_000_000],
      [10, 1_000_000],
    ]);
    expect(STORED_HISTOGRAM_VB).toBe(4_000_000);
  });

  it('keeps a histogram that stays below it whole', () => {
    const small = [
      [3, 100],
      [1, 200],
    ] as const;
    expect(topOfHistogram(small)).toEqual(small);
    expect(topOfHistogram([])).toEqual([]);
  });

  it('asks Electrum for the histogram', () => {
    expect(ELECTRUM_METHODS).toContain('mempool.get_fee_histogram');
  });
});
