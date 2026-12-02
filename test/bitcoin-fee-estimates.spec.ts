import { feeRatesFromEstimates, roundUpRate } from '../src/bitcoin/fee-estimates';

/** Stored estimates (target blocks to sat/vB), as `btc_fee_estimate` holds them. */
const estimates = (entries: Record<string, number>) =>
  new Map(Object.entries(entries).map(([target, rate]) => [Number(target), rate]));

describe('fee estimates', () => {
  it('maps targets 1, 6, and 144 to fast, normal, and slow', () => {
    const stored = estimates({ '1': 20.5, '2': 15, '3': 12, '6': 8.2, '144': 1.004, '1008': 1 });
    expect(feeRatesFromEstimates(stored)).toEqual({ fast: 21, normal: 9, slow: 1 });
  });

  it('uses the next target above, or the largest target present', () => {
    expect(feeRatesFromEstimates(estimates({ '2': 10, '25': 5 }))).toEqual({ fast: 10, normal: 5, slow: 5 });
  });

  it('keeps fast >= normal >= slow', () => {
    expect(feeRatesFromEstimates(estimates({ '1': 5, '6': 10, '144': 20 }))).toEqual({
      fast: 5,
      normal: 5,
      slow: 5,
    });
  });

  it('returns nothing without estimates', () => {
    expect(feeRatesFromEstimates(estimates({}))).toBeUndefined();
  });

  it('rounds up to whole sat/vB with a floor of 1', () => {
    expect(roundUpRate(0.25)).toBe(1);
    expect(roundUpRate(1)).toBe(1);
    expect(roundUpRate(1.004)).toBe(1);
    expect(roundUpRate(1.05)).toBe(1);
    expect(roundUpRate(1.0501)).toBe(2);
    expect(roundUpRate(1.06)).toBe(2);
    expect(roundUpRate(2.05)).toBe(2);
    expect(roundUpRate(2.0501)).toBe(3);
    expect(roundUpRate(8.2)).toBe(9);
    expect(roundUpRate(15)).toBe(15);
  });
});
