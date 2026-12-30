/**
 * The steps of an action that may need two transactions (feature `dEUROFrankencoin`): the approval of the exact amount,
 * then the call itself. The view is computed from stored facts alone, so an interrupted flow stands where its
 * transactions stand and goes on from there, on any device.
 */
export type FlowStepKind = 'approve' | 'call';

/**
 * Where one transaction of a step stands: `submitted` until it is final, `confirmed` in a block, `reverted` in a block
 * without an effect (only its fee is spent), `notSent` when it never reached a block and cannot any more.
 */
export type StepTransactionState = 'submitted' | 'confirmed' | 'reverted' | 'notSent';

/**
 * `waiting` for the step before it, `ready` to be prepared and signed, `submitted`, or `done`: confirmed or, for an
 * approval, not needed.
 */
export type FlowStepState = 'waiting' | 'ready' | 'submitted' | 'done';

export interface FlowStepView {
  kind: FlowStepKind;
  state: FlowStepState;
  /** Why the last transaction of a step that is to be done again had no effect; null otherwise. */
  lastFailure: 'reverted' | 'notSent' | null;
}

export interface FlowView {
  /** `actionRequired`: the user has to confirm the current step; `submitted`: the service waits for the chain. */
  state: 'actionRequired' | 'submitted' | 'completed';
  currentStep: FlowStepKind | null;
  steps: FlowStepView[];
}

export interface FlowFacts {
  /**
   * Null when the call takes no tokens through an allowance. `allowanceCovers`: the stored allowance is at least the
   * amount of the call; it must be read at or after the block of the last confirmed transaction of the flow, else a
   * confirmed approval looks missing.
   */
  approval: { transactions: readonly StepTransactionState[]; allowanceCovers: boolean } | null;
  /** The transactions of the call, oldest first. */
  call: readonly StepTransactionState[];
}

function failureOf(transactions: readonly StepTransactionState[]): 'reverted' | 'notSent' | null {
  const last = transactions.at(-1);
  return last === 'reverted' || last === 'notSent' ? last : null;
}

function stepOf(kind: FlowStepKind, state: FlowStepState, transactions: readonly StepTransactionState[]): FlowStepView {
  return { kind, state, lastFailure: state === 'ready' || state === 'waiting' ? failureOf(transactions) : null };
}

/**
 * An approval is done by the allowance, not by its transaction: one that was given before needs no transaction, and one
 * that was used up elsewhere is needed again. Once the call is submitted or confirmed its approval counts as done, since
 * the call uses the allowance up; only an approval that is itself back to `submitted` (a reorg) still shows so.
 */
function approvalState(
  approval: NonNullable<FlowFacts['approval']>,
  call: readonly StepTransactionState[],
): FlowStepState {
  if (call.includes('confirmed')) {
    return 'done';
  }
  if (approval.transactions.includes('submitted')) {
    return 'submitted';
  }
  return call.includes('submitted') || approval.allowanceCovers ? 'done' : 'ready';
}

function callState(call: readonly StepTransactionState[], approved: boolean): FlowStepState {
  // One confirmed or open transaction decides, whatever another one did: the call is never offered twice.
  if (call.includes('confirmed')) {
    return 'done';
  }
  if (call.includes('submitted')) {
    return 'submitted';
  }
  return approved ? 'ready' : 'waiting';
}

export function flowView({ approval, call }: FlowFacts): FlowView {
  const steps: FlowStepView[] = [];
  if (approval) {
    steps.push(stepOf('approve', approvalState(approval, call), approval.transactions));
  }
  const approved = steps.every((step) => step.state === 'done');
  steps.push(stepOf('call', callState(call, approved), call));

  const current = steps.find((step) => step.state !== 'done');
  if (!current) {
    return { state: 'completed', currentStep: null, steps };
  }
  return {
    state: current.state === 'submitted' ? 'submitted' : 'actionRequired',
    currentStep: current.kind,
    steps,
  };
}
