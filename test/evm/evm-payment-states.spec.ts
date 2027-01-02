import {
  EvmFollowedVersion,
  EvmPaymentEvent,
  EvmPaymentKind,
  EvmVersion,
  ENDED_IN_BLOCK_SQL,
  LIVE_STATES_SQL,
  MAX_EVM_VERSIONS,
  afterEvent,
  decisiveOf,
  nextStep,
  outcomeOf,
  possibleOf,
  sendEvent,
  settled,
  unsentAnswer,
  waitMs,
} from '../../src/evm/evm-payment-states';

// Every row of the tables in docs/evm-foundation.md, section 9, "States and transitions", after the submit.

/**
 * A version in short: its state, `@` the block it is in, `<` the block that decided its end, `*` for one no node had.
 * So `replaced<9` was replaced at block 9, and `confirmed@7<7` confirmed in block 7. `~` is one whose bytes are on their
 * way to a node for 9 s more.
 */
function versions(...texts: string[]): EvmFollowedVersion[] {
  return texts.map((text, at) => {
    const [, status, unsent, height, ended, sending] = /^([a-z]+)(\*?)(?:@(\d+))?(?:<(\d+))?(~?)$/.exec(text);
    return {
      id: String(at),
      version: at,
      status: status as EvmFollowedVersion['status'],
      sent: status !== 'queued' && unsent === '',
      height: height === undefined ? null : Number(height),
      endedHeight: ended === undefined ? null : Number(ended),
      sends: status === 'queued' && sending === '' ? 0 : 1,
      sendingMs: sending === '' ? 0 : 9_000,
    };
  });
}

const text = ({ status, height, endedHeight, sent }: EvmFollowedVersion): string =>
  [
    status,
    status === 'queued' || status === 'rejected' || sent ? '' : '*',
    height === null ? '' : `@${height}`,
    endedHeight === null ? '' : `<${endedHeight}`,
  ].join('');

