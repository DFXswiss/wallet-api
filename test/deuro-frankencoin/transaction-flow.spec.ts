import { FlowFacts, FlowView, StepTransactionState, flowView } from '../../src/deuro-frankencoin/transaction-flow';

const facts = (
  approve: StepTransactionState[],
  allowanceCovers: boolean,
  call: StepTransactionState[] = [],
): FlowFacts => ({ approval: { transactions: approve, allowanceCovers }, call });

// `[state, current step, approve: state and last failure, call: state and last failure]`
const summary = (view: FlowView) => [
  view.state,
  view.currentStep,
  ...view.steps.map((step) => (step.lastFailure ? `${step.state} (${step.lastFailure})` : step.state)),
];

describe('the flow of an approval and a call', () => {
  it.each<[string, FlowFacts, (string | null)[]]>([
    ['starts with the approval', facts([], false), ['actionRequired', 'approve', 'ready', 'waiting']],
    ['skips an approval given before', facts([], true), ['actionRequired', 'call', 'done', 'ready']],
    ['waits for the approval', facts(['submitted'], false), ['submitted', 'approve', 'submitted', 'waiting']],
    ['goes on after the approval', facts(['confirmed'], true), ['actionRequired', 'call', 'done', 'ready']],
    ['waits for the call', facts(['confirmed'], true, ['submitted']), ['submitted', 'call', 'done', 'submitted']],
    [
      'is completed by the call, which uses the allowance up',
      facts(['confirmed'], false, ['confirmed']),
      ['completed', null, 'done', 'done'],
    ],
    [
      'offers a reverted approval again',
      facts(['reverted'], false),
      ['actionRequired', 'approve', 'ready (reverted)', 'waiting'],
    ],
    [
      'offers an approval that was never sent again',
      facts(['reverted', 'notSent'], false),
      ['actionRequired', 'approve', 'ready (notSent)', 'waiting'],
    ],
    [
      'offers a reverted call again without a new approval',
      facts(['confirmed'], true, ['reverted']),
      ['actionRequired', 'call', 'done', 'ready (reverted)'],
    ],
    [
      'asks for a new approval when the allowance was used up elsewhere',
      facts(['confirmed'], false, ['reverted']),
      ['actionRequired', 'approve', 'ready', 'waiting (reverted)'],
    ],
    [
      'keeps the submitted call while its allowance is used up in the stored state',
      facts(['confirmed'], false, ['submitted']),
      ['submitted', 'call', 'done', 'submitted'],
    ],
    [
      'shows an approval that a reorg set back',
      facts(['submitted'], false, ['submitted']),
      ['submitted', 'approve', 'submitted', 'submitted'],
    ],
    [
      'never offers a call twice while an older transaction is open',
      facts(['confirmed'], true, ['submitted', 'notSent']),
      ['submitted', 'call', 'done', 'submitted'],
    ],
    [
      'is completed when an older transaction of the call confirms',
      facts(['confirmed'], false, ['confirmed', 'notSent']),
      ['completed', null, 'done', 'done'],
    ],
  ])('%s', (_case, given, expected) => {
    expect(summary(flowView(given))).toEqual(expected);
  });

  it.each<[StepTransactionState[], (string | null)[]]>([
    [[], ['actionRequired', 'call', 'ready']],
    [['submitted'], ['submitted', 'call', 'submitted']],
    [['reverted'], ['actionRequired', 'call', 'ready (reverted)']],
    [['confirmed'], ['completed', null, 'done']],
  ])('has only the call when it needs no allowance: %j', (call, expected) => {
    const view = flowView({ approval: null, call });
    expect(view.steps.map((step) => step.kind)).toEqual(['call']);
    expect(summary(view)).toEqual(expected);
  });

  it('names the steps in the order they are signed', () => {
    expect(flowView(facts([], false)).steps.map((step) => step.kind)).toEqual(['approve', 'call']);
  });
});
