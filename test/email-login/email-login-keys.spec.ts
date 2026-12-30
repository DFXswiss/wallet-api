import { createHmac } from 'node:crypto';
import { validateEnvironment } from '../../src/config/environment';
import { readEmailLoginSecrets } from '../../src/config/email-login-secrets';
import { EMAIL_HMAC_BYTES } from '../../src/email-login/email-login.keys';
import { codeOf } from '../encrypted-secret/fixtures';
import { LOOKUP_SECRET, SESSION_SECRET, VERIFIER_SECRET, emailLoginKeys } from './fixtures';

const BASE_ENV = { ENVIRONMENT: 'loc', DATABASE_URL: 'postgres://wallet@127.0.0.1/wallet' };
const BOTH = { WALLET_EMAIL_LOOKUP_SECRET: LOOKUP_SECRET, WALLET_EMAIL_VERIFIER_SECRET: VERIFIER_SECRET };

describe('the secrets of the e-mail login', () => {
  it('are optional together', () => {
    expect(readEmailLoginSecrets({})).toBeUndefined();
    expect(readEmailLoginSecrets({ WALLET_EMAIL_LOOKUP_SECRET: '', WALLET_EMAIL_VERIFIER_SECRET: '' })).toBeUndefined();
    expect(readEmailLoginSecrets({ WALLET_EMAIL_LOOKUP_SECRET: null })).toBeUndefined();
    expect(readEmailLoginSecrets({ ...BOTH, WALLET_SESSION_SECRET: SESSION_SECRET })).toEqual({
      lookup: LOOKUP_SECRET,
      verifier: VERIFIER_SECRET,
    });
  });

  it.each([
    ['the lookup secret alone', { WALLET_EMAIL_LOOKUP_SECRET: LOOKUP_SECRET }, 'are set together or not at all'],
    ['the verifier secret alone', { WALLET_EMAIL_VERIFIER_SECRET: VERIFIER_SECRET }, 'are set together or not at all'],
    ['an empty lookup secret', { ...BOTH, WALLET_EMAIL_LOOKUP_SECRET: '' }, 'are set together or not at all'],
    ['an empty verifier secret', { ...BOTH, WALLET_EMAIL_VERIFIER_SECRET: '' }, 'are set together or not at all'],
    ['a value that is no text', { ...BOTH, WALLET_EMAIL_VERIFIER_SECRET: 7 }, 'are set together or not at all'],
    ['a short lookup secret', { ...BOTH, WALLET_EMAIL_LOOKUP_SECRET: 'x'.repeat(31) }, 'at least 32 characters'],
    ['a short verifier secret', { ...BOTH, WALLET_EMAIL_VERIFIER_SECRET: 'x'.repeat(31) }, 'at least 32 characters'],
    ['two equal secrets', { ...BOTH, WALLET_EMAIL_VERIFIER_SECRET: LOOKUP_SECRET }, 'must differ'],
    ['the session secret as lookup secret', { ...BOTH, WALLET_EMAIL_LOOKUP_SECRET: SESSION_SECRET }, 'must differ'],
    ['the session secret as verifier secret', { ...BOTH, WALLET_EMAIL_VERIFIER_SECRET: SESSION_SECRET }, 'must differ'],
  ])('stop boot for %s', (_case, values, message) => {
    const config = { ...BASE_ENV, WALLET_SESSION_SECRET: SESSION_SECRET, ...values };
    expect(() => readEmailLoginSecrets(config)).toThrow(message);
    expect(() => validateEnvironment(config)).toThrow(message);
  });

  it('let boot go on with both or neither', () => {
    const config = { ...BASE_ENV, WALLET_SESSION_SECRET: SESSION_SECRET };
    expect(validateEnvironment(config)).toBe(config);
    expect(validateEnvironment({ ...config, ...BOTH })).toEqual({ ...config, ...BOTH });
  });
});

describe('the keyed hashes of the e-mail login', () => {
  const keys = emailLoginKeys();

  it('answers 503 EmailLoginNotConfigured without the secrets, for every use', () => {
    const off = emailLoginKeys(false);
    expect(codeOf(() => off.assertConfigured())).toBe('EmailLoginNotConfigured');
    expect(codeOf(() => off.emailKey('a@b.ch'))).toBe('EmailLoginNotConfigured');
    expect(codeOf(() => off.verifierOf(Buffer.alloc(32)))).toBe('EmailLoginNotConfigured');
    expect(codeOf(() => off.fakeSalt(Buffer.alloc(32)))).toBe('EmailLoginNotConfigured');
    expect(codeOf(() => off.verifies(Buffer.alloc(32), undefined))).toBe('EmailLoginNotConfigured');
    expect(codeOf(() => keys.assertConfigured())).toBe('ok');
  });

  it('keys the address with HMAC-SHA-256 under the lookup secret', () => {
    const expected = createHmac('sha256', LOOKUP_SECRET).update('alice@example.com').digest();
    expect(keys.emailKey('alice@example.com')).toEqual(expected);
    expect(keys.emailKey('alice@example.com')).toHaveLength(EMAIL_HMAC_BYTES);
    expect(keys.emailKey('bob@example.com')).not.toEqual(expected);
  });

  it('keys the proof with HMAC-SHA-256 under the verifier secret', () => {
    const proof = Buffer.alloc(32, 9);
    expect(keys.verifierOf(proof)).toEqual(createHmac('sha256', VERIFIER_SECRET).update(proof).digest());
    expect(keys.verifierOf(proof)).not.toEqual(createHmac('sha256', LOOKUP_SECRET).update(proof).digest());
  });

  it('derives a stable stand-in salt of 16 bytes per address, from no other secret', () => {
    const a = keys.fakeSalt(keys.emailKey('a@example.com'));
    expect(Buffer.from(a, 'base64url')).toHaveLength(16);
    expect(a).toHaveLength(22);
    expect(emailLoginKeys().fakeSalt(keys.emailKey('a@example.com'))).toBe(a);
    expect(keys.fakeSalt(keys.emailKey('b@example.com'))).not.toBe(a);
    // Not the address key itself, and not a key under the verifier secret.
    expect(a).not.toBe(keys.emailKey('a@example.com').subarray(0, 16).toString('base64url'));
  });

  it('compares a proof with the stored verifier, and with a stand-in when there is none', () => {
    const proof = Buffer.alloc(32, 3);
    const stored = keys.verifierOf(proof);
    expect(keys.verifies(proof, stored)).toBe(true);
    expect(keys.verifies(Buffer.alloc(32, 4), stored)).toBe(false);
    expect(keys.verifies(proof, undefined)).toBe(false);
    // A stored value of another length is never compared with (and never matches).
    expect(keys.verifies(proof, Buffer.concat([stored, Buffer.alloc(1)]))).toBe(false);
  });
});