describe('the transitions of a payment', () => {
  const sent: EvmPaymentEvent = { type: 'sent', id: '0' };
  const seen: EvmPaymentEvent = { type: 'seen', id: '0' };
  const refused: EvmPaymentEvent = { type: 'refused', id: '0' };
  const mined: EvmPaymentEvent = { type: 'mined', id: '0', height: 7 };
  const confirmed: EvmPaymentEvent = { type: 'ended', id: '0', height: 7, status: 'confirmed' };
  const reverted: EvmPaymentEvent = { ...confirmed, status: 'reverted' };
  const overtaken: EvmPaymentEvent = { type: 'overtaken', height: 9 };
  const reorg = (forkHeight: number): EvmPaymentEvent => ({ type: 'reorganised', forkHeight });

  it.each<[string, string[], EvmPaymentEvent, string[]]>([
    ['a node took it', ['queued'], sent, ['broadcast']],
    ['a node took the cancellation', ['broadcast', 'queued'], { ...sent, id: '1' }, ['broadcast', 'broadcast']],
    ['a node took it after its block was found', ['broadcast@7'], sent, ['broadcast@7']],
    ['a node took it after it was replaced', ['replaced<9'], sent, ['replaced<9']],
    ['a node shows it although no answer came', ['queued~'], seen, ['broadcast']],
    ['a node shows the payment beside a queued one', ['queued~', 'queued'], seen, ['broadcast', 'queued']],
    ['a node shows it after its block was found', ['broadcast@7'], seen, ['broadcast@7']],
    ['a node shows it after it was refused or ended', ['replaced<9'], seen, ['replaced<9']],
    ['refused', ['queued'], refused, ['rejected']],
    ['the speed-up refused', ['broadcast', 'queued'], { ...refused, id: '1' }, ['broadcast', 'rejected']],
    [
      'the cancellation refused, the payment mined',
      ['broadcast@7', 'queued'],
      { ...refused, id: '1' },
      ['broadcast@7', 'rejected'],
    ],
    ['refused after its block was found', ['broadcast@7'], refused, ['broadcast@7']],
    ['mined', ['broadcast'], mined, ['broadcast@7']],
    ['mined while nobody knew that a node had it', ['queued'], mined, ['broadcast@7']],
    ['mined beside a cancellation', ['broadcast', 'broadcast'], mined, ['broadcast@7', 'broadcast']],
    ['mined beside a queued cancellation', ['broadcast', 'queued'], mined, ['broadcast@7', 'queued']],
    ['mined although it was given up', ['replaced<9', 'replaced<9'], mined, ['broadcast@7', 'replaced<9']],
    ['mined in another block than the one known', ['broadcast@5'], mined, ['broadcast@7']],
    ['the same block again', ['broadcast@7'], mined, ['broadcast@7']],
    ['a block after the end', ['confirmed@5<5', 'replaced<5'], { ...mined, id: '1' }, ['confirmed@5<5', 'replaced<5']],
    ['confirmed', ['broadcast@7'], confirmed, ['confirmed@7<7']],
    ['confirmed beside a cancellation', ['broadcast@7', 'broadcast'], confirmed, ['confirmed@7<7', 'replaced<7']],
    ['confirmed beside a queued one', ['broadcast@7', 'queued'], confirmed, ['confirmed@7<7', 'replaced*<7']],
    ['confirmed beside one given up', ['broadcast@7', 'replaced<9'], confirmed, ['confirmed@7<7', 'replaced<7']],
    ['a second end', ['confirmed@5<5', 'replaced<5'], { ...confirmed, id: '1' }, ['confirmed@5<5', 'replaced<5']],
    ['reverted', ['broadcast@7', 'broadcast'], reverted, ['reverted@7<7', 'replaced<7']],
    ['the nonce used by another transaction', ['broadcast', 'broadcast'], overtaken, ['replaced<9', 'replaced<9']],
    ['the same before it was sent', ['queued'], overtaken, ['replaced*<9']],
    ['the same, but one is in a block', ['broadcast@7', 'broadcast'], overtaken, ['broadcast@7', 'broadcast']],
    ['a shallow reorg', ['broadcast@7', 'broadcast'], reorg(6), ['broadcast', 'broadcast']],
    ['a shallow reorg beside a queued one', ['broadcast@7', 'queued'], reorg(6), ['broadcast', 'queued']],
    ['a deep reorg', ['replaced<7', 'confirmed@7<7'], reorg(6), ['broadcast', 'broadcast']],
    ['a deep reorg of a reverted one', ['reverted@7<7', 'replaced<7'], reorg(3), ['broadcast', 'broadcast']],
    ['a deep reorg beside one never sent', ['confirmed@7<7', 'replaced*<7'], reorg(6), ['broadcast', 'queued']],
    ['a deep reorg of the other transaction', ['replaced<9', 'replaced*<9'], reorg(8), ['broadcast', 'queued']],
    ['a reorg above its block', ['broadcast@7', 'broadcast'], reorg(7), ['broadcast@7', 'broadcast']],
    ['a reorg above its end', ['confirmed@7<7', 'replaced<7'], reorg(7), ['confirmed@7<7', 'replaced<7']],
  ])('%s', (_name, before, event, after) => {
    const given = versions(...before);
    const result = afterEvent(given, event);
    expect(result.map(text)).toEqual(after);
    // Only what changed is another object, so only that is written and told.
    const isEnded = event.type === 'ended' && after.join() !== before.join();
    expect(result.map((version, at) => version === given[at])).toEqual(
      after.map((one, at) => !isEnded && one === before[at]),
    );
  });

  // The table "The starts of one version" of the document.
  it.each<[number, number, 'accepted' | 'known' | { refused: string }, 'sent' | 'refused']>([
    [1, 1, 'accepted', 'sent'],
    [1, 1, 'known', 'sent'],
    [1, 1, { refused: 'invalid' }, 'refused'],
    [1, 1, { refused: 'nonceTooLow' }, 'sent'],
    // The refusal of the first start comes after the second one was made.
    [1, 2, { refused: 'invalid' }, 'sent'],
    [2, 2, { refused: 'invalid' }, 'sent'],
    [2, 2, 'accepted', 'sent'],
  ])('the answer to start %d of %d, %j, means %s', (number, sends, answer, type) => {
    const given = versions('broadcast', 'queued').map((version) => ({ ...version, sends }));
    expect(sendEvent(given, '1', { number }, answer)).toEqual({ type, id: '1' });
  });

  it('makes a speed-up and a cancellation possible once a node shows a payment without an answer', () => {
    const possible = (all: readonly EvmFollowedVersion[]) =>
      possibleOf(
        all.map((version) => ({ ...version, kind: 'payment' as const })),
        false,
      );
    const queued = versions('queued~');
    const no = { possible: false, reason: 'PaymentNotBroadcast' };
    expect(possible(queued)).toEqual({ speedUp: no, cancel: no });
    expect(possible(afterEvent(queued, seen))).toEqual({ speedUp: { possible: true }, cancel: { possible: true } });
    // The start without an answer can still be on its way, so what replaces the payment goes on waiting for it.
    const [payment] = afterEvent(queued, seen);
    expect(nextStep([payment, { ...versions('broadcast', 'queued')[1] }], '1')).toBe('wait');
  });

  it('is no refusal for a version that is gone', () => {
    expect(sendEvent([], '1', { number: 1 }, { refused: 'invalid' })).toEqual({ type: 'sent', id: '1' });
  });
});

