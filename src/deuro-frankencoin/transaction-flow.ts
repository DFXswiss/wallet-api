/**
 * The steps of an action that may need several transactions (feature `dEUROFrankencoin`): calls, each with the approval
 * of the exact amount before it where it needs one. The view is computed from stored facts alone, so an interrupted
 * flow stands where its transactions stand and goes on from there, on any device.
 */
export type FlowCallKind =
  | 'invest'
  | 'redeem'
  | 'wrap'
  | 'unwrap'
  | 'save'
  | 'withdraw'
  /** Withdraws interest as a fixed amount: what the interest lacks when it is carried out is taken from the savings. */
  | 'collect'
  | 'refresh'
  | 'claim';

export type FlowStepKind = 'approve' | FlowCallKind;

/**
 * Where one transaction of a step stands: `submitted` until it is final, `confirmed` in a block, `reverted` in a block
 * without an effect (only its fee is spent), `notSent` when it never reached a block and cannot any more.
 */
export type StepTransactionState = 'submitted' | 'confirmed' | 'reverted' | 'notSent';

/**
 * `waiting` for the step before it, `locked` while the contract refuses it for now, `ready` to be prepared and signed,
 * `submitted`, or `done`: confirmed or, for an approval, not needed.
 */
export type FlowStepState = 'waiting' | 'locked' | 'ready' | 'submitted' | 'done';

export interface FlowStepView {
  kind: FlowStepKind;
  state: FlowStepState;
  /** From when a `locked` step is possible, in seconds since 1970; null in every other state. */
  lockedUntil: number | null;
  /** Why the last transaction of a step that is to be done again had no effect; null otherwise. */
  lastFailure: 'reverted' | 'notSent' | null;
}

export interface FlowView {
  /**
   * `actionRequired`: the user has to confirm the current step; `locked`: it becomes possible later; `submitted`: the
   * service waits for the chain.
   */
  state: 'actionRequired' | 'locked' | 'submitted' | 'completed';
  currentStep: FlowStepKind | null;
  steps: FlowStepView[];
}

/**
 * The approval for the call after it. `allowanceCovers`: the stored allowance is at least the amount of that call; it
 * must be read at or after the block of the last confirmed transaction of the flow, else a confirmed approval looks
 * missing.
 */
export interface ApprovalFacts {
  kind: 'approve';
  /** Oldest first. */
  transactions: readonly StepTransactionState[];
  allowanceCovers: boolean;
}

/** `lockedUntil`: from when the contract accepts the call, null for now; read at the same point as an allowance. */
export interface CallFacts {
  kind: FlowCallKind;
  /** Oldest first. */
  transactions: readonly StepTransactionState[];
  lockedUntil: number | null;
}

export type StepFacts = ApprovalFacts | CallFacts;

/**
 * An approval is done by the allowance, not by its transaction: one that was given before needs no transaction, and one
 * that was used up elsewhere is needed again. Once the call is submitted or confirmed its approval counts as done, since
 * the call uses the allowance up; only an approval that is itself back to `submitted` (a reorg) still shows so.
 */
function approvalState(approval: ApprovalFacts, call: StepFacts | undefined, reached: boolean): FlowStepState {
  if (call?.kind === undefined || call.kind === 'approve') {
    throw new Error('An approval needs the call it is for');
  }
  if (call.transactions.includes('confirmed')) {
    return 'done';
  }
  if (approval.transactions.includes('submitted')) {
    return 'submitted';
  }
  if (call.transactions.includes('submitted')) {
    return 'done';
  }
  if (!reached) {
    return 'waiting';
  }
  return approval.allowanceCovers ? 'done' : 'ready';
}

function callState(call: CallFacts, reached: boolean): FlowStepState {
  // One confirmed or open transaction decides, whatever another one did: the call is never offered twice.
  if (call.transactions.includes('confirmed')) {
    return 'done';
  }
  if (call.transactions.includes('submitted')) {
    return 'submitted';
  }
  if (!reached) {
    return 'waiting';
  }
  return call.lockedUntil === null ? 'ready' : 'locked';
}

function failureOf(state: FlowStepState, facts: StepFacts): 'reverted' | 'notSent' | null {
  if (state === 'done' || state === 'submitted') {
    return null;
  }
  const last = facts.transactions.at(-1);
  return last === 'reverted' || last === 'notSent' ? last : null;
}

const FLOW_STATES = { ready: 'actionRequired', locked: 'locked', submitted: 'submitted' } as const;

export function flowView(facts: readonly StepFacts[]): FlowView {
  const steps: FlowStepView[] = [];
  for (const [index, step] of facts.entries()) {
    const reached = steps.every((previous) => previous.state === 'done');
    const state = step.kind === 'approve' ? approvalState(step, facts[index + 1], reached) : callState(step, reached);
    const lockedUntil = state === 'locked' && step.kind !== 'approve' ? step.lockedUntil : null;
    steps.push({ kind: step.kind, state, lockedUntil, lastFailure: failureOf(state, step) });
  }

  // The first step that is not done has every step before it done, so it is never `waiting`.
  const current = steps.find((step) => step.state !== 'done');
  if (!current) {
    return { state: 'completed', currentStep: null, steps };
  }
  return { state: FLOW_STATES[current.state as keyof typeof FLOW_STATES], currentStep: current.kind, steps };
}
