import { HttpException } from '@nestjs/common';

/** `length` bytes of `fill`, base64url. */
export const b64 = (length: number, fill = 1) => Buffer.alloc(length, fill).toString('base64url');

/** A valid payload envelope as the device sends it. */
export const payload = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  alg: 'A256GCM',
  nonce: b64(12),
  ciphertext: b64(64),
  ...overrides,
});

/** A valid passkey-prf slot envelope as the device sends it. */
export const slot = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  id: '00000000-0000-4000-8000-0000000000a1',
  kind: 'passkey-prf',
  credentialId: 'Y3JlZGVudGlhbA',
  nonce: b64(12, 2),
  wrappedKey: b64(48, 3),
  ...overrides,
});

/** Argon2id parameters at the floor, as the device sends them. */
export const kdf = (overrides: Record<string, unknown> = {}) => ({
  name: 'argon2id',
  version: 19,
  memoryKiB: 65536,
  iterations: 3,
  parallelism: 1,
  salt: b64(16, 7),
  ...overrides,
});

/** A valid passphrase slot envelope as the device sends it (feature passwordWallet). */
export const passphraseSlot = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  id: '00000000-0000-4000-8000-0000000000c1',
  kind: 'passphrase',
  kdf: kdf(),
  nonce: b64(12, 4),
  wrappedKey: b64(48, 5),
  ...overrides,
});

/** A lower-case UUID numbered `n` in its last group. */
export const uuid = (prefix: string, n: number) =>
  `00000000-0000-4000-8000-${prefix}${String(n).padStart(12 - prefix.length, '0')}`;

/** The wallet error code a call throws, or `ok`. */
export function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return ((error as HttpException).getResponse() as { code: string }).code;
  }
  return 'ok';
}

/** The `<status> <code>` of a rejected promise. */
export async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) {
      return `${error.getStatus()} ${(error.getResponse() as { code: string }).code}`;
    }
    throw error;
  }
  throw new Error('expected a rejection');
}
