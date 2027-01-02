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

/**
 * Whether `fee` is below what a node with the relay minimum `relayFeeRate` (sat/vB, stored in steps of 0.001) asks for
 * `vsize`. The bound is rounded down to whole sats, in integer arithmetic: a fee at the edge is never called too low.
 */
export function belowRelayFee(fee: number, relayFeeRate: number, vsize: number): boolean {
  return fee < Math.floor((Math.round(relayFeeRate * 1000) * vsize) / 1000);
}

/**
 * The node's words (a regular expression, whatever the case) for a fee below its relay or mempool minimum. The same as
 * `BELOW_MINIMUM_FEE` of src/sync/bitcoin/bitcoin-broadcaster.ts; the sync service does not import endpoint code.
 */
export const BELOW_NODE_MINIMUM = 'min relay fee not met|mempool min fee not met';

/**
 * Why the node refused a first broadcast, from its own words (`last_error` of the outbox), or undefined for every other
 * refusal. `feeTooLow`: below its relay or mempool minimum. `insufficient fee` says that the transaction conflicts with
 * one in the mempool and pays too little to replace it: for a `replacement` (a cancellation or speed-up) that is its fee
 * against the version it replaces, for any other payment another transaction spends its coins (`inputsSpent`), and a
 * higher fee is no advice. So does `txn-mempool-conflict`, whatever the payment is.
 */
export function rejectionReason(
  lastError: string | null,
  replacement: boolean,
): 'feeTooLow' | 'inputsSpent' | undefined {
  const reason = lastError ?? '';
  if (new RegExp(BELOW_NODE_MINIMUM, 'i').test(reason)) {
    return 'feeTooLow';
  }
  if (/insufficient fee/i.test(reason)) {
    return replacement ? 'feeTooLow' : 'inputsSpent';
  }
  return /txn-mempool-conflict/i.test(reason) ? 'inputsSpent' : undefined;
}

/** The rate `fee` pays for `vsize`, rounded up to the next {@link FEE_RATE_STEP_SAT_PER_VB}. */
export function feeRateOf(fee: number, vsize: number): number {
  return rateOfSteps(Math.ceil((fee * STEPS_PER_SAT_PER_VB) / vsize));
}

/**
 * The rate `fee` pays for `vsize`, rounded down to a {@link FEE_RATE_STEP_SAT_PER_VB}: a rate it reaches. An integer
 * quotient is exact in floating point, so a fee that pays exactly a step is that step.
 */
export function reachedFeeRateOf(fee: number, vsize: number): number {
  return rateOfSteps(Math.floor((fee * STEPS_PER_SAT_PER_VB) / vsize));
}

/**
 * The bounds of a custom fee rate (feature `customFeeRate`), from the rates the stored estimates give (or the fallback
 * rates): `min` is the relay minimum, `max` is five times `fast`, at least 10 and at most
 * {@link MAX_FEE_RATE_SAT_PER_VB}. Above `max` a payment would pay far more than the network asks for the next block,
 * which is a typing error rather than a choice; below `min` a node would not relay it.
 *
 * `wide` (feature `nextBlockFee`): `max` is {@link MAX_FEE_RATE_SAT_PER_VB} whatever the rates say. The narrow bound
 * follows `fast`, which lags a fee spike (the node's estimate is built from blocks already mined), so in a quiet
 * network it stopped at 10 sat/vB and refused the rate a user needs exactly when the mempool fills up; it also sat
 * below the next-block rate. The fixed bound is the bound of `feeRateSatPerVb` itself and of the wallet library; the
 * guard against a typing error is the app's warning before the payment is confirmed, not a refusal here.
 */
export function customFeeRateLimits(rates: FeeRates, wide = false): FeeRateLimits {
  if (wide) {
    return { min: MIN_CUSTOM_FEE_RATE, max: MAX_FEE_RATE_SAT_PER_VB };
  }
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

/**
 * The mempool fee histogram as electrs (romanz/electrs 0.12, the Electrum server of the sync service) answers
 * `mempool.get_fee_histogram` and the sync service stores it (`btc_fee_estimate.mempool_histogram`): `[feeRate, vsize]`
 * pairs, highest rate first, one per power-of-two band of whole sat/vB. electrs labels a band with its highest whole
 * rate (`2^k - 1` for the band from `2^(k-1)` up to below `2^k`, `0` for the band below 1 sat/vB), so every
 * transaction of a pair pays less than its rate + 1 (src/mempool.rs of electrs, `FeeHistogram`).
 */
export type FeeHistogram = ReadonlyArray<readonly [number, number]>;

/**
 * Depth of the next-block rate: a payment at that rate has less than this much vsize of the mempool paying as much or
 * more ahead of it. A block holds about 1,000,000 vB; the rest of the block takes the transactions that pay more and
 * arrive before the block is found. Chosen with the backtest of DFXswiss/wallet-api#167: of 5,081 mempool states of
 * mempool.space (2026-11-06 to 2026-12-14), the rate this method gives with electrs' bands was at least the lowest
 * effective fee rate of the next block in 5,079 (99.96 %, 95 % interval 99.86 % to 99.995 %); 25,000 vB made 99.88 %
 * and 50,000 vB 99.74 % (README.md, "GET fees").
 */
export const NEXT_BLOCK_DEPTH_VB = 10_000;

/**
 * Feature `nextBlockFee`: the rate that puts a payment ahead of all but less than {@link NEXT_BLOCK_DEPTH_VB}
 * of the mempool, so it sits at the top of the projected next block, never below `fast` and never above
 * {@link MAX_FEE_RATE_SAT_PER_VB}. The rate is one above the label of the pair at which the vsize from the top reaches
 * the depth: it pays more than every transaction of that pair (see {@link FeeHistogram}), so only the pairs above it
 * are ahead. When the whole mempool is smaller than the depth, every transaction fits, and the rate is `fast`.
 * Rounded like every rate here ({@link roundUpRate}). `undefined` for a histogram that is no list of finite
 * non-negative pairs with falling rates, so a damaged row never produces a rate.
 *
 * No rate guarantees the next block: a block found before the payment has reached the miners' templates, an empty
 * block, and a miner's own choice are outside any fee rate (README.md, "GET fees").
 */
export function nextBlockFeeRate(histogram: unknown, fast: number): number | undefined {
  if (!isFeeHistogram(histogram)) {
    return undefined;
  }
  let ahead = 0;
  for (const [rate, vsize] of histogram) {
    ahead += vsize;
    if (ahead >= NEXT_BLOCK_DEPTH_VB) {
      return Math.min(MAX_FEE_RATE_SAT_PER_VB, Math.max(fast, roundUpRate(rate + 1)));
    }
  }
  return Math.min(MAX_FEE_RATE_SAT_PER_VB, fast);
}

/** A list of `[feeRate, vsize]` pairs of finite non-negative numbers, rates strictly falling. */
export function isFeeHistogram(value: unknown): value is FeeHistogram {
  if (!Array.isArray(value)) {
    return false;
  }
  let previous = Number.POSITIVE_INFINITY;
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2) {
      return false;
    }
    const [rate, vsize] = pair as unknown[];
    if (typeof rate !== 'number' || typeof vsize !== 'number' || !Number.isFinite(rate) || !Number.isFinite(vsize)) {
      return false;
    }
    if (rate < 0 || vsize < 0 || rate >= previous) {
      return false;
    }
    previous = rate;
  }
  return true;
}
