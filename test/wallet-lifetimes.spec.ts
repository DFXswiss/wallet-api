import { WALLET_ENVIRONMENTS, readWalletRuntimeConfig } from '../src/config/environment';
import {
  LIFETIME_VARIABLES,
  MAX_LIFETIME_SECONDS,
  MIN_LIFETIME_SECONDS,
  WALLET_LIFETIMES,
  WalletLifetimes,
  parseWalletLifetimes,
  readWalletLifetimes,
} from '../src/config/wallet-lifetimes';

const DEFAULTS = { transactionConfirmationSeconds: 300, keyProofChallengeSeconds: 300, keySetPaymentSeconds: 3600 };

describe('the lifetimes of the challenges and of a key set payment (README.md, "Configuration")', () => {
  it.each(WALLET_ENVIRONMENTS)('are five minutes for a challenge and an hour for a payment in %s', (environment) => {
    expect(readWalletLifetimes(environment, environment, {})).toEqual(DEFAULTS);
  });

  it('are shortened on loc by their variables, each on its own', () => {
    expect(readWalletLifetimes('loc', 'loc', { WALLET_CONFIRMATION_LIFETIME_SECONDS: '60' })).toEqual({
      ...DEFAULTS,
      transactionConfirmationSeconds: 60,
    });
    expect(
      readWalletLifetimes('dev', 'loc', {
        WALLET_CONFIRMATION_LIFETIME_SECONDS: '',
        WALLET_KEY_PROOF_LIFETIME_SECONDS: '120',
      }),
    ).toEqual({ ...DEFAULTS, keyProofChallengeSeconds: 120 });
    expect(readWalletLifetimes('loc', 'loc', { WALLET_KEY_SET_PAYMENT_LIFETIME_SECONDS: '180' })).toEqual({
      ...DEFAULTS,
      keySetPaymentSeconds: 180,
    });
  });

  it.each(WALLET_ENVIRONMENTS.filter((environment) => environment !== 'loc'))(
    'stop boot in %s when a variable is set',
    (environment) => {
      for (const variable of Object.values(LIFETIME_VARIABLES)) {
        expect(() => readWalletLifetimes(environment, environment, { [variable]: '60' })).toThrow(
          `${variable} is allowed only when ENVIRONMENT is loc`,
        );
      }
    },
  );

  it.each(['9', '3601', '-60', '1.5', '1e2', 'abc', '123456', ' 60'])('refuse the value %s, unnamed', (value) => {
    const read = () => readWalletLifetimes('loc', 'loc', { WALLET_KEY_PROOF_LIFETIME_SECONDS: value });
    expect(read).toThrow(
      `WALLET_KEY_PROOF_LIFETIME_SECONDS must be whole seconds from ${MIN_LIFETIME_SECONDS} to ${MAX_LIFETIME_SECONDS}`,
    );
  });

  it('refuse a record that is none, lacks one, holds an unknown one or a value out of range', () => {
    for (const value of [null, undefined, 'x', [], 5]) {
      expect(() => parseWalletLifetimes(value, 'here')).toThrow('here: walletLifetimes must be an object');
    }
    expect(() => parseWalletLifetimes({ ...DEFAULTS, other: 1, more: 2 }, 'here')).toThrow(
      'here: unknown wallet lifetimes other, more',
    );
    for (const name of WALLET_LIFETIMES) {
      for (const seconds of [undefined, '300', 9, 3601, 60.5, NaN]) {
        expect(() => parseWalletLifetimes({ ...DEFAULTS, [name]: seconds }, 'here')).toThrow(
          `here: walletLifetimes.${name} must be whole seconds from 10 to 3600`,
        );
      }
    }
    expect(() => parseWalletLifetimes({ transactionConfirmationSeconds: 300 }, 'here')).toThrow(
      'walletLifetimes.keyProofChallengeSeconds',
    );
  });

  it('are answered by name and cannot change', () => {
    const lifetimes = new WalletLifetimes({
      transactionConfirmationSeconds: 60,
      keyProofChallengeSeconds: 120,
      keySetPaymentSeconds: 180,
    });
    expect(lifetimes.seconds('transactionConfirmationSeconds')).toBe(60);
    expect(lifetimes.seconds('keyProofChallengeSeconds')).toBe(120);
    expect(lifetimes.seconds('keySetPaymentSeconds')).toBe(180);
    expect(Object.isFrozen(readWalletLifetimes('loc', 'loc', {}))).toBe(true);
    expect(Object.isFrozen(parseWalletLifetimes(DEFAULTS, 'here'))).toBe(true);
  });

  it('stop boot of the application, not a later request', () => {
    const env = {
      ENVIRONMENT: 'loc',
      DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:5432/wallet',
      WALLET_SESSION_SECRET: 'a-session-secret-with-at-least-32-characters',
    };
    expect(() => readWalletRuntimeConfig({ ...env, WALLET_KEY_PROOF_LIFETIME_SECONDS: '120' })).not.toThrow();
    expect(() => readWalletRuntimeConfig({ ...env, WALLET_KEY_PROOF_LIFETIME_SECONDS: 'never' })).toThrow(
      'WALLET_KEY_PROOF_LIFETIME_SECONDS must be whole seconds',
    );
  });
});
