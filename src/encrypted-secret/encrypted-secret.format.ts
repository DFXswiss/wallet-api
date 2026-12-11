import { walletError } from '../common/wallet-error';

/**
 * The stored form of a secret the device encrypted (M-03 part B; README, section "Imported seeds"). The device draws a
 * random 256-bit data key, encrypts the secret with AES-256-GCM (`payload`) and wraps the data key once per key slot
 * (`slots`). This service checks only shape, version, and byte lengths: it holds no key and contains no code that could
 * open a payload or a wrapped key.
 */

export const ENCRYPTED_SECRET_FORMAT_VERSION = 1;
export const ENCRYPTED_SECRET_ALG = 'A256GCM';

/** AES-GCM nonce. */
export const NONCE_BYTES = 12;
/** A wrapped 256-bit data key with its 16-byte tag. */
export const WRAPPED_KEY_BYTES = 48;
/** Smallest and largest payload ciphertext, tag included. */
export const MIN_CIPHERTEXT_BYTES = 32;
export const MAX_CIPHERTEXT_BYTES = 4096;
/** Key slots of one secret. */
export const MAX_SLOTS_PER_SECRET = 10;
/** A WebAuthn credential id of at most 1024 bytes, base64url without padding. */
export const MAX_CREDENTIAL_ID_LENGTH = 1366;

/**
 * `imported-seed`: further wallets the user added (README, "Imported seeds"); `wallet-seed`: the account's own seed of a
 * password account (README, "Password wallet"); `private-key`: a private key (README, "Wallets").
 */
export type EncryptedSecretPurpose = 'imported-seed' | 'wallet-seed' | 'private-key';

export type SlotKind = 'passkey-prf' | 'passphrase';

/**
 * The slot kinds the routes accept while the feature `passwordWallet` is off: a `passphrase` slot is answered 400
 * `SlotKindNotSupported`.
 */
export const ACCEPTED_SLOT_KINDS: ReadonlySet<string> = new Set<SlotKind>(['passkey-prf']);
/** Every slot kind; the routes accept them all while the feature `passwordWallet` is on. */
export const ALL_SLOT_KINDS: ReadonlySet<string> = new Set<SlotKind>(['passkey-prf', 'passphrase']);

/**
 * The key derivation of a `passphrase` slot: Argon2id (RFC 9106, version 0x13 = 19) over the user's password with
 * `salt`. Public parameters only; the device derives the key that wraps the data key, and the password, the derived key,
 * and the data key never reach this service. The floor takes the memory (64 MiB), the passes (3), and the salt (128 bits)
 * of the second recommended option of RFC 9106 (section 4), but one lane instead of its four: the device computes
 * Argon2id in one JavaScript thread, where more lanes give no speed-up, and a fixed value keeps one parameter set (README,
 * "Password wallet"). The ceilings keep an unlock possible on a phone, in a browser extension, and on every later
 * client, which all run Argon2id in one JavaScript thread: the memory ceiling is 256 MiB (it was 1 GiB until
 * CONTRIBUTING.md, section "Frozen derivations and formats", set it). It applies to the slots a route is sent; this
 * service never checks a stored slot again, so a slot stored under the former ceiling is still answered as stored.
 */
export const KDF_NAME = 'argon2id';
export const ARGON2_VERSION = 19;
export const MIN_KDF_MEMORY_KIB = 65_536;
export const MAX_KDF_MEMORY_KIB = 262_144;
export const MIN_KDF_ITERATIONS = 3;
export const MAX_KDF_ITERATIONS = 64;
export const KDF_PARALLELISM = 1;
export const MIN_KDF_SALT_BYTES = 16;
export const MAX_KDF_SALT_BYTES = 64;
const KDF_KEYS = ['iterations', 'memoryKiB', 'name', 'parallelism', 'salt', 'version'];

export type KdfParams = {
  name: 'argon2id';
  version: 19;
  memoryKiB: number;
  iterations: number;
  parallelism: 1;
  /** base64url without padding. */
  salt: string;
};

/** A lower-case UUID as the device writes it (`crypto.randomUUID()`). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export type ParsedPayload = { nonce: Buffer; ciphertext: Buffer };

export type ParsedSlot = {
  id: string;
  kind: SlotKind;
  /** The WebAuthn credential id (base64url) of a `passkey-prf` slot; null for a `passphrase` slot. */
  credentialId: string | null;
  /** The key derivation of a `passphrase` slot; null for a `passkey-prf` slot. */
  kdf: KdfParams | null;
  nonce: Buffer;
  wrappedKey: Buffer;
};

