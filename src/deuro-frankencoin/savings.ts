/** `v2` is the former savings contract, `v3` the current one (`contracts.ts`). */
export type SavingsVersion = 'v2' | 'v3';

export type SavingsAction = 'deposit' | 'withdraw' | 'collect' | 'reinvest';

/** What can be done where: the former contract only pays out. */
export const SAVINGS_ACTIONS: Readonly<Record<SavingsVersion, readonly SavingsAction[]>> = {
  v2: ['withdraw', 'collect'],
  v3: ['deposit', 'withdraw', 'collect', 'reinvest'],
};

const PPM = 1_000_000n;
const SECONDS_PER_YEAR = 365n * 24n * 60n * 60n;

/** `savings(address)`: the amount saved and the ticks up to which its interest is settled. */
export interface SavingsAccount {
  saved: bigint;
  ticks: bigint;
}

export interface AccruedInterest {
  /** What the contract pays at this state, as `accruedInterest()` answers it. */
  interest: bigint;
  /** The part the equity of dEURO does not cover; it is lost when the interest is settled. */
  uncovered: bigint;
}

/**
 * The interest since the last settlement, in the integer arithmetic of `calculateInterest` of the savings contract: it
 * is simple, and never more than the equity of dEURO. `currentTicks` and `equity` are from the same block as the account.
 */
export function accruedInterest(account: SavingsAccount, currentTicks: bigint, equity: bigint): AccruedInterest {
  if (currentTicks <= account.ticks || account.ticks === 0n) {
    return { interest: 0n, uncovered: 0n };
  }
  const earned = ((currentTicks - account.ticks) * account.saved) / PPM / SECONDS_PER_YEAR;
  return earned > equity ? { interest: equity, uncovered: earned - equity } : { interest: earned, uncovered: 0n };
}

export interface RateState {
  /** `currentRatePPM()`: the yearly rate in millionths. */
  currentRatePpm: number;
  nextRatePpm: number;
  /** `nextChange()`: from when the next rate may be applied, in seconds since 1970. */
  nextChange: number;
  /** Whether a simulated `applyChange()` failed although it is due; the former contract refuses it that way. */
  applyChangeFails: boolean;
  /** The time of the block, in seconds since 1970. */
  readAt: number;
}

export interface PendingRateChange {
  ratePpm: number;
  from: number;
  /** `announced`: not before `from`; `due`: anybody can apply it now; `blocked`: due, but the contract refuses it. */
  state: 'announced' | 'due' | 'blocked';
}

/**
 * The time a stored rate is judged at, in seconds since 1970: that of the request, so a change that came due since the
 * state was read counts; never before the block of the state, whose clock may be ahead.
 */
export function judgedAt(rate: RateState, now: number): number {
  return Math.max(rate.readAt, Math.floor(now / 1000));
}

/** The change of the rate that is proposed and not applied yet, as it stands at `at` (`judgedAt`), or null. */
export function pendingRateChange(rate: RateState, at: number): PendingRateChange | null {
  if (rate.nextRatePpm === rate.currentRatePpm) {
    return null;
  }
  const isDue = at >= rate.nextChange;
  const state = !isDue ? 'announced' : rate.applyChangeFails ? 'blocked' : 'due';
  return { ratePpm: rate.nextRatePpm, from: rate.nextChange, state };
}

/**
 * Whether the contract takes deposits at `at` (`judgedAt`): it refuses them at a rate of zero and once a change to zero
 * is due.
 */
export function takesDeposits(version: SavingsVersion, rate: RateState, at: number): boolean {
  if (!SAVINGS_ACTIONS[version].includes('deposit') || rate.currentRatePpm === 0) {
    return false;
  }
  return rate.nextRatePpm !== 0 || rate.nextChange > at;
}
