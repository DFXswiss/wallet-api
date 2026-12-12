/** Integer fee rates in sat/vB. */
export type FeeRates = { fast: number; normal: number; slow: number };

export type FeeRateChoice = keyof FeeRates;

export const FEE_RATE_CHOICES: readonly FeeRateChoice[] = ['fast', 'normal', 'slow'];

/** Confirmation targets in blocks used to pick each rate from the stored estimates (`btc_fee_estimate`). */
export const FEE_TARGETS: Readonly<Record<FeeRateChoice, number>> = Object.freeze({ fast: 1, normal: 6, slow: 144 });

/** Upper bound for an explicit fee rate in a prepare request. */
export const MAX_FEE_RATE_SAT_PER_VB = 1000;

/** Lowest custom fee rate (feature `customFeeRate`): the default minimum relay fee rate of a node, 1 sat/vB. */
export const MIN_CUSTOM_FEE_RATE = 1;

/** The highest custom fee rate is this multiple of the `fast` rate ... */
export const CUSTOM_FEE_RATE_FAST_MULTIPLE = 5;

/** ... but never below this, so a quiet network (fast of 1 or 2 sat/vB) still leaves room to pay more. */
export const CUSTOM_FEE_RATE_MAX_FLOOR = 10;

/** The integer bounds of a custom fee rate in sat/vB, both included. */
export type FeeRateLimits = { min: number; max: number };

/**
 * The bounds of a custom fee rate (feature `customFeeRate`), from the rates the stored estimates give (or the fallback
 * rates): `min` is the relay minimum, `max` is five times `fast`, at least 10 and at most
 * {@link MAX_FEE_RATE_SAT_PER_VB}. Above `max` a payment would pay far more than the network asks for the next block,
 * which is a typing error rather than a choice; below `min` a node would not relay it.
 */
export function customFeeRateLimits(rates: FeeRates): FeeRateLimits {
  return {
    min: MIN_CUSTOM_FEE_RATE,
    max: Math.min(
      MAX_FEE_RATE_SAT_PER_VB,
      Math.max(CUSTOM_FEE_RATE_MAX_FLOOR, CUSTOM_FEE_RATE_FAST_MULTIPLE * rates.fast),
    ),
  };
}

function pick(estimates: Map<number, number>, target: number): number {
  const targets = [...estimates.keys()].sort((a, b) => a - b);
  const key = targets.find((candidate) => candidate >= target) ?? targets[targets.length - 1];
  return roundUpRate(estimates.get(key) as number);
}

/** Fractions of a sat/vB up to this much are dropped before rounding up, so 1.004 becomes 1 and not 2. */
export const FEE_RATE_ROUNDING_TOLERANCE = 0.05;

/**
 * Rounds up to a whole sat/vB after dropping {@link FEE_RATE_ROUNDING_TOLERANCE}, with a floor of 1 sat/vB. No
 * further rounding: anything above the tolerance rounds up, so 1.0501 becomes 2.
 */
export function roundUpRate(rate: number): number {
  return Math.max(1, Math.ceil(rate - FEE_RATE_ROUNDING_TOLERANCE));
}

/**
 * Picks fast, normal, and slow from the estimates: the estimate for the smallest target at or above the wanted
 * target, or the largest target present. The result is monotone (fast >= normal >= slow). Returns `undefined` for
 * an empty map.
 */
export function feeRatesFromEstimates(estimates: Map<number, number>): FeeRates | undefined {
  if (estimates.size === 0) {
    return undefined;
  }
  const fast = pick(estimates, FEE_TARGETS.fast);
  const normal = Math.min(fast, pick(estimates, FEE_TARGETS.normal));
  const slow = Math.min(normal, pick(estimates, FEE_TARGETS.slow));
  return { fast, normal, slow };
}
