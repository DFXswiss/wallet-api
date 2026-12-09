import {
  createCipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  KeyObject,
  randomBytes,
} from 'node:crypto';

/**
 * The sealed DFX history credential (README.md, "DFX history"). wallet-api seals the credential the user hands in to the
 * public X25519 key of the sync service and stores only the sealed bytes (`dfx_link.credential`); it cannot open them
 * again. Only the sync service holds the private key (src/sync/dfx/credential-box.ts).
 *
 * Format version 1, `version (1) | ephemeral public key (32) | nonce (12) | AES-256-GCM ciphertext | tag (16)`. The key
 * is HKDF-SHA256 over the X25519 secret of a fresh ephemeral key and the recipient key, salt `ephemeral | recipient`,
 * info {@link CREDENTIAL_SEAL_INFO}. The associated data is `version | ephemeral public key | wallet account id`, so a
 * sealed credential opens only for the account it was stored for.
 */
export const CREDENTIAL_SEAL_VERSION = 1;
export const CREDENTIAL_SEAL_INFO = 'wallet-api dfx-history credential v1';
export const X25519_KEY_BYTES = 32;
export const SEAL_NONCE_BYTES = 12;
export const SEAL_TAG_BYTES = 16;
export const SEAL_HEADER_BYTES = 1 + X25519_KEY_BYTES + SEAL_NONCE_BYTES;

/** The DER prefix of an X25519 public key (SPKI) before its 32 raw bytes. */
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

/** The history credential the DFX API issues: `dfxh_` and 32 random bytes in base64url. */
export const DFX_CREDENTIAL_PATTERN = /^dfxh_[A-Za-z0-9_-]{43}$/;

/** A public X25519 key from its 32 raw bytes in base64url; an error otherwise (it never names the value). */
export function parseX25519PublicKey(encoded: string, name: string): KeyObject {
  const raw = Buffer.from(encoded, 'base64url');
  if (raw.length !== X25519_KEY_BYTES || raw.toString('base64url') !== encoded) {
    throw new Error(`${name} must be a 32-byte X25519 public key in base64url`);
  }
  return createPublicKey({ key: Buffer.concat([SPKI_X25519_PREFIX, raw]), format: 'der', type: 'spki' });
}

/** The raw 32 bytes of an X25519 public key. */
export function rawPublicKey(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' }) as { x: string };
  return Buffer.from(jwk.x, 'base64url');
}

/** The id stored with a sealed credential: the first 8 bytes of the SHA-256 of the raw public key, hex. */
export function credentialKeyId(publicKey: KeyObject): string {
  return createHash('sha256').update(rawPublicKey(publicKey)).digest('hex').slice(0, 16);
}

/** The AES key of one sealed credential (shared by sealing and opening). */
export function sealKey(secret: Buffer, ephemeral: Buffer, recipient: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, Buffer.concat([ephemeral, recipient]), CREDENTIAL_SEAL_INFO, 32));
}

/** The associated data of one sealed credential (shared by sealing and opening). */
export function sealAssociatedData(ephemeral: Buffer, walletAccountId: string): Buffer {
  return Buffer.concat([Buffer.from([CREDENTIAL_SEAL_VERSION]), ephemeral, Buffer.from(walletAccountId, 'utf8')]);
}

/** Seals `credential` for the wallet account to the sync service's public key. */
export function sealCredential(credential: string, walletAccountId: string, recipient: KeyObject): Buffer {
  const ephemeralPair = generateKeyPairSync('x25519');
  const ephemeral = rawPublicKey(ephemeralPair.publicKey);
  const secret = diffieHellman({ privateKey: ephemeralPair.privateKey, publicKey: recipient });
  const nonce = randomBytes(SEAL_NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', sealKey(secret, ephemeral, rawPublicKey(recipient)), nonce);
  cipher.setAAD(sealAssociatedData(ephemeral, walletAccountId));
  const ciphertext = Buffer.concat([cipher.update(credential, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([CREDENTIAL_SEAL_VERSION]), ephemeral, nonce, ciphertext, cipher.getAuthTag()]);
}