describe('what the broadcaster may do with a version', () => {
  it.each<[string, string[], number, ReturnType<typeof nextStep>]>([
    ['the only one', ['queued'], 0, 'send'],
    ['the only one, dropped', ['broadcast'], 0, 'send'],
    ['the payment once its cancellation is queued', ['broadcast', 'queued'], 0, 'follow'],
    ['the payment once its cancellation is sent', ['broadcast', 'broadcast'], 0, 'follow'],
    ['the cancellation', ['broadcast', 'broadcast'], 1, 'send'],
    ['a cancellation while the payment is in a block', ['broadcast@7', 'queued'], 1, 'follow'],
    ['one that was given up', ['replaced<9'], 0, 'follow'],
    ['one queued while another one ended', ['confirmed@7<7', 'queued'], 1, 'settle'],
    ['one that ended itself', ['confirmed@7<7', 'replaced<7'], 0, 'follow'],
    ['one that is gone', [], 0, 'follow'],
    ['the cancellation while the payment is on its way to a node', ['broadcast~', 'queued'], 1, 'wait'],
    ['the payment then, whose cancellation is queued', ['broadcast~', 'queued'], 0, 'follow'],
    ['the only one while an earlier start of it is on its way', ['queued~'], 0, 'send'],
    ['the cancellation then, once the payment is in a block', ['broadcast@7~', 'queued'], 1, 'follow'],
    ['the cancellation then, once the payment has ended', ['confirmed@7<7~', 'queued'], 1, 'settle'],
  ])('%s', (_name, all, id, step) => {
    expect(nextStep(versions(...all), String(id))).toBe(step);
  });

  it('waits exactly as long as another version can be on its way, and never for itself', () => {
    const all = versions('broadcast~', 'queued~');
    all[1].sendingMs = 20_000;
    expect([waitMs(all, '0'), waitMs(all, '1'), waitMs(versions('queued~'), '0')]).toEqual([20_000, 9_000, 0]);
  });

  it('ends the one that came late with the end of the other, and nothing without an end', () => {
    expect(settled(versions('reverted@7<7', 'queued')).map(text)).toEqual(['reverted@7<7', 'replaced*<7']);
    const open = versions('broadcast', 'queued');
    expect(settled(open)).toBe(open);
  });
});

