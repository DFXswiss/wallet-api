/** Fee rates in sat/vB, in steps of {@link FEE_RATE_STEP_SAT_PER_VB}. */
export type FeeRates = { fast: number; normal: number; slow: number };

export type FeeRateChoice = keyof FeeRates;

export const FEE_RATE_CHOICES: readonly FeeRateChoice[] = ['fast', 'normal', 'slow'];

/** Confirmation targets in blocks used to pick each rate from the stored estimates (`btc_fee_estimate`). */
export const FEE_TARGETS: Readonly<Record<FeeRateChoice, number>> = Object.freeze({ fast: 1, normal: 6, slow: 144 });

/** Upper bound for an explicit fee rate in a prepare request. */
export const MAX_FEE_RATE_SAT_PER_VB = 1000;

/**
 * Fee rates are multiples of this, in sat/vB: 0.1 sat/vB, the step of the minimum relay fee and of the incremental
 * relay fee of Bitcoin Core since 29.1 (`-minrelaytxfee` and `-incrementalrelayfee` of 100 sat/kvB).
 */
export const FEE_RATE_STEP_SAT_PER_VB = 0.1;

/** Fee rate steps per sat/vB: a rate in steps is an integer, so fees are computed without floating-point error. */
const STEPS_PER_SAT_PER_VB = 10;

/**
 * The lowest fee rate a node relays, in sat/vB: the default `-minrelaytxfee` of Bitcoin Core since 29.1 (100 sat/kvB),
 * which the DFX node (Bitcoin Core 31) uses. A rate below it would not be relayed.
 */
export const MIN_RELAY_FEE_RATE_SAT_PER_VB = 0.1;

/** Lowest custom fee rate (feature `customFeeRate`): the minimum relay fee rate, {@link MIN_RELAY_FEE_RATE_SAT_PER_VB}. */
export const MIN_CUSTOM_FEE_RATE = MIN_RELAY_FEE_RATE_SAT_PER_VB;

/** The highest custom fee rate is this multiple of the `fast` rate ... */
export const CUSTOM_FEE_RATE_FAST_MULTIPLE = 5;

/** ... but never below this, so a quiet network (fast of 1 or 2 sat/vB) still leaves room to pay more. */
export const CUSTOM_FEE_RATE_MAX_FLOOR = 10;

/** The bounds of a custom fee rate in sat/vB, both included, in steps of {@link FEE_RATE_STEP_SAT_PER_VB}. */
export type FeeRateLimits = { min: number; max: number };

/**
 * The rate in steps of {@link FEE_RATE_STEP_SAT_PER_VB} (0.2 sat/vB is 2), or undefined for anything that is no finite
 * number or no whole multiple of the step (0.15 sat/vB).
 */
export function feeRateSteps(rate: unknown): number | undefined {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) {
    return undefined;
  }
  const steps = Math.round(rate * STEPS_PER_SAT_PER_VB);
  // 0.1 * 3 is 0.30000000000000004: a rate is a multiple of the step when it is within float precision of one.
  return Math.abs(rate * STEPS_PER_SAT_PER_VB - steps) < 1e-6 && Number.isSafeInteger(steps) ? steps : undefined;
}

/** The rate of `steps` steps of {@link FEE_RATE_STEP_SAT_PER_VB}, in sat/vB (2 steps are 0.2 sat/vB). */
export function rateOfSteps(steps: number): number {
  return steps / STEPS_PER_SAT_PER_VB;
}

/**
 * True for an explicit fee rate a prepare accepts: a multiple of {@link FEE_RATE_STEP_SAT_PER_VB} from
 * {@link MIN_RELAY_FEE_RATE_SAT_PER_VB} to {@link MAX_FEE_RATE_SAT_PER_VB}.
 */
export function isValidFeeRate(rate: unknown): rate is number {
  const steps = feeRateSteps(rate);
  return (
    steps !== undefined &&
    steps >= MIN_RELAY_FEE_RATE_SAT_PER_VB * STEPS_PER_SAT_PER_VB &&
    steps <= MAX_FEE_RATE_SAT_PER_VB * STEPS_PER_SAT_PER_VB
  );
}

/**
 * The fee in whole sats that pays at least `rate` sat/vB for `vsize` vbytes: `ceil(rate × vsize)`, in integer
 * arithmetic, so the paid rate is never below the chosen one. A rate between two steps counts as the next step up.
 */
export function feeForVsize(vsize: number, rate: number): number {
  const steps = Math.ceil(rate * STEPS_PER_SAT_PER_VB - 1e-6);
  // vsize × steps is an integer; dividing an integer by 10 and rounding up is exact in floating point.
  return Math.ceil((vsize * steps) / STEPS_PER_SAT_PER_VB);
}

/** The rate `fee` pays for `vsize`, rounded up to the next {@link FEE_RATE_STEP_SAT_PER_VB}. */
export function feeRateOf(fee: number, vsize: number): number {
  return rateOfSteps(Math.ceil((fee * STEPS_PER_SAT_PER_VB) / vsize));
}

/**
 * The bounds of a custom fee rate (feature `customFeeRate`), from the rates the stored estimates give (or the fallback
 * rates): `min` is the relay minimum, `max` is five times `fast`, at least 10 and at most
 * {@link MAX_FEE_RATE_SAT_PER_VB}. Above `max` a payment would pay far more than the network asks for the next block,
 * which is a typing error rather than a choice; below `min` a node would not relay it.
 */
export function customFeeRateLimits(rates: FeeRates): FeeRateLimits {
  return {
    min: MIN_CUSTOM_FEE_RATE,
    max: rateOfSteps(
      Math.round(
        Math.min(
          MAX_FEE_RATE_SAT_PER_VB,
          Math.max(CUSTOM_FEE_RATE_MAX_FLOOR, CUSTOM_FEE_RATE_FAST_MULTIPLE * rates.fast),
        ) * STEPS_PER_SAT_PER_VB,
      ),
    ),
  };
}

function pick(estimates: Map<number, number>, target: number): number {
  const targets = [...estimates.keys()].sort((a, b) => a - b);
  const key = targets.find((candidate) => candidate >= target) ?? targets[targets.length - 1];
  return roundUpRate(estimates.get(key) as number);
}

/** Fractions of a sat/vB up to this much are dropped before rounding up, so 0.2004 becomes 0.2 and not 0.3. */
export const FEE_RATE_ROUNDING_TOLERANCE = 0.005;

/**
 * Rounds up to the next {@link FEE_RATE_STEP_SAT_PER_VB} after dropping {@link FEE_RATE_ROUNDING_TOLERANCE}, with a
 * floor of {@link MIN_RELAY_FEE_RATE_SAT_PER_VB}. No further rounding: 0.2051 becomes 0.3, 0.621 becomes 0.7.
 */
export function roundUpRate(rate: number): number {
  return rateOfSteps(
    Math.max(
      MIN_RELAY_FEE_RATE_SAT_PER_VB * STEPS_PER_SAT_PER_VB,
      Math.ceil((rate - FEE_RATE_ROUNDING_TOLERANCE) * STEPS_PER_SAT_PER_VB - 1e-9),
    ),
  );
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
