import { BalanceHistoryLimiter } from '../src/bitcoin/balance-history-limiter';
import {
  BALANCE_HISTORY_LIMITER_MAX_ACCOUNTS,
  BALANCE_HISTORY_REQUESTS_PER_WINDOW,
  BALANCE_HISTORY_WINDOW_MS,
} from '../src/bitcoin/bitcoin-limits';
import { SlidingWindowLimiter } from '../src/common/sliding-window-limiter';
import { walletCode } from './bitcoin-fixtures';

describe('SlidingWindowLimiter', () => {
  it('allows the limit per key within the window and refuses without recording', () => {
    let now = 1_000;
    const limiter = new SlidingWindowLimiter(3, 100, 10, () => now);
    expect([limiter.take('a'), limiter.take('a'), limiter.take('a')]).toEqual([true, true, true]);
    expect(limiter.take('a')).toBe(false);
    expect(limiter.take('b')).toBe(true);
    now = 1_099;
    expect(limiter.take('a')).toBe(false);
    // The first three events leave the window after 100 ms; the refused ones never counted.
    now = 1_100;
    expect(limiter.take('a')).toBe(true);
    expect(limiter.take('a')).toBe(true);
    expect(limiter.take('a')).toBe(true);
    expect(limiter.take('a')).toBe(false);
  });

  it('slides instead of resetting at a fixed boundary', () => {
    let now = 0;
    const limiter = new SlidingWindowLimiter(2, 100, 10, () => now);
    expect(limiter.take('a')).toBe(true);
    now = 60;
    expect(limiter.take('a')).toBe(true);
    now = 101;
    expect(limiter.take('a')).toBe(true);
    expect(limiter.take('a')).toBe(false);
    now = 161;
    expect(limiter.take('a')).toBe(true);
  });

  it('keeps at most maxKeys keys and drops the least recently used one', () => {
    let now = 0;
    const limiter = new SlidingWindowLimiter(1, 1_000, 2, () => now);
    expect(limiter.take('a')).toBe(true);
    now = 1;
    expect(limiter.take('b')).toBe(true);
    now = 2;
    expect(limiter.take('a')).toBe(false); // a is now the most recently used key
    expect(limiter.take('c')).toBe(true);
    expect(limiter.size).toBe(2);
    // b was dropped, so it starts again; a is still counted.
    expect(limiter.take('a')).toBe(false);
    expect(limiter.take('b')).toBe(true);
  });

  it('uses the clock by default', () => {
    expect(new SlidingWindowLimiter(1, 60_000, 1).take('a')).toBe(true);
  });

  it.each([
    [0, 1, 1],
    [1.5, 1, 1],
    [1, 0, 1],
    [1, Number.NaN, 1],
    [1, 1, 0],
    [1, 1, 2.5],
  ])('refuses limit %p, window %p, and keys %p', (limit, windowMs, maxKeys) => {
    expect(() => new SlidingWindowLimiter(limit, windowMs, maxKeys)).toThrow(/positive/);
  });
});

describe('BalanceHistoryLimiter', () => {
  it('answers 429 BalanceHistoryRateLimited beyond the budget of the account', () => {
    const limiter = new BalanceHistoryLimiter();
    expect(limiter.limiter).toMatchObject({
      limit: BALANCE_HISTORY_REQUESTS_PER_WINDOW,
      windowMs: BALANCE_HISTORY_WINDOW_MS,
      maxKeys: BALANCE_HISTORY_LIMITER_MAX_ACCOUNTS,
    });
    for (let index = 0; index < BALANCE_HISTORY_REQUESTS_PER_WINDOW; index += 1) {
      expect(() => limiter.take('account-a')).not.toThrow();
    }
    expect(walletCode(() => limiter.take('account-a'))).toEqual({ status: 429, code: 'BalanceHistoryRateLimited' });
    expect(() => limiter.take('account-b')).not.toThrow();
  });
});
