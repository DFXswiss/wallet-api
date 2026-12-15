import {
  feeForVsize,
  feeRateOf,
  feeRateSteps,
  feeRatesFromEstimates,
  isValidFeeRate,
  roundUpRate,
} from '../src/bitcoin/fee-estimates';

/** Stored estimates (target blocks to sat/vB), as `btc_fee_estimate` holds them. */
const estimates = (entries: Record<string, number>) =>
  new Map(Object.entries(entries).map(([target, rate]) => [Number(target), rate]));

describe('fee estimates', () => {
  it('maps targets 1, 6, and 144 to fast, normal, and slow', () => {
    const stored = estimates({ '1': 20.5, '2': 15, '3': 12, '6': 8.2, '144': 1.004, '1008': 1 });
    expect(feeRatesFromEstimates(stored)).toEqual({ fast: 20.5, normal: 8.2, slow: 1 });
  });

  it('keeps rates below 1 sat/vB, as the node estimates them on a quiet network', () => {
    // mempool.space /api/v1/fees/precise of 2026-12-15: fastest 2.484, hour 0.621, economy 0.2.
    const stored = estimates({ '1': 2.484, '6': 0.621, '144': 0.2 });
    expect(feeRatesFromEstimates(stored)).toEqual({ fast: 2.5, normal: 0.7, slow: 0.2 });
    expect(feeRatesFromEstimates(estimates({ '1': 0.1, '6': 0.1, '144': 0.1 }))).toEqual({
      fast: 0.1,
      normal: 0.1,
      slow: 0.1,
    });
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

  it('rounds up to 0.1 sat/vB with a floor of the relay minimum, 0.1', () => {
    expect(roundUpRate(0.001)).toBe(0.1);
    expect(roundUpRate(0.1)).toBe(0.1);
    expect(roundUpRate(0.104)).toBe(0.1);
    expect(roundUpRate(0.1051)).toBe(0.2);
    expect(roundUpRate(0.167)).toBe(0.2);
    expect(roundUpRate(0.2)).toBe(0.2);
    expect(roundUpRate(0.25)).toBe(0.3);
    expect(roundUpRate(0.3)).toBe(0.3);
    expect(roundUpRate(0.621)).toBe(0.7);
    expect(roundUpRate(1)).toBe(1);
    expect(roundUpRate(1.004)).toBe(1);
    expect(roundUpRate(1.326)).toBe(1.4);
    expect(roundUpRate(2.005)).toBe(2);
    expect(roundUpRate(8.2)).toBe(8.2);
    expect(roundUpRate(15)).toBe(15);
  });

  it('accepts a fee rate in 0.1 sat/vB steps from 0.1 to 1000 and nothing else', () => {
    for (const rate of [0.1, 0.2, 0.3, 0.7, 1, 1.3, 2.5, 999.9, 1000]) {
      expect(isValidFeeRate(rate)).toBe(true);
    }
    for (const rate of [0, 0.05, 0.15, 0.11, -0.1, 1000.1, 1001, Number.NaN, Infinity, '0.2', null]) {
      expect(isValidFeeRate(rate)).toBe(false);
    }
    expect(feeRateSteps(0.3)).toBe(3);
    expect(feeRateSteps(0.15)).toBeUndefined();
  });

  it('charges ceil(rate × vsize) sats, never less than the rate', () => {
    expect(feeForVsize(141, 0.1)).toBe(15);
    expect(feeForVsize(141, 0.2)).toBe(29);
    expect(feeForVsize(140, 0.1)).toBe(14);
    expect(feeForVsize(110, 0.3)).toBe(33);
    expect(feeForVsize(141, 1)).toBe(141);
    expect(feeForVsize(141, 2.5)).toBe(353);
    for (let steps = 1; steps <= 100; steps++) {
      for (const vsize of [109, 110, 141, 172, 2000]) {
        const rate = steps / 10;
        const fee = feeForVsize(vsize, rate);
        expect(fee * 10).toBeGreaterThanOrEqual(steps * vsize);
        expect((fee - 1) * 10).toBeLessThan(steps * vsize);
      }
    }
  });

  it('reports the rate a fee pays rounded up to 0.1 sat/vB', () => {
    expect(feeRateOf(15, 141)).toBe(0.2);
    expect(feeRateOf(14, 140)).toBe(0.1);
    expect(feeRateOf(141, 141)).toBe(1);
  });
});
