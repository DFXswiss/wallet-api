import {
  ACCEPTED_SLOT_KINDS,
  ALL_SLOT_KINDS,
  MAX_CIPHERTEXT_BYTES,
  MAX_CREDENTIAL_ID_LENGTH,
  MAX_KDF_ITERATIONS,
  MAX_KDF_MEMORY_KIB,
  MAX_KDF_SALT_BYTES,
  MAX_SLOTS_PER_SECRET,
  MIN_KDF_ITERATIONS,
  MIN_KDF_MEMORY_KIB,
  MIN_KDF_SALT_BYTES,
  decodeBase64Url,
  parseKdf,
  parsePayload,
  parseSecretId,
  parseSlot,
  parseSlots,
} from '../../src/encrypted-secret/encrypted-secret.format';
import { b64, codeOf as code, kdf, passphraseSlot, payload, slot } from './fixtures';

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
      kdf: null,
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

describe('passphrase slots (feature passwordWallet)', () => {
  it('are refused unless the caller accepts every kind', () => {
    expect(code(() => parseSlot(passphraseSlot()))).toBe('SlotKindNotSupported');
    expect(code(() => parseSlot(passphraseSlot(), ACCEPTED_SLOT_KINDS))).toBe('SlotKindNotSupported');
    expect(code(() => parseSlots([passphraseSlot()]))).toBe('SlotKindNotSupported');
  });

  it('accept the Argon2id parameters at the floor and at the ceilings, with no passkey', () => {
    expect(parseSlot(passphraseSlot(), ALL_SLOT_KINDS)).toEqual({
      id: '00000000-0000-4000-8000-0000000000c1',
      kind: 'passphrase',
      credentialId: null,
      kdf: { name: 'argon2id', version: 19, memoryKiB: 65536, iterations: 3, parallelism: 1, salt: b64(16, 7) },
      nonce: Buffer.alloc(12, 4),
      wrappedKey: Buffer.alloc(48, 5),
    });
    expect(code(() => parseSlot(passphraseSlot({ credentialId: null }), ALL_SLOT_KINDS))).toBe('ok');
    const ceiling = kdf({
      memoryKiB: MAX_KDF_MEMORY_KIB,
      iterations: MAX_KDF_ITERATIONS,
      salt: b64(MAX_KDF_SALT_BYTES),
    });
    expect(parseKdf(ceiling)).toEqual(ceiling);
    expect(MIN_KDF_MEMORY_KIB).toBe(64 * 1024);
    expect(MIN_KDF_ITERATIONS).toBe(3);
  });

  it('refuse more than 256 MiB of memory, the ceiling every client can unlock with', () => {
    expect(MAX_KDF_MEMORY_KIB).toBe(256 * 1024);
    expect(code(() => parseKdf(kdf({ memoryKiB: 256 * 1024 })))).toBe('ok');
    for (const memoryKiB of [256 * 1024 + 1, 512 * 1024, 1024 * 1024]) {
      expect(code(() => parseKdf(kdf({ memoryKiB })))).toBe('EncryptedSecretInvalid');
    }
  });

  it.each([
    ['too little memory', kdf({ memoryKiB: MIN_KDF_MEMORY_KIB - 1 })],
    ['too few iterations', kdf({ iterations: MIN_KDF_ITERATIONS - 1 })],
    ['a short salt', kdf({ salt: b64(MIN_KDF_SALT_BYTES - 1) })],
    ['no memory at all', kdf({ memoryKiB: 0 })],
  ])('refuse %s as too weak', (_name, value) => {
    expect(code(() => parseKdf(value))).toBe('KdfParametersTooWeak');
    expect(code(() => parseSlot(passphraseSlot({ kdf: value }), ALL_SLOT_KINDS))).toBe('KdfParametersTooWeak');
  });

  it.each([
    ['no kdf', undefined],
    ['a kdf that is no object', 'argon2id'],
    ['a kdf array', []],
    ['another function', kdf({ name: 'pbkdf2' })],
    ['argon2i', kdf({ name: 'argon2i' })],
    ['another Argon2 version', kdf({ version: 16 })],
    ['two lanes', kdf({ parallelism: 2 })],
    ['memory over the ceiling', kdf({ memoryKiB: MAX_KDF_MEMORY_KIB + 1 })],
    ['iterations over the ceiling', kdf({ iterations: MAX_KDF_ITERATIONS + 1 })],
    ['a long salt', kdf({ salt: b64(MAX_KDF_SALT_BYTES + 1) })],
    ['a salt that is no base64url', kdf({ salt: 'a+b/' })],
    ['a fraction', kdf({ memoryKiB: 65536.5 })],
    ['a string number', kdf({ iterations: '3' })],
    ['an extra field', kdf({ password: 'x' })],
    ['a missing field', (({ salt: _salt, ...rest }) => rest)(kdf())],
  ])('refuse %s', (_name, value) => {
    expect(code(() => parseSlot(passphraseSlot({ kdf: value }), ALL_SLOT_KINDS))).toBe('EncryptedSecretInvalid');
  });

  it('carry no passkey, and a slot list holds at most one of them', () => {
    expect(code(() => parseSlot(passphraseSlot({ credentialId: 'Y3JlZGVudGlhbA' }), ALL_SLOT_KINDS))).toBe(
      'EncryptedSecretInvalid',
    );
    expect(code(() => parseSlot(passphraseSlot({ credentialId: 7 }), ALL_SLOT_KINDS))).toBe('EncryptedSecretInvalid');
    expect(parseSlots([slot(), passphraseSlot()], ALL_SLOT_KINDS)).toHaveLength(2);
    expect(
      code(() =>
        parseSlots([passphraseSlot(), passphraseSlot({ id: '00000000-0000-4000-8000-0000000000c2' })], ALL_SLOT_KINDS),
      ),
    ).toBe('EncryptedSecretInvalid');
  });
});