describe('what the customer is answered', () => {
  const answered = (kinds: EvmPaymentKind[], ...texts: string[]): EvmVersion[] =>
    versions(...texts).map(({ version, status, height }, at) => ({ version, status, height, kind: kinds[at] }));
  const no = (reason: string) => ({ possible: false, reason });
  const yes = { possible: true };

  const PAID: EvmPaymentKind[] = ['payment'];
  const SPED_UP: EvmPaymentKind[] = ['payment', 'speedUp'];
  const CANCELLED: EvmPaymentKind[] = ['payment', 'cancel'];

  /**
   * The rows of the first table "The states of a payment" of the document by their numbers: the versions, `speedUp` and
   * `cancel`, and what a speed-up and a cancellation that were not sent are answered. Rows 1 and 2, which have no
   * version that counts, follow below, and so does 7. 10 and 15 are answered as the rows their versions are in then.
   */
  it.each<[string, EvmPaymentKind[], string[], object, object, string, string]>([
    ['3, queued', PAID, ['queued'], no('PaymentNotBroadcast'), no('PaymentNotBroadcast'), 'inProgress', 'inProgress'],
    ['4, on its way', PAID, ['broadcast'], yes, yes, 'inProgress', 'inProgress'],
    [
      '6, on its way with a version missing',
      [...PAID, ...SPED_UP],
      ['broadcast', 'gap', 'broadcast'],
      no('SpeedUpNotPossible'),
      no('PaymentNotCancellable'),
      'inProgress',
      'inProgress',
    ],
    ['5, being cancelled', CANCELLED, ['broadcast', 'broadcast'], no('CancelPending'), yes, 'inProgress', 'inProgress'],
    [
      '14, overtaken',
      SPED_UP,
      ['replaced<9', 'replaced<9'],
      no('SpeedUpNotPossible'),
      no('PaymentNotCancellable'),
      'overtaken',
      'overtaken',
    ],
    ...(
      [
        ['8, in a block', PAID, ['broadcast@7'], 'PaymentInBlock', 'PaymentInBlock'],
        ['8, in a block, sped up', SPED_UP, ['broadcast', 'broadcast@7'], 'PaymentInBlock', 'PaymentInBlock'],
        [
          '8, in a block before its cancellation',
          CANCELLED,
          ['broadcast@7', 'broadcast'],
          'PaymentInBlock',
          'PaymentInBlock',
        ],
        [
          '9, cancelled in a block',
          CANCELLED,
          ['broadcast', 'broadcast@7'],
          'CancellationInBlock',
          'CancellationInBlock',
        ],
        ['11, confirmed', PAID, ['confirmed@7<7'], 'PaymentAlreadyConfirmed', 'PaymentConfirmed'],
        [
          '11, confirmed, sped up',
          SPED_UP,
          ['replaced<7', 'confirmed@7<7'],
          'PaymentAlreadyConfirmed',
          'PaymentConfirmed',
        ],
        ['12, reverted', PAID, ['reverted@7<7'], 'PaymentReverted', 'PaymentReverted'],
        ['12, reverted, sped up', SPED_UP, ['replaced<7', 'reverted@7<7'], 'PaymentReverted', 'PaymentReverted'],
        [
          '12, reverted beside one still queued',
          CANCELLED,
          ['reverted@7<7', 'queued'],
          'PaymentReverted',
          'PaymentReverted',
        ],
        ['13, cancelled', CANCELLED, ['replaced<7', 'confirmed@7<7'], 'PaymentCancelled', 'PaymentCancelled'],
        [
          '13, cancelled by one that reverted',
          CANCELLED,
          ['replaced<7', 'reverted@7<7'],
          'PaymentCancelled',
          'PaymentCancelled',
        ],
      ] as [string, EvmPaymentKind[], string[], string, string][]
    ).map(
      ([name, kinds, all, speedUp, cancel]) =>
        [name, kinds, all, no(speedUp), no(cancel), speedUp, cancel] as [
          string,
          EvmPaymentKind[],
          string[],
          object,
          object,
          string,
          string,
        ],
    ),
  ])('in row %s (%j, %j)', (_name, kinds, all, speedUp, cancel, unsentSpeedUp, unsentCancel) => {
    // A `gap` is a version that was refused, so it is not among those that count.
    const given = answered(kinds, ...all.map((one) => (one === 'gap' ? 'rejected' : one))).filter(
      ({ status }) => status !== 'rejected',
    );
    for (const isRejected of [true, false]) {
      expect(possibleOf(given, isRejected)).toEqual({ speedUp, cancel });
    }
    expect([unsentAnswer('speedUp', given), unsentAnswer('cancel', given)]).toEqual([unsentSpeedUp, unsentCancel]);
  });

  /** Row 7: the chain counts the nonce as used, and nothing proves by what. */
  it.each<[string, EvmPaymentKind[], string[]]>([
    ['a queued one', PAID, ['queued']],
    ['a sent one', PAID, ['broadcast']],
    ['one being cancelled', CANCELLED, ['broadcast', 'queued']],
  ])('says of %s that it is being checked while nobody knows what used its nonce', (_name, kinds, all) => {
    const open = answered(kinds, ...all);
    const checked = open.map((version) => ({ ...version, nonceUsed: true }));
    const being = no('PaymentBeingChecked');
    expect(possibleOf(checked, false)).toEqual({ speedUp: being, cancel: being });
    for (const kind of ['payment', 'speedUp', 'cancel'] as const) {
      expect(unsentAnswer(kind, checked)).toBe('PaymentBeingChecked');
    }
    // A block that is proven says more, and so does the end.
    const [first, ...rest] = checked;
    expect(outcomeOf([{ ...first, status: 'broadcast', height: 7 }, ...rest])).toMatchObject({ state: 'inBlock' });
    expect(outcomeOf([{ ...first, status: 'confirmed', height: 7 }, ...rest])).toMatchObject({ state: 'ended' });
    expect(outcomeOf(checked.map((version) => ({ ...version, status: 'replaced' as const })))).toEqual({
      state: 'overtaken',
    });
  });

  /** Rows 10 and 15: after a reorg the payment is answered as one that is on its way, whatever it was before. */
  it.each<[string, EvmPaymentKind[], string[], number, string[], object, object]>([
    ['10, a shallow reorg', SPED_UP, ['broadcast', 'broadcast@7'], 6, ['broadcast', 'broadcast'], yes, yes],
    [
      '10, a shallow reorg of a cancellation',
      CANCELLED,
      ['broadcast', 'broadcast@7'],
      6,
      ['broadcast', 'broadcast'],
      no('CancelPending'),
      yes,
    ],
    ['15, a deep reorg of a confirmed one', PAID, ['confirmed@7<7'], 6, ['broadcast'], yes, yes],
    [
      '15, a deep reorg of a reverted one',
      SPED_UP,
      ['replaced<7', 'reverted@7<7'],
      6,
      ['broadcast', 'broadcast'],
      yes,
      yes,
    ],
    [
      '15, a deep reorg of a cancelled one',
      CANCELLED,
      ['replaced<7', 'confirmed@7<7'],
      6,
      ['broadcast', 'broadcast'],
      no('CancelPending'),
      yes,
    ],
    ['15, a deep reorg of an overtaken one', PAID, ['replaced<9'], 8, ['broadcast'], yes, yes],
  ])('in row %s, by the versions that are open again', (_name, kinds, before, forkHeight, after, speedUp, cancel) => {
    const now = afterEvent(versions(...before), { type: 'reorganised', forkHeight });
    expect(now.map(text)).toEqual(after);
    const open = now.map((version, at) => ({ ...version, kind: kinds[at] }));
    expect(possibleOf(open, false)).toEqual({ speedUp, cancel });
    for (const kind of ['speedUp', 'cancel'] as const) {
      expect(unsentAnswer(kind, open)).toBe('inProgress');
    }
  });

  it('says that nothing was sent only when no other version counts', () => {
    for (const kind of ['payment', 'speedUp', 'cancel'] as const) {
      expect(unsentAnswer(kind, [])).toBe('nothingSent');
      for (const status of ['queued', 'broadcast', 'confirmed@7<7', 'reverted@7<7', 'replaced<9']) {
        expect(unsentAnswer(kind, answered(PAID, status))).not.toBe('nothingSent');
      }
    }
    expect(unsentAnswer('payment', answered(PAID, 'replaced<9'))).toBe('overtaken');
    expect(possibleOf([], true)).toEqual({ speedUp: no('SpeedUpNotPossible'), cancel: no('PaymentNotCancellable') });
    expect(possibleOf([], false)).toEqual({ speedUp: no('PaymentNotBroadcast'), cancel: no('PaymentNotBroadcast') });
  });

  it('goes by the payment that sent the very same transaction before its own versions (16)', () => {
    const own = answered(PAID, 'broadcast');
    const same = answered(PAID, 'confirmed@7<7');
    expect(decisiveOf({ versions: [], same })).toBe(same);
    expect(decisiveOf({ versions: own, same })).toBe(same);
    expect(decisiveOf({ versions: own, same: [] })).toBe(own);
  });

  it('knows the kind, the depth and the result of the version that won', () => {
    const outcome = (kinds: EvmPaymentKind[], ...texts: string[]) => outcomeOf(answered(kinds, ...texts));
    expect(outcome(CANCELLED, 'broadcast@7', 'queued')).toEqual({ state: 'inBlock', isCancel: false });
    expect(outcome(CANCELLED, 'replaced<7', 'confirmed@7<7')).toEqual({
      state: 'ended',
      isCancel: true,
      result: 'confirmed',
    });
    expect(outcome(SPED_UP, 'replaced<7', 'reverted@7<7')).toEqual({
      state: 'ended',
      isCancel: false,
      result: 'reverted',
    });
  });

  it('allows no version above the last one', () => {
    const all = Array.from({ length: MAX_EVM_VERSIONS }, () => 'broadcast');
    const kinds = all.map((): EvmPaymentKind => 'speedUp');
    expect(possibleOf(answered(kinds, ...all), false).speedUp).toEqual(no('SpeedUpNotPossible'));
  });

  it('gives the statements the same sets of states', () => {
    expect([LIVE_STATES_SQL, ENDED_IN_BLOCK_SQL]).toEqual([`'queued', 'broadcast'`, `'confirmed', 'reverted'`]);
  });
});
