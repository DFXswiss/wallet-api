import {
  EMAIL_LOGIN_FAILURES_PER_ACCOUNT,
  EMAIL_LOGIN_FAILURES_PER_CLIENT,
  EMAIL_LOGIN_FAILURE_WINDOW_MS,
  EmailLoginLimiter,
} from '../../src/email-login/email-login-limiter';

describe('the failure throttle of the e-mail login', () => {
  const client = (key: string) => ({ key, networkKey: `${key}-net` });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('holds an address after 10 failures for 15 minutes, from any client', () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const limiter = new EmailLoginLimiter();
    for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_ACCOUNT; n++) {
      expect(limiter.retryAfter('address', client(`c${n}`))).toBeUndefined();
      limiter.fail('address', client(`c${n}`));
    }
    expect(limiter.retryAfter('address', client('fresh'))).toBe(EMAIL_LOGIN_FAILURE_WINDOW_MS / 1000);
    expect(limiter.retryAfter('address', null)).toBe(900);
    expect(limiter.retryAfter('other address', client('fresh'))).toBeUndefined();
    jest.setSystemTime(1_000_000 + EMAIL_LOGIN_FAILURE_WINDOW_MS - 1);
    expect(limiter.retryAfter('address', null)).toBe(1);
    jest.setSystemTime(1_000_000 + EMAIL_LOGIN_FAILURE_WINDOW_MS);
    expect(limiter.retryAfter('address', null)).toBeUndefined();
  });

  it('holds a client after 20 failures, whatever addresses it tried', () => {
    const limiter = new EmailLoginLimiter();
    for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_CLIENT; n++) {
      expect(limiter.retryAfter(`address-${n}`, client('guesser'))).toBeUndefined();
      limiter.fail(`address-${n}`, client('guesser'));
    }
    expect(limiter.retryAfter('new address', client('guesser'))).toBeGreaterThan(890);
    expect(limiter.retryAfter('new address', client('someone else'))).toBeUndefined();
    expect(limiter.retryAfter('new address', null)).toBeUndefined();
  });

  it('counts only the address without a public client address', () => {
    const limiter = new EmailLoginLimiter();
    limiter.fail('address', null);
    expect(limiter.clients.size).toBe(0);
    expect(limiter.accounts.size).toBe(1);
  });
});
