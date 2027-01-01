import { AllowedCallName, ConfirmedCall, checkCall, prepareCall } from './allow-list';
import { ContractCall, maxOf } from './calldata';
import { ExchangeQuote, ExchangeRoute } from './exchange-quote';
import { RateState, SAVINGS_ACTIONS, SavingsAction, SavingsVersion, takesDeposits } from './savings';
import { FlowStepKind } from './transaction-flow';

export interface FlowStep {
  kind: FlowStepKind;
  /** Its contract call, by its name in the allow list. */
  call: AllowedCallName;
}

const redeem: FlowStep = { kind: 'redeem', call: 'redeem' };
const unwrap: FlowStep = { kind: 'unwrap', call: 'unwrap' };

/**
 * The steps of each exchange, for the same amount in every step. ZCHF lets Equity take the tokens without an approval;
 * only one that is left over and too small makes a new one necessary, which the stored allowance shows. A sale of WFPS
 * unwraps and then sells the FPS with a minimum, once the holding time of the address allows it: the contract's own
 * `unwrapAndSell` enforces no minimum.
 */
export const EXCHANGE_STEPS: Readonly<Record<ExchangeRoute, readonly FlowStep[]>> = {
  zchfToFps: [
    { kind: 'approve', call: 'approveInvest' },
    { kind: 'invest', call: 'invest' },
  ],
  fpsToZchf: [redeem],
  fpsToWfps: [
    { kind: 'approve', call: 'approveWrap' },
    { kind: 'wrap', call: 'wrap' },
  ],
  wfpsToFps: [unwrap],
  wfpsToZchf: [unwrap, redeem],
};

/** The exchange as the user confirmed it: the quote with its route, amount and minimum, and the signing address. */
export interface ConfirmedExchange {
  self: string;
  quote: ExchangeQuote;
}

function exchangeCall(kind: FlowStepKind, { self, quote }: ConfirmedExchange): [AllowedCallName, ConfirmedCall] {
  const step = EXCHANGE_STEPS[quote.route].find((candidate) => candidate.kind === kind);
  if (!step) {
    throw new Error(`The exchange ${quote.route} has no step ${kind}`);
  }
  return [step.call, { self, amount: quote.amount, minimum: quote.minimum }];
}

/** The call of a step of the confirmed exchange. */
export function prepareExchangeStep(kind: FlowStepKind, confirmed: ConfirmedExchange): ContractCall {
  return prepareCall(...exchangeCall(kind, confirmed));
}

/** Refuses a call that is not this step of the confirmed exchange, also one with a lower minimum or another amount. */
export function checkExchangeStep(call: ContractCall, kind: FlowStepKind, confirmed: ConfirmedExchange): void {
  checkCall(call, ...exchangeCall(kind, confirmed));
}

/** The amount that withdraws everything: the contract pays what is there, with the interest settled by then. */
export const WITHDRAW_ALL = maxOf('uint192');

const deposit: readonly FlowStep[] = [
  { kind: 'approve', call: 'approveSave' },
  { kind: 'save', call: 'save' },
];
const claim: FlowStep = { kind: 'claim', call: 'claim' };
const refresh: FlowStep = { kind: 'refresh', call: 'refresh' };
const WITHDRAW_CALLS = { v2: 'withdrawV2', v3: 'withdrawV3' } as const satisfies Record<SavingsVersion, string>;

export interface SavingsPosition {
  version: SavingsVersion;
  /** `nonCompounding()`: settled interest is set aside instead of added to the savings. False for the former contract. */
  nonCompounding: boolean;
  /** `accruedInterest()`: not settled yet. */
  accrued: bigint;
  /** `claimableInterest()`: set aside, also before the account changed its mode. Zero for the former contract. */
  claimable: bigint;
}

/**
 * The steps of an action on a savings position at the rate of its contract, judged at `at` (`judgedAt`); none when there
 * is no interest to collect or reinvest. Throws for an action the contract is not offered for, and for one that saves an
 * amount while the contract takes no deposits.
 *
 * - withdraw: always possible, whatever is stored about interest.
 * - collect: interest that is added to the savings is withdrawn by the step `collect` with the amount `accrued`;
 *   interest set aside is claimed. Refused for a position of the former contract with interest set aside: it has no
 *   such interest, and a claim would go to the current contract.
 * - reinvest: `refreshMyBalance` adds the interest to the savings, which is no deposit. Interest set aside is claimed
 *   into the wallet and saved from there, the steps `approve` and `save` with the amount the claim paid; the claim
 *   settles the rest as well. It is refused before the claim when the savings could not follow.
 */
