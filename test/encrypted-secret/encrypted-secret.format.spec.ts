import {
  MAX_CIPHERTEXT_BYTES,
  MAX_CREDENTIAL_ID_LENGTH,
  MAX_SLOTS_PER_SECRET,
  decodeBase64Url,
  parsePayload,
  parseSecretId,
  parseSlot,
  parseSlots,
} from '../../src/encrypted-secret/encrypted-secret.format';
import { b64, codeOf as code, payload, slot } from './fixtures';

describe('base64url of the stored fields', () => {
  it('accepts the canonical encoding only', () => {
    expect(decodeBase64Url('AQID')).toEqual(Buffer.from([1, 2, 3]));
    expect(decodeBase64Url('AQI')).toEqual(Buffer.from([1, 2]));
    for (const value of ['', 'AQ==', 'AQ+/', 'A', 'AR', 'AQ.D', 12, null]) {
      expect(decodeBase64Url(value)).toBeUndefined();
    }
  });
});

describe('secret ids', () => {
  it('are lower-case UUIDs', () => {
    expect(parseSecretId('00000000-0000-4000-8000-0000000000a1')).toBe('00000000-0000-4000-8000-0000000000a1');
    for (const value of ['00000000-0000-4000-8000-0000000000A1', 'x', 7, undefined]) {
      expect(code(() => parseSecretId(value))).toBe('EncryptedSecretInvalid');
    }
  });
});

describe('payload', () => {
  it('accepts version 1, AES-256-GCM, a 12-byte nonce, and 32 to 4096 bytes of ciphertext', () => {
    expect(parsePayload(payload())).toEqual({ nonce: Buffer.alloc(12, 1), ciphertext: Buffer.alloc(64, 1) });
    expect(code(() => parsePayload(payload({ ciphertext: b64(32) })))).toBe('ok');
    expect(code(() => parsePayload(payload({ ciphertext: b64(MAX_CIPHERTEXT_BYTES) })))).toBe('ok');
  });

  it.each([
    ['no object', null],
    ['an array', []],
    ['version 2', payload({ v: 2 })],
    ['another algorithm', payload({ alg: 'XC20P' })],
    ['a short nonce', payload({ nonce: b64(11) })],
    ['a long nonce', payload({ nonce: b64(13) })],
    ['a short ciphertext', payload({ ciphertext: b64(31) })],
    ['a long ciphertext', payload({ ciphertext: b64(MAX_CIPHERTEXT_BYTES + 1) })],
    ['padding', payload({ nonce: `${b64(12)}==` })],
    ['standard base64', payload({ ciphertext: Buffer.alloc(64, 0xfb).toString('base64') })],
  ])('refuses %s', (_name, value) => {
    expect(code(() => parsePayload(value))).toBe('EncryptedSecretInvalid');
  });
});

describe('slots', () => {
  it('accepts a passkey-prf slot', () => {
    expect(parseSlot(slot())).toEqual({
      id: '00000000-0000-4000-8000-0000000000a1',
      kind: 'passkey-prf',
      credentialId: 'Y3JlZGVudGlhbA',
      nonce: Buffer.alloc(12, 2),
      wrappedKey: Buffer.alloc(48, 3),
    });
    expect(code(() => parseSlot(slot({ credentialId: b64(1024) })))).toBe('ok');
  });

  it('answers the reserved passphrase kind as not supported yet', () => {
    expect(code(() => parseSlot(slot({ kind: 'passphrase', kdf: { alg: 'argon2id' } })))).toBe('SlotKindNotSupported');
  });

  it.each([
    ['no object', 'x'],
    ['version 2', slot({ v: 2 })],
    ['an unknown kind', slot({ kind: 'wallet-seed' })],
    ['no kind', slot({ kind: 7 })],
    ['a kdf on a passkey slot', slot({ kdf: {} })],
    ['no credential', slot({ credentialId: undefined })],
    ['a credential that is no base64url', slot({ credentialId: 'a+b' })],
    ['a credential over 1024 bytes', slot({ credentialId: 'A'.repeat(MAX_CREDENTIAL_ID_LENGTH + 2) })],
    ['an upper-case id', slot({ id: '00000000-0000-4000-8000-0000000000A1' })],
    ['a short wrapped key', slot({ wrappedKey: b64(32) })],
    ['a long wrapped key', slot({ wrappedKey: b64(49) })],
    ['a short nonce', slot({ nonce: b64(8) })],
  ])('refuses %s', (_name, value) => {
    expect(code(() => parseSlot(value))).toBe('EncryptedSecretInvalid');
  });

  it('takes 1 to 10 slots with distinct ids and credentials', () => {
    const many = Array.from({ length: MAX_SLOTS_PER_SECRET }, (_, i) =>
      slot({ id: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`, credentialId: b64(8, i + 1) }),
    );
    expect(parseSlots(many)).toHaveLength(MAX_SLOTS_PER_SECRET);
    expect(
      code(() => parseSlots([...many, slot({ id: '00000000-0000-4000-8000-0000000002ff', credentialId: 'eA' })])),
    ).toBe('EncryptedSecretInvalid');
    expect(code(() => parseSlots([]))).toBe('EncryptedSecretInvalid');
    expect(code(() => parseSlots('x'))).toBe('EncryptedSecretInvalid');
    expect(code(() => parseSlots([slot(), slot({ credentialId: 'eA' })]))).toBe('EncryptedSecretInvalid');
    expect(code(() => parseSlots([slot(), slot({ id: '00000000-0000-4000-8000-0000000000a2' })]))).toBe(
      'EncryptedSecretInvalid',
    );
  });
});
