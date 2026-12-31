import { EquityState, MINIMUM_EQUITY, ONE_SHARE, afterFee, proceedsFor, sharesFor, spotPrice } from './equity-math';

export const EXCHANGE_ROUTES = ['zchfToFps', 'fpsToZchf', 'fpsToWfps', 'wfpsToFps', 'wfpsToZchf'] as const;

export type ExchangeRoute = (typeof EXCHANGE_ROUTES)[number];

/** How far below the quote the result may end, in basis points: the contract refuses the exchange below that. */
export const SLIPPAGE_BPS = { min: 10, max: 500, default: 50 } as const;

/**
 * `amountTooSmall`: the result or its minimum is zero. `amountTooLarge`: the contract keeps at least one FPS and takes
 * no larger sale, or no purchase that needs more FPS than it can hold. `reserveTooLow`: the reserve is below the least one the contract sells at.
 */
export type QuoteRefusal = 'amountTooSmall' | 'amountTooLarge' | 'reserveTooLow';

export interface ExchangeQuote {
  route: ExchangeRoute;
  /** What is paid in. */
  amount: bigint;
  /** The result at the stored state of the contract. */
  expected: bigint;
  /** The least result the contract is told to accept; equal to `expected` where the exchange is one to one. */
  minimum: bigint;
  /** The fee of the contract, in the token paid in. */
  fee: bigint;
  /** ZCHF for one FPS before the exchange, 18 decimals; null where the exchange is one to one. */
  spotPrice: bigint | null;
  /** How much worse than the spot price the exchange is, fee included, in millionths, rounded up. */
  priceEffectPpm: number;
}

export type QuoteResult = { quote: ExchangeQuote; refusal: null } | { quote: null; refusal: QuoteRefusal };

const refused = (refusal: QuoteRefusal): QuoteResult => ({ quote: null, refusal });

function minimumOf(expected: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < SLIPPAGE_BPS.min || slippageBps > SLIPPAGE_BPS.max) {
    throw new Error('The slippage is out of its range');
  }
  return (expected * BigInt(10_000 - slippageBps)) / 10_000n;
}

/** `(worse - better) / better` in millionths, rounded up. A purchase only rounds down, so it is never below zero. */
function excessPpm(worse: bigint, better: bigint): number {
  return Number(((worse - better) * 1_000_000n + better - 1n) / better);
}

/**
 * The share of `full` that is missing in `actual`, in millionths, rounded up and never below zero: the contract rounds
 * what a sale leaves in the reserve down, so a sale of a few units pays more than the spot price.
 */
function missingPpm(actual: bigint, full: bigint): number {
  return actual >= full ? 0 : Number(((full - actual) * 1_000_000n + full - 1n) / full);
}

/**
 * The largest amount a route takes at the stored state: a sale leaves more than one FPS in the contract. Null for a
 * purchase, whose limit is far above all ZCHF there is, and for wrapping.
 */
export function largestAmount(route: ExchangeRoute, { totalSupply }: EquityState): bigint | null {
  if (route !== 'fpsToZchf' && route !== 'wfpsToZchf') {
    return null;
  }
  const largest = totalSupply - ONE_SHARE - 1n;
  return largest > 0n ? largest : 0n;
}

/** What a route gives for `amount` at the stored state. A sale of WFPS is quoted like the sale of its FPS. */
export function quoteExchange(
  route: ExchangeRoute,
  amount: bigint,
  state: EquityState,
  slippageBps: number = SLIPPAGE_BPS.default,
): QuoteResult {
  if (amount <= 0n) {
    return refused('amountTooSmall');
  }
  if (route === 'fpsToWfps' || route === 'wfpsToFps') {
    const oneToOne = { expected: amount, minimum: amount, fee: 0n, spotPrice: null, priceEffectPpm: 0 };
    return { quote: { route, amount, ...oneToOne }, refusal: null };
  }
  if (state.equity < MINIMUM_EQUITY || state.totalSupply === 0n) {
    return refused('reserveTooLow');
  }

  const isPurchase = route === 'zchfToFps';
  const expected = isPurchase ? sharesFor(state, amount) : proceedsFor(state, amount);
  if (expected === null) {
    return refused('amountTooLarge');
  }
  const minimum = minimumOf(expected, slippageBps);
  if (minimum <= 0n) {
    return refused('amountTooSmall');
  }
  // The spot price is 3 * equity / totalSupply; both sides are multiplied out, so nothing is rounded before the ratio.
  const priceEffectPpm = isPurchase
    ? excessPpm(amount * state.totalSupply, 3n * state.equity * expected)
    : missingPpm(expected * state.totalSupply, 3n * state.equity * amount);
  const fee = amount - afterFee(amount);
  const quote = { route, amount, expected, minimum, fee, spotPrice: spotPrice(state), priceEffectPpm };
  return { quote, refusal: null };
}
