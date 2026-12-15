import { schnorr } from '@noble/curves/secp256k1';
import { walletError } from '../common/wallet-error';
import {
  ARGON2_VERSION,
  KDF_NAME,
  KDF_PARALLELISM,
  KdfParams,
  MIN_KDF_ITERATIONS,
  MIN_KDF_MEMORY_KIB,
  MIN_KDF_SALT_BYTES,
  decodeBase64Url,
} from '../encrypted-secret/encrypted-secret.format';

/**
 * The request values of the e-mail login (README.md, "E-mail login"). Pure computation: nothing here reaches anything
 * but memory, and nothing here derives a key from a password (the device does that).
 */

/** The longest e-mail address in characters (Unicode code points), after {@link normalizeEmail}. */
export const MAX_EMAIL_LENGTH = 254;
/**
 * An address after {@link normalizeEmail}, exactly as the client library checks it (`normalizeEmail` of
 * `@dfx.swiss/wallet`), so both refuse the same addresses: one `@` with at least one character before it, and after it
 * at least two dot-separated, non-empty labels (`local@domain.tld`). Other characters (an internationalised address)
 * are allowed: the address is only ever the input of an HMAC.
 */
const EMAIL_PATTERN = /^[^@]+@[^@.]+(\.[^@.]+)+$/u;
/** White space or a control character anywhere in the address. */
const EMAIL_FORBIDDEN = /[\s\p{Cc}]/u;

/** The login proof the device derives from the password: 32 bytes, base64url without padding. */
export const LOGIN_PROOF_BYTES = 32;

/** The longest wallet name, in characters. */
export const MAX_WALLET_NAME_LENGTH = 64;
const WALLET_NAME_PATTERN = /^[^\p{C}]+$/u;

/**
 * The parameters every new login proof uses, and the parameters `prelogin` answers for an unknown address: the floor
 * of a passphrase slot (64 MiB, 3 passes, one lane) with a 16-byte salt. A device that registers with other parameters
 * makes its account tell apart from an unknown address.
 */
export const DEFAULT_LOGIN_KDF = {
  memoryKiB: MIN_KDF_MEMORY_KIB,
  iterations: MIN_KDF_ITERATIONS,
  saltBytes: MIN_KDF_SALT_BYTES,
} as const;

/** In Unicode NFC, trimmed, in lower case (the client's order): one account per address, however the user typed it. */
export function normalizeEmail(raw: string): string {
  return raw.normalize('NFC').trim().toLowerCase();
}

/**
 * The normalised address of a request; 400 `EmailInvalid` for anything that is no address: no text, more than
 * {@link MAX_EMAIL_LENGTH} code points, white space or a control character inside, or not `local@domain.tld`.
 */
export function parseEmail(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw walletError(400, 'EmailInvalid');
  }
  const email = normalizeEmail(raw);
  if ([...email].length > MAX_EMAIL_LENGTH || EMAIL_FORBIDDEN.test(email) || !EMAIL_PATTERN.test(email)) {
    throw walletError(400, 'EmailInvalid');
  }
  return email;
}

/** The 32 bytes of a login proof; 400 `LoginProofInvalid` for anything else (also a non-canonical base64url text). */
export function parseLoginProof(raw: unknown): Buffer {
  const bytes = decodeBase64Url(raw);
  if (!bytes || bytes.length !== LOGIN_PROOF_BYTES) {
    throw walletError(400, 'LoginProofInvalid');
  }
  return bytes;
}

/** The confirmation key: a BIP340 x-only public key, 32 bytes, base64url without padding. */
export const CONFIRM_KEY_BYTES = 32;

/**
 * The confirmation key of a registration or a password change (README.md, "E-mail login", "Transaction confirmation"):
 * exactly 32 bytes in canonical base64url that are the x coordinate of a point of secp256k1 (BIP340 `lift_x`); 400
 * `ConfirmKeyInvalid` for anything else. Only a public key: this service derives no key.
 */
export function parseConfirmKey(raw: unknown): Buffer {
  const bytes = decodeBase64Url(raw);
  if (!bytes || bytes.length !== CONFIRM_KEY_BYTES) {
    throw walletError(400, 'ConfirmKeyInvalid');
  }
  try {
    schnorr.utils.lift_x(BigInt(`0x${bytes.toString('hex')}`));
  } catch {
    throw walletError(400, 'ConfirmKeyInvalid');
  }
  return bytes;
}

/**
 * The optional wallet name of a registration: absent, or 1 to {@link MAX_WALLET_NAME_LENGTH} characters without
 * control characters after trimming; 400 `WalletNameInvalid` otherwise. This service stores no wallet name (the device
 * keeps it, as for a passkey wallet), so the value is only checked.
 */
export function parseWalletName(raw: unknown): void {
  if (raw === undefined) {
    return;
  }
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (name.length === 0 || [...name].length > MAX_WALLET_NAME_LENGTH || !WALLET_NAME_PATTERN.test(name)) {
    throw walletError(400, 'WalletNameInvalid');
  }
}

/** A key derivation in its canonical field order (`name, version, memoryKiB, iterations, parallelism, salt`). */
export function kdfView(kdf: Record<string, unknown>): KdfParams {
  return {
    name: kdf.name,
    version: kdf.version,
    memoryKiB: kdf.memoryKiB,
    iterations: kdf.iterations,
    parallelism: kdf.parallelism,
    salt: kdf.salt,
  } as KdfParams;
}

/** The default parameters with `salt` (base64url), in canonical order. */
export function defaultKdf(salt: string): KdfParams {
  return {
    name: KDF_NAME,
    version: ARGON2_VERSION,
    memoryKiB: DEFAULT_LOGIN_KDF.memoryKiB,
    iterations: DEFAULT_LOGIN_KDF.iterations,
    parallelism: KDF_PARALLELISM,
    salt,
  };
}
