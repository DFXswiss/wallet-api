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
