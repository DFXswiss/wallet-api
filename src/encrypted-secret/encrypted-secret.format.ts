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

/** `imported-seed`: a BIP-39 seed (README, "Imported seeds"); `private-key`: a private key (README, "Wallets"). */
export type EncryptedSecretPurpose = 'imported-seed' | 'private-key';

export type SlotKind = 'passkey-prf' | 'passphrase';

/**
 * The slot kinds the routes accept. `passphrase` is reserved in the format and the table for the separate project for
 * passkeys without PRF and answered 400 `SlotKindNotSupported` until that project enables it.
 */
export const ACCEPTED_SLOT_KINDS: ReadonlySet<string> = new Set<SlotKind>(['passkey-prf']);
const KNOWN_SLOT_KINDS: ReadonlySet<string> = new Set<SlotKind>(['passkey-prf', 'passphrase']);

/** A lower-case UUID as the device writes it (`crypto.randomUUID()`). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export type ParsedPayload = { nonce: Buffer; ciphertext: Buffer };

export type ParsedSlot = {
  id: string;
  kind: SlotKind;
  /** The WebAuthn credential id (base64url) of a `passkey-prf` slot. */
  credentialId: string;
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

/**
 * `{ v: 1, id, kind: 'passkey-prf', credentialId, nonce, wrappedKey }`. A known kind the routes do not accept yet
 * (`passphrase`) answers 400 `SlotKindNotSupported`; every other deviation 400 `EncryptedSecretInvalid`. A
 * `passkey-prf` slot carries no `kdf`.
 */
export function parseSlot(raw: unknown): ParsedSlot {
  if (!isPlainObject(raw) || raw.v !== ENCRYPTED_SECRET_FORMAT_VERSION) {
    invalid();
  }
  const kind = raw.kind;
  if (typeof kind !== 'string' || !KNOWN_SLOT_KINDS.has(kind)) {
    invalid();
  }
  if (!ACCEPTED_SLOT_KINDS.has(kind)) {
    throw walletError(400, 'SlotKindNotSupported');
  }
  if (raw.kdf !== undefined) {
    invalid();
  }
  const credentialId = raw.credentialId;
  if (
    typeof credentialId !== 'string' ||
    credentialId.length > MAX_CREDENTIAL_ID_LENGTH ||
    !decodeBase64Url(credentialId)
  ) {
    invalid();
  }
  return {
    id: parseSecretId(raw.id),
    kind: kind as SlotKind,
    credentialId,
    nonce: bytesOf(raw.nonce, NONCE_BYTES, NONCE_BYTES),
    wrappedKey: bytesOf(raw.wrappedKey, WRAPPED_KEY_BYTES, WRAPPED_KEY_BYTES),
  };
}

/**
 * 1 to {@link MAX_SLOTS_PER_SECRET} slots with distinct ids and distinct credentials; 400 `EncryptedSecretInvalid`
 * otherwise.
 */
export function parseSlots(raw: unknown): ParsedSlot[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SLOTS_PER_SECRET) {
    invalid();
  }
  const slots = raw.map(parseSlot);
  if (
    new Set(slots.map((slot) => slot.id)).size !== slots.length ||
    new Set(slots.map((slot) => slot.credentialId)).size !== slots.length
  ) {
    invalid();
  }
  return slots;
}
