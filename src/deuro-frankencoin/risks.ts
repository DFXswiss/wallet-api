import { ExchangeRoute } from './exchange-quote';
import { FlowStep } from './flow-steps';
import { SavingsAction } from './savings';

/**
 * The risks an answer names before the user confirms: stable codes, whose plain words the client shows. None of them
 * says anything about a yield.
 */
export const RISKS = [
  /** The contract keeps 0.3 % of every purchase and sale. */
  'exchangeFee',
  /** The price moves with the reserve and the order; below the minimum nothing is exchanged, the network fee is paid. */
  'priceMoves',
  /** FPS can be sold only after 90 days of holding on average, and receiving more extends the wait. */
  'holdingTime',
  /** Other holders with enough votes can restart the wait. */
  'holdingTimeReset',
  /** Losses of the Frankencoin system reduce the value of FPS. */
  'systemLosses',
  /** The savings rate can change. */
  'rateChanges',
  /** Interest is paid only while the equity of dEURO covers it; what it does not cover is lost. */
  'interestNotCovered',
  /** Interest is withdrawn as a fixed amount; if less interest is left by then, the rest is taken from the savings. */
  'fixedWithdrawal',
  /** Smart contracts, without a deposit guarantee. */
  'smartContract',
] as const;

export type Risk = (typeof RISKS)[number];

export const EXCHANGE_RISKS: Readonly<Record<ExchangeRoute, readonly Risk[]>> = {
  zchfToFps: ['exchangeFee', 'priceMoves', 'holdingTime', 'holdingTimeReset', 'systemLosses', 'smartContract'],
  fpsToZchf: ['exchangeFee', 'priceMoves', 'smartContract'],
  fpsToWfps: ['systemLosses', 'smartContract'],
  wfpsToFps: ['holdingTime', 'holdingTimeReset', 'systemLosses', 'smartContract'],
  wfpsToZchf: ['exchangeFee', 'priceMoves', 'holdingTime', 'holdingTimeReset', 'systemLosses', 'smartContract'],
};

const SAVINGS_RISKS: Readonly<Record<SavingsAction, readonly Risk[]>> = {
  deposit: ['rateChanges', 'interestNotCovered', 'smartContract'],
  withdraw: ['interestNotCovered'],
  collect: ['interestNotCovered'],
  reinvest: ['rateChanges', 'interestNotCovered', 'smartContract'],
};

/** The risks of a savings action with these steps (`savingsSteps`). */
export function savingsRisks(action: SavingsAction, steps: readonly FlowStep[]): readonly Risk[] {
  const risks = SAVINGS_RISKS[action];
  return steps.some((step) => step.kind === 'collect') ? [...risks, 'fixedWithdrawal'] : risks;
}
