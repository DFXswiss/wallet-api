import { FlowView, StepFacts, StepTransactionState, flowView } from '../../src/deuro-frankencoin/transaction-flow';

type Transactions = StepTransactionState[];

const approve = (transactions: Transactions, allowanceCovers: boolean): StepFacts => ({
  kind: 'approve',
  transactions,
  allowanceCovers,
});
const wrap = (transactions: Transactions): StepFacts => ({ kind: 'wrap', transactions, lockedUntil: null });

const facts = (approval: Transactions, allowanceCovers: boolean, call: Transactions = []): StepFacts[] => [
  approve(approval, allowanceCovers),
  wrap(call),
];

// `[state, current step, each step: state and last failure]`
const summary = (view: FlowView) => [
  view.state,
  view.currentStep,
  ...view.steps.map((step) => (step.lastFailure ? `${step.state} (${step.lastFailure})` : step.state)),
];

describe('the flow of an approval and a call', () => {
  it.each<[string, StepFacts[], (string | null)[]]>([
    ['starts with the approval', facts([], false), ['actionRequired', 'approve', 'ready', 'waiting']],
    ['skips an approval given before', facts([], true), ['actionRequired', 'wrap', 'done', 'ready']],
    ['waits for the approval', facts(['submitted'], false), ['submitted', 'approve', 'submitted', 'waiting']],
    ['goes on after the approval', facts(['confirmed'], true), ['actionRequired', 'wrap', 'done', 'ready']],
    ['waits for the call', facts(['confirmed'], true, ['submitted']), ['submitted', 'wrap', 'done', 'submitted']],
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
      ['actionRequired', 'wrap', 'done', 'ready (reverted)'],
    ],
    [
      'asks for a new approval when the allowance was used up elsewhere',
      facts(['confirmed'], false, ['reverted']),
      ['actionRequired', 'approve', 'ready', 'waiting (reverted)'],
    ],
    [
      'keeps the submitted call while its allowance is used up in the stored state',
      facts(['confirmed'], false, ['submitted']),
      ['submitted', 'wrap', 'done', 'submitted'],
    ],
    [
      'shows an approval that a reorg set back',
      facts(['submitted'], false, ['submitted']),
      ['submitted', 'approve', 'submitted', 'submitted'],
    ],
    [
      'never offers a call twice while an older transaction is open',
      facts(['confirmed'], true, ['submitted', 'notSent']),
      ['submitted', 'wrap', 'done', 'submitted'],
    ],
    [
      'is completed when an older transaction of the call confirms',
      facts(['confirmed'], false, ['confirmed', 'notSent']),
      ['completed', null, 'done', 'done'],
    ],
  ])('%s', (_case, given, expected) => {
    expect(summary(flowView(given))).toEqual(expected);
  });

  it('has to have the call right after the approval', () => {
    expect(() => flowView([approve([], true)])).toThrow('An approval needs the call it is for');
    expect(() => flowView([approve([], true), ...facts([], true)])).toThrow('An approval needs the call it is for');
  });
});

describe('the flow of a single call', () => {
  it.each<[Transactions, (string | null)[]]>([
    [[], ['actionRequired', 'wrap', 'ready']],
    [['submitted'], ['submitted', 'wrap', 'submitted']],
    [['reverted'], ['actionRequired', 'wrap', 'ready (reverted)']],
    [['confirmed'], ['completed', null, 'done']],
  ])('%j', (transactions, expected) => {
    expect(summary(flowView([wrap(transactions)]))).toEqual(expected);
  });
});

describe('the sale of WFPS, whose second call has to wait', () => {
  const sale = (unwrap: Transactions, redeem: Transactions, lockedUntil: number | null) =>
    flowView([
      { kind: 'unwrap', transactions: unwrap, lockedUntil: null },
      { kind: 'redeem', transactions: redeem, lockedUntil },
    ]);

  it('does not offer the second call before the first is confirmed', () => {
    expect(summary(sale([], [], null))).toEqual(['actionRequired', 'unwrap', 'ready', 'waiting']);
    expect(summary(sale(['submitted'], [], null))).toEqual(['submitted', 'unwrap', 'submitted', 'waiting']);
  });

  it('says from when the second call is possible', () => {
    const view = sale(['confirmed'], [], 1_805_337_667);
    expect(summary(view)).toEqual(['locked', 'redeem', 'done', 'locked']);
    expect(view.steps.map((step) => step.lockedUntil)).toEqual([null, 1_805_337_667]);
  });

  it('goes on once the contract allows it, and is locked again when a sale failed for that reason', () => {
    const view = sale(['confirmed'], [], null);
    expect(summary(view)).toEqual(['actionRequired', 'redeem', 'done', 'ready']);
    expect(view.steps[1].lockedUntil).toBeNull();
    expect(summary(sale(['confirmed'], ['reverted'], 5))).toEqual(['locked', 'redeem', 'done', 'locked (reverted)']);
  });

  it('is done by the confirmed sale, although the rest of the FPS is locked', () => {
    const view = sale(['confirmed'], ['confirmed'], 5);
    expect(summary(view)).toEqual(['completed', null, 'done', 'done']);
    expect(view.steps[1].lockedUntil).toBeNull();
  });
});

describe('reinvesting interest that is set aside', () => {
  const reinvest = (claim: Transactions, approval: Transactions, allowanceCovers: boolean, save: Transactions) =>
    summary(
      flowView([
        { kind: 'claim', transactions: claim, lockedUntil: null },
        approve(approval, allowanceCovers),
        { kind: 'save', transactions: save, lockedUntil: null },
      ]),
    );

  it('asks for the approval only after the claim, also with an allowance left over', () => {
    expect(reinvest([], [], true, [])).toEqual(['actionRequired', 'claim', 'ready', 'waiting', 'waiting']);
    expect(reinvest(['confirmed'], [], false, [])).toEqual(['actionRequired', 'approve', 'done', 'ready', 'waiting']);
  });

  it('goes through its three steps', () => {
    expect(reinvest(['confirmed'], ['confirmed'], true, [])).toEqual([
      'actionRequired',
      'save',
      'done',
      'done',
      'ready',
    ]);
    expect(reinvest(['confirmed'], ['confirmed'], false, ['confirmed'])).toEqual([
      'completed',
      null,
      'done',
      'done',
      'done',
    ]);
  });
});