function invalid(): never {
  throw walletError(400, 'EncryptedSecretInvalid');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Bytes of a base64url text without padding, or undefined when the text is not its canonical encoding: other
 * characters, padding, an impossible length, or unused bits that are not zero.
 */
export function decodeBase64Url(value: unknown): Buffer | undefined {
  if (typeof value !== 'string' || !BASE64URL_PATTERN.test(value) || value.length % 4 === 1) {
    return undefined;
  }
  const bytes = Buffer.from(value, 'base64url');
  return bytes.toString('base64url') === value ? bytes : undefined;
}

function bytesOf(value: unknown, min: number, max: number): Buffer {
  const bytes = decodeBase64Url(value);
  if (!bytes || bytes.length < min || bytes.length > max) {
    invalid();
  }
  return bytes;
}

/** A secret or slot id chosen by the device: a lower-case UUID. 400 `EncryptedSecretInvalid` otherwise. */
export function parseSecretId(raw: unknown): string {
  if (typeof raw !== 'string' || !UUID_PATTERN.test(raw)) {
    invalid();
  }
  return raw;
}

/** `{ v: 1, alg: 'A256GCM', nonce, ciphertext }`; 400 `EncryptedSecretInvalid` for anything else. */
export function parsePayload(raw: unknown): ParsedPayload {
  if (!isPlainObject(raw) || raw.v !== ENCRYPTED_SECRET_FORMAT_VERSION || raw.alg !== ENCRYPTED_SECRET_ALG) {
    invalid();
  }
  return {
    nonce: bytesOf(raw.nonce, NONCE_BYTES, NONCE_BYTES),
    ciphertext: bytesOf(raw.ciphertext, MIN_CIPHERTEXT_BYTES, MAX_CIPHERTEXT_BYTES),
  };
}

function safeInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    invalid();
  }
  return value;
}

/**
 * `{ name: 'argon2id', version: 19, memoryKiB, iterations, parallelism: 1, salt }`, exactly these fields. A value below
 * the floor ({@link MIN_KDF_MEMORY_KIB}, {@link MIN_KDF_ITERATIONS}, {@link MIN_KDF_SALT_BYTES}) answers 400
 * `KdfParametersTooWeak`; every other deviation, a value above a ceiling included, 400 `EncryptedSecretInvalid`.
 */
export function parseKdf(raw: unknown): KdfParams {
  if (!isPlainObject(raw) || Object.keys(raw).sort().join() !== KDF_KEYS.join()) {
    invalid();
  }
  if (raw.name !== KDF_NAME || raw.version !== ARGON2_VERSION || raw.parallelism !== KDF_PARALLELISM) {
    invalid();
  }
  const memoryKiB = safeInteger(raw.memoryKiB);
  const iterations = safeInteger(raw.iterations);
  const salt = decodeBase64Url(raw.salt);
  if (!salt || memoryKiB > MAX_KDF_MEMORY_KIB || iterations > MAX_KDF_ITERATIONS || salt.length > MAX_KDF_SALT_BYTES) {
    invalid();
  }
  if (memoryKiB < MIN_KDF_MEMORY_KIB || iterations < MIN_KDF_ITERATIONS || salt.length < MIN_KDF_SALT_BYTES) {
    throw walletError(400, 'KdfParametersTooWeak');
  }
  return {
    name: KDF_NAME,
    version: ARGON2_VERSION,
    memoryKiB,
    iterations,
    parallelism: KDF_PARALLELISM,
    salt: raw.salt as string,
  };
}

/**
 * `{ v: 1, id, kind: 'passkey-prf', credentialId, nonce, wrappedKey }` or, when `accepted` holds it,
 * `{ v: 1, id, kind: 'passphrase', kdf, nonce, wrappedKey }` (`credentialId` absent or null). A known kind outside
 * `accepted` answers 400 `SlotKindNotSupported`; a weak `kdf` 400 `KdfParametersTooWeak`; every other deviation 400
 * `EncryptedSecretInvalid`. A `passkey-prf` slot carries no `kdf`.
 */
export function parseSlot(raw: unknown, accepted: ReadonlySet<string> = ACCEPTED_SLOT_KINDS): ParsedSlot {
  if (!isPlainObject(raw) || raw.v !== ENCRYPTED_SECRET_FORMAT_VERSION) {
    invalid();
  }
  const kind = raw.kind;
  if (typeof kind !== 'string' || !ALL_SLOT_KINDS.has(kind)) {
    invalid();
  }
  if (!accepted.has(kind)) {
    throw walletError(400, 'SlotKindNotSupported');
  }
  let credentialId: string | null = null;
  let kdf: KdfParams | null = null;
  if (kind === 'passkey-prf') {
    if (raw.kdf !== undefined) {
      invalid();
    }
    const credential = raw.credentialId;
    if (
      typeof credential !== 'string' ||
      credential.length > MAX_CREDENTIAL_ID_LENGTH ||
      !decodeBase64Url(credential)
    ) {
      invalid();
    }
    credentialId = credential;
  } else {
    if (raw.credentialId !== undefined && raw.credentialId !== null) {
      invalid();
    }
    kdf = parseKdf(raw.kdf);
  }
  return {
    id: parseSecretId(raw.id),
    kind: kind as SlotKind,
    credentialId,
    kdf,
    nonce: bytesOf(raw.nonce, NONCE_BYTES, NONCE_BYTES),
    wrappedKey: bytesOf(raw.wrappedKey, WRAPPED_KEY_BYTES, WRAPPED_KEY_BYTES),
  };
}

/**
 * 1 to {@link MAX_SLOTS_PER_SECRET} slots with distinct ids, distinct passkeys, and at most one `passphrase` slot; 400
 * `EncryptedSecretInvalid` otherwise.
 */
export function parseSlots(raw: unknown, accepted: ReadonlySet<string> = ACCEPTED_SLOT_KINDS): ParsedSlot[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SLOTS_PER_SECRET) {
    invalid();
  }
  const slots = raw.map((slot) => parseSlot(slot, accepted));
  if (
    new Set(slots.map((slot) => slot.id)).size !== slots.length ||
    // A passphrase slot has no passkey (null): a second one counts as the same key.
    new Set(slots.map((slot) => slot.credentialId)).size !== slots.length
  ) {
    invalid();
  }
  return slots;
}