export function savingsSteps(
  action: SavingsAction,
  position: SavingsPosition,
  rate: RateState,
  at: number,
): readonly FlowStep[] {
  const { version, nonCompounding, accrued, claimable } = position;
  if (!SAVINGS_ACTIONS[version].includes(action)) {
    throw new Error(`The savings contract ${version} has no ${action}`);
  }
  const claimed = claimable > 0n || (nonCompounding && accrued > 0n);
  const compounded = !nonCompounding && accrued > 0n;
  if ((action === 'deposit' || (action === 'reinvest' && claimed)) && !takesDeposits(version, rate, at)) {
    throw new Error('The savings contract takes no deposits');
  }
  switch (action) {
    case 'deposit':
      return deposit;
    case 'withdraw':
      return [{ kind: 'withdraw', call: WITHDRAW_CALLS[version] }];
    case 'collect': {
      if (version === 'v2' && (nonCompounding || claimable > 0n)) {
        throw new Error('The savings contract v2 sets no interest aside');
      }
      const collect: FlowStep = { kind: 'collect', call: WITHDRAW_CALLS[version] };
      return [...(compounded ? [collect] : []), ...(claimed ? [claim] : [])];
    }
    case 'reinvest':
      return claimed ? [claim, ...deposit] : compounded ? [refresh] : [];
  }
}

/** The calls of each kind of savings step; every other pair of kind and call is no step of savings. */
const SAVINGS_CALLS: Partial<Record<FlowStepKind, readonly AllowedCallName[]>> = {
  approve: ['approveSave'],
  save: ['save'],
  withdraw: Object.values(WITHDRAW_CALLS),
  collect: Object.values(WITHDRAW_CALLS),
  claim: ['claim'],
  refresh: ['refresh'],
};

function refuseMismatch({ kind, call }: FlowStep): void {
  if (!SAVINGS_CALLS[kind]?.includes(call)) {
    throw new Error(`Savings have no step ${kind} with the call ${call}`);
  }
}

/** The amount that withdraws everything is no interest: the step `collect` never has it. */
function refuseCollectingAll(step: FlowStep, confirmed: ConfirmedCall): void {
  if (step.kind === 'collect' && confirmed.amount === WITHDRAW_ALL) {
    throw new Error('Collecting interest must not withdraw everything');
  }
}

/**
 * The call of a step of a savings action; refuses a step whose kind and call do not belong together. `latest` is the position at the newest stored state, for the step `collect`:
 * its amount is fixed, so what is missing in the interest when the contract carries it out is taken from the savings.
 * The step is therefore refused when the confirmed amount is no longer there, and when the account sets its interest
 * aside by now, since then none of it reaches the savings; the user confirms the new state. Both can still change
 * afterwards, which the risk `fixedWithdrawal` says.
 */
export function prepareSavingsStep(step: FlowStep, confirmed: ConfirmedCall, latest?: SavingsPosition): ContractCall {
  refuseMismatch(step);
  if (step.kind === 'collect') {
    refuseCollectingAll(step, confirmed);
    if (!latest || WITHDRAW_CALLS[latest.version] !== step.call) {
      throw new Error('Collecting interest needs the latest position at its contract');
    }
    if (latest.nonCompounding) {
      throw new Error('The interest is set aside by now');
    }
    if (!(latest.accrued >= confirmed.amount)) {
      throw new Error('The interest is less than the confirmed amount');
    }
  }
  return prepareCall(step.call, confirmed);
}

/** Refuses a call that is not this step with the confirmed values, and a step no savings action has. */
export function checkSavingsStep(call: ContractCall, step: FlowStep, confirmed: ConfirmedCall): void {
  refuseMismatch(step);
  refuseCollectingAll(step, confirmed);
  checkCall(call, step.call, confirmed);
}
