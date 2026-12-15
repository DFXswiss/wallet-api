import {
  DEFAULT_LOGIN_KDF,
  MAX_EMAIL_LENGTH,
  defaultKdf,
  kdfView,
  normalizeEmail,
  parseEmail,
  parseConfirmKey,
  parseLoginProof,
  parseWalletName,
} from '../../src/email-login/email-login.format';
import { codeOf } from '../encrypted-secret/fixtures';
import { confirmKey, proof } from './fixtures';

describe('the request values of the e-mail login', () => {
  it('normalises an address: trimmed, NFC, lower case', () => {
    expect(normalizeEmail('  Alice@Example.COM \n')).toBe('alice@example.com');
    // "é" as e + combining acute (NFD) and as one code point (NFC) are one address.
    expect(normalizeEmail('Rene\u0301@example.ch')).toBe(normalizeEmail('REN\u00c9@EXAMPLE.ch'));
    expect(normalizeEmail('Rene\u0301@example.ch')).toBe('ren\u00e9@example.ch');
  });

  it.each([
    ['a plain address', 'alice@example.com', 'alice@example.com'],
    ['upper case and spaces', ' Bob.Smith+wallet@Mail.Example.org ', 'bob.smith+wallet@mail.example.org'],
    ['an internationalised address', 'Jörg@bücher.ch', 'jörg@bücher.ch'],
    // As the client library checks it: no limit of the local part or a label, only of the whole address.
    ['a local part of 65 characters', `${'a'.repeat(65)}@example.com`, `${'a'.repeat(65)}@example.com`],
    ['a label of 64 characters', `alice@${'b'.repeat(64)}.com`, `alice@${'b'.repeat(64)}.com`],
    ['a one-letter top-level label', 'a@b.c', 'a@b.c'],
    ['a format character (no control character)', 'alice\u200b@example.com', 'alice\u200b@example.com'],
    [
      'the longest address, 254 code points',
      `${'\u00e9'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`,
      `${'\u00e9'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`,
    ],
    [
      'characters outside the basic plane, counted as one each (252 code points)',
      `${'\u{1d400}'.repeat(240)}@example.com`,
      `${'\u{1d400}'.repeat(240)}@example.com`,
    ],
  ])('accepts %s', (_case, raw, normalised) => {
    expect(parseEmail(raw)).toBe(normalised);
  });

  it.each([
    ['no text', 42],
    ['null', null],
    ['absent', undefined],
    ['an empty text', ''],
    ['white space only', '   '],
    ['no @', 'alice.example.com'],
    ['two @', 'alice@bob@example.com'],
    ['an empty local part', '@example.com'],
    ['a domain without a dot', 'alice@localhost'],
    ['an empty label', 'alice@example..com'],
    ['a trailing dot', 'alice@example.com.'],
    ['a leading dot of the domain', 'alice@.example.com'],
    ['white space inside', 'ali ce@example.com'],
    ['a control character', 'alice\u0000@example.com'],
    ['a tab inside', 'alice\t@example.com'],
    ['a no-break space inside', 'alice\u00a0x@example.com'],
    ['an address longer than 254', `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`],
  ])('refuses %s with 400 EmailInvalid', (_case, raw) => {
    expect(codeOf(() => parseEmail(raw))).toBe('EmailInvalid');
  });

  it('caps the address at 254 characters', () => {
    expect(MAX_EMAIL_LENGTH).toBe(254);
  });

  it('reads a login proof of 32 bytes', () => {
    expect(parseLoginProof(proof(7))).toEqual(Buffer.alloc(32, 7));
    expect(proof(7)).toHaveLength(43);
  });

  it.each([
    ['no text', 7],
    ['absent', undefined],
    ['31 bytes', Buffer.alloc(31, 1).toString('base64url')],
    ['33 bytes', Buffer.alloc(33, 1).toString('base64url')],
    ['padding', `${proof()}=`],
    ['standard base64', Buffer.alloc(32, 0xfb).toString('base64').replace(/=+$/, '')],
    ['hex', '11'.repeat(32)],
    ['non-canonical unused bits', `${proof().slice(0, 42)}B`],
  ])('refuses %s as a login proof with 400 LoginProofInvalid', (_case, raw) => {
    expect(codeOf(() => parseLoginProof(raw))).toBe('LoginProofInvalid');
  });

  it('checks the optional wallet name', () => {
    expect(codeOf(() => parseWalletName(undefined))).toBe('ok');
    expect(codeOf(() => parseWalletName('My wallet'))).toBe('ok');
    expect(codeOf(() => parseWalletName('é'.repeat(64)))).toBe('ok');
    expect(codeOf(() => parseWalletName('\u{1f4b0}'.repeat(64)))).toBe('ok');
    for (const raw of [null, 3, '', '   ', 'x'.repeat(65), 'tab\there', 'line\nbreak']) {
      expect(codeOf(() => parseWalletName(raw))).toBe('WalletNameInvalid');
    }
  });

  it('answers a key derivation in canonical field order', () => {
    const view = kdfView({ salt: 's', parallelism: 1, iterations: 3, memoryKiB: 65536, version: 19, name: 'argon2id' });
    expect(Object.keys(view)).toEqual(['name', 'version', 'memoryKiB', 'iterations', 'parallelism', 'salt']);
    expect(JSON.stringify(defaultKdf('s'))).toBe(JSON.stringify(view));
  });

  it('defaults to the floor of a passphrase slot with a 16-byte salt', () => {
    expect(DEFAULT_LOGIN_KDF).toEqual({ memoryKiB: 65536, iterations: 3, saltBytes: 16 });
    expect(defaultKdf('salt')).toEqual({
      name: 'argon2id',
      version: 19,
      memoryKiB: 65536,
      iterations: 3,
      parallelism: 1,
      salt: 'salt',
    });
  });

  it('reads a confirmation key: 32 bytes that are the x coordinate of a curve point', () => {
    expect(parseConfirmKey(confirmKey(3))).toEqual(Buffer.from(confirmKey(3), 'base64url'));
    for (const raw of [
      undefined,
      7,
      Buffer.alloc(31, 1).toString('base64url'),
      Buffer.alloc(33, 1).toString('base64url'),
      `${confirmKey(3)}=`,
      // No point of secp256k1 has this x coordinate (it is not below the field prime).
      Buffer.alloc(32, 0xff).toString('base64url'),
    ]) {
      expect(codeOf(() => parseConfirmKey(raw))).toBe('ConfirmKeyInvalid');
    }
  });
});
