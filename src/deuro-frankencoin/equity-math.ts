/**
 * What the contract Equity (FPS) pays for a purchase and a sale, in the integer arithmetic of `Equity.sol` and
 * `MathUtil.sol` of Frankencoin: the same operations in the same order, so a result equals the contract's to the last
 * digit for the same state. All amounts have 18 decimals.
 */
const ONE = 10n ** 18n;
const CUBIC_ROOT_THRESHOLD = 10n ** 6n;

export const MINIMUM_EQUITY = 1000n * ONE;
/** One FPS: a sale always leaves more than that in the contract. */
export const ONE_SHARE = ONE;
/** The largest supply of FPS a purchase may lead to. */
const MAXIMUM_SUPPLY = 2n ** 96n - 1n;

export interface EquityState {
  /** `equity()` of ZCHF. */
  equity: bigint;
  /** `totalSupply()` of FPS. */
  totalSupply: bigint;
}

const mulD18 = (a: bigint, b: bigint): bigint => (a * b) / ONE;
const divD18 = (a: bigint, b: bigint): bigint => (a * ONE) / b;
const power3 = (x: bigint): bigint => mulD18(mulD18(x, x), x);

function cubicRoot(v: bigint): bigint {
  let x = v > ONE && v < 10n ** 19n ? (v - ONE) / 3n + ONE : ONE;
  let difference: bigint;
  do {
    const cube = power3(x);
    const next = (x * (cube + 2n * v)) / (2n * cube + v);
    difference = next > x ? next - x : x - next;
    x = next;
  } while (difference > CUBIC_ROOT_THRESHOLD);
  return x;
}

/** What is left of an amount after the fee of 0.3 % of a purchase or a sale. */
export function afterFee(amount: bigint): bigint {
  return (amount * 997n) / 1000n;
}

/** `price()`: ZCHF for one FPS at the current reserve, before any order moves it. */
export function spotPrice({ equity, totalSupply }: EquityState): bigint {
  return equity === 0n || totalSupply === 0n ? ONE : (3n * equity * ONE) / totalSupply;
}

/** `calculateShares()`: the FPS for this much ZCHF; null where `invest` refuses, the supply never exceeds `uint96`. */
export function sharesFor({ equity, totalSupply }: EquityState, investment: bigint): bigint | null {
  if (equity < MINIMUM_EQUITY || totalSupply === 0n) {
    return 1000n * ONE;
  }
  const newSupply = mulD18(totalSupply, cubicRoot(divD18(equity + afterFee(investment), equity)));
  return newSupply > MAXIMUM_SUPPLY ? null : newSupply - totalSupply;
}

/** `calculateProceeds()`: the ZCHF for this many FPS; null where the contract refuses, one FPS always stays. */
export function proceedsFor({ equity, totalSupply }: EquityState, shares: bigint): bigint | null {
  if (shares + ONE_SHARE >= totalSupply) {
    return null;
  }
  return equity - mulD18(equity, power3(divD18(totalSupply - afterFee(shares), totalSupply)));
}
