import { allowedCall } from './allow-list';
import { AbiValue, ContractCall, ContractFunction, encodeCall, exactApproval, normalizeAddress } from './calldata';
import { CALLS, CONTRACTS } from './contracts';
import { ExchangeRoute } from './exchange-quote';
import { SAVINGS_ACTIONS, SavingsAction, SavingsVersion } from './savings';
import { FlowCallKind, FlowStepKind } from './transaction-flow';

export interface StepArguments {
  /** The signing address. */
  self: string;
  /** The amount of the step; not used by the steps `refresh` and `claim`. */
  amount?: bigint;
  /** The least result the contract accepts; for the steps `invest` and `redeem`. */
  minimum?: bigint;
}

export interface FlowStep {
  kind: FlowStepKind;
  /** The contract call of the step; throws when it is not on the allow list, for example without a minimum. */
  prepare(args: StepArguments): ContractCall;
}

interface Contract {
  address: string;
}

const step = (
  kind: FlowCallKind,
  contract: Contract,
  fn: ContractFunction,
  values: (args: StepArguments) => AbiValue[],
): FlowStep => ({
  kind,
  prepare: (args) =>
    allowedCall({ to: normalizeAddress(contract.address), data: encodeCall(fn, values(args)) }, args.self),
});

const approve = (token: Contract, spender: Contract): FlowStep => ({
  kind: 'approve',
  prepare: ({ self, amount }) => allowedCall(exactApproval(token.address, spender.address, amount), self),
});

const { zchf, fps, wfps, deuro, savingsV2, savingsV3 } = CONTRACTS;

const redeem = step('redeem', fps, CALLS.redeemExpected, ({ self, amount, minimum }) => [self, amount, minimum]);
const unwrap = step('unwrap', wfps, CALLS.unwrap, ({ amount }) => [amount]);

/**
 * The steps of each exchange, for the same amount in every step. ZCHF lets Equity take the tokens without an approval;
 * only one that is left over and too small makes a new one necessary, which the stored allowance shows. A sale of WFPS
 * unwraps and then sells the FPS with a minimum, once the holding time of the address allows it: the contract's own
 * `unwrapAndSell` enforces no minimum.
 */
export const EXCHANGE_STEPS: Readonly<Record<ExchangeRoute, readonly FlowStep[]>> = {
  zchfToFps: [approve(zchf, fps), step('invest', fps, CALLS.invest, ({ amount, minimum }) => [amount, minimum])],
  fpsToZchf: [redeem],
  fpsToWfps: [approve(fps, wfps), step('wrap', wfps, CALLS.wrap, ({ amount }) => [amount])],
  wfpsToFps: [unwrap],
  wfpsToZchf: [unwrap, redeem],
};

/** The amount that withdraws everything: the contract pays what is there, with the interest settled by then. */
export const WITHDRAW_ALL = (1n << 192n) - 1n;

const deposit: readonly FlowStep[] = [
  approve(deuro, savingsV3),
  step('save', savingsV3, CALLS.save, ({ amount }) => [amount]),
];
const claim = step('claim', savingsV3, CALLS.claimInterest, ({ self }) => [self]);
const refresh = step('refresh', savingsV3, CALLS.refreshMyBalance, () => []);
const withdraw: Readonly<Record<SavingsVersion, FlowStep>> = {
  v2: step('withdraw', savingsV2, CALLS.withdraw, ({ self, amount }) => [self, amount]),
  v3: step('withdraw', savingsV3, CALLS.withdraw, ({ self, amount }) => [self, amount]),
};

export interface SavingsPosition {
  version: SavingsVersion;
  /** `nonCompounding()`: settled interest is set aside instead of added to the savings. False for the former contract. */
  nonCompounding: boolean;
  /** `accruedInterest()`: not settled yet. */
  accrued: bigint;
  /** `claimableInterest()`: set aside. Zero for the former contract. */
  claimable: bigint;
}

/**
 * The steps of an action on a savings position; none when there is no interest to collect or reinvest. Throws for an
 * action the contract is not offered for.
 *
 * - collect: interest that is added to the savings is withdrawn with the amount `accrued`; interest set aside is claimed.
 * - reinvest: `refreshMyBalance` adds the interest to the savings; interest that is set aside is claimed into the wallet
 *   and saved from there, the steps `approve` and `save` with the amount the claim paid.
 */
export function savingsSteps(action: SavingsAction, position: SavingsPosition): readonly FlowStep[] {
  const { version, nonCompounding, accrued, claimable } = position;
  if (!SAVINGS_ACTIONS[version].includes(action)) {
    throw new Error(`The savings contract ${version} has no ${action}`);
  }
  if (action === 'deposit') {
    return deposit;
  }
  if (action === 'withdraw') {
    return [withdraw[version]];
  }
  if (nonCompounding) {
    const steps = action === 'collect' ? [claim] : [claim, ...deposit];
    return accrued + claimable > 0n ? steps : [];
  }
  if (action === 'collect') {
    return [...(accrued > 0n ? [withdraw[version]] : []), ...(claimable > 0n ? [claim] : [])];
  }
  return accrued > 0n ? [refresh] : [];
}
