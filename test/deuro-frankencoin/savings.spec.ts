import {
  RateState,
  accruedInterest,
  judgedAt,
  pendingRateChange,
  takesDeposits,
} from '../../src/deuro-frankencoin/savings';

const ONE = 10n ** 18n;
const YEAR = 31_536_000n;
const READ_AT = 1_798_647_743;

const rate = (changes: Partial<RateState> = {}): RateState => ({
  currentRatePpm: 70_000,
  nextRatePpm: 70_000,
  nextChange: 1_700_000_000,
  applyChangeFails: false,
  readAt: READ_AT,
  ...changes,
});

// The former savings contract at block 26744281.
const V2_RATE = rate({ currentRatePpm: 100_000, nextRatePpm: 0, nextChange: 1_786_415_591, applyChangeFails: true });

describe('the interest of a savings account', () => {
  const account = { saved: 1000n * ONE, ticks: 5n };

  // Ethereum mainnet at block 26744502: savings(), currentTicks() and accruedInterest() of each savings contract for the
  // vault contract dEURO publishes for it (savingsVaultV2, savingsVaultV3), and equity() of dEURO.
  it.each([
    [
      'the former contract',
      { saved: 1000000000000000001n, ticks: 1788133200000n },
      5617419600000n,
      121425875190258752n,
    ],
    [
      'the current contract',
      { saved: 413626773192982862577335n, ticks: 2068623000000n },
      2069651160000n,
      13485366030127386478n,
    ],
  ])('is the answer of %s on Ethereum', (_contract, vault, currentTicks, interest) => {
    expect(accruedInterest(vault, currentTicks, 82144488975368048719314n)).toEqual({ interest, uncovered: 0n });
  });

  it('is simple interest for the ticks since its settlement', () => {
    expect(accruedInterest(account, 5n + 70_000n * YEAR, 1000n * ONE)).toEqual({ interest: 70n * ONE, uncovered: 0n });
    expect(accruedInterest(account, 5n + 2n * 70_000n * YEAR, 1000n * ONE).interest).toBe(140n * ONE);
  });

  it('rounds down like the contract', () => {
    expect(accruedInterest({ saved: 1n, ticks: 5n }, 5n + 70_000n * YEAR, ONE).interest).toBe(0n);
  });

  it('is never more than the equity, and names what that does not cover', () => {
    expect(accruedInterest(account, 5n + 70_000n * YEAR, 30n * ONE)).toEqual({
      interest: 30n * ONE,
      uncovered: 40n * ONE,
    });
  });

  it.each([
    ['settled in this block', { saved: ONE, ticks: 7n }],
    ['never used', { saved: 0n, ticks: 0n }],
  ])('is zero for an account that is %s', (_case, given) => {
    expect(accruedInterest(given, 7n, ONE)).toEqual({ interest: 0n, uncovered: 0n });
  });
});

describe('the time a stored rate is judged at', () => {
  it('is that of the request, never before the block of the state', () => {
    expect(judgedAt(rate(), READ_AT * 1000 + 15_999)).toBe(READ_AT + 15);
    expect(judgedAt(rate(), READ_AT * 1000 - 5_000)).toBe(READ_AT);
  });
});

describe('a change of the savings rate', () => {
  it('is null while the next rate is the current one', () => {
    expect(pendingRateChange(rate(), READ_AT)).toBeNull();
  });

  it.each([
    ['announced', READ_AT + 1, false],
    ['due', READ_AT, false],
    ['blocked', READ_AT, true],
  ])('is %s', (state, nextChange, applyChangeFails) => {
    expect(pendingRateChange(rate({ nextRatePpm: 50_000, nextChange, applyChangeFails }), READ_AT)).toEqual({
      ratePpm: 50_000,
      from: nextChange,
      state,
    });
  });

  it('is due once its time has come after the state was read', () => {
    const announced = rate({ nextRatePpm: 50_000, nextChange: READ_AT + 10 });
    expect(pendingRateChange(announced, READ_AT + 9).state).toBe('announced');
    expect(pendingRateChange(announced, READ_AT + 10).state).toBe('due');
  });

  it('is blocked for the former contract', () => {
    expect(pendingRateChange(V2_RATE, READ_AT)).toEqual({ ratePpm: 0, from: 1_786_415_591, state: 'blocked' });
  });
});

describe('deposits', () => {
  it('are taken by the current contract only', () => {
    expect(takesDeposits('v3', rate(), READ_AT)).toBe(true);
    expect(takesDeposits('v2', rate(), READ_AT)).toBe(false);
    expect(takesDeposits('v2', V2_RATE, READ_AT)).toBe(false);
  });

  it('stop at a rate of zero and once a change to zero is due, also when that is after the state was read', () => {
    expect(takesDeposits('v3', rate({ currentRatePpm: 0 }), READ_AT)).toBe(false);
    expect(takesDeposits('v3', rate({ nextRatePpm: 0, nextChange: READ_AT }), READ_AT)).toBe(false);
    const announced = rate({ nextRatePpm: 0, nextChange: READ_AT + 10 });
    expect(takesDeposits('v3', announced, READ_AT + 9)).toBe(true);
    expect(takesDeposits('v3', announced, READ_AT + 10)).toBe(false);
  });
});
