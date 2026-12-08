import { createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, KeyObject } from 'node:crypto';
import {
  CREDENTIAL_SEAL_VERSION,
  DFX_CREDENTIAL_PATTERN,
  SEAL_HEADER_BYTES,
  SEAL_TAG_BYTES,
  X25519_KEY_BYTES,
  credentialKeyId,
  rawPublicKey,
  sealAssociatedData,
  sealKey,
} from '../../dfx-history/credential-seal';

/** The DER prefix of an X25519 private key (PKCS #8) before its 32 raw bytes. */
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

/**
 * The private key of the sync service for the sealed DFX history credentials (format: src/dfx-history/credential-seal.ts).
 * This is the only code of the repository that opens a ciphertext, and it opens only this format: a credential that
 * wallet-api sealed to this key for one wallet account. It cannot open an imported seed or any other secret of the
 * database, whose keys never reach the service (CONTRIBUTING.md, "Imported seeds: device-encrypted ciphertext only").
 */
export class CredentialBox {
  readonly keyId: string;
  private readonly publicRaw: Buffer;

  private constructor(private readonly privateKey: KeyObject) {
    const publicKey = createPublicKey(privateKey);
    this.publicRaw = rawPublicKey(publicKey);
    this.keyId = credentialKeyId(publicKey);
  }

  /** The box of a private key given as its 32 raw bytes in base64url; an error otherwise (it never names the value). */
  static fromEncoded(encoded: string, name: string): CredentialBox {
    const raw = Buffer.from(encoded, 'base64url');
    if (raw.length !== X25519_KEY_BYTES || raw.toString('base64url') !== encoded) {
      throw new Error(`${name} must be a 32-byte X25519 private key in base64url`);
    }
    return new CredentialBox(
      createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, raw]), format: 'der', type: 'pkcs8' }),
    );
  }

  /** The public key wallet-api seals to, raw in base64url (its variable `WALLET_DFX_CREDENTIAL_PUBLIC_KEY`). */
  publicKey(): string {
    return this.publicRaw.toString('base64url');
  }

  /** The credential sealed for the wallet account, or undefined when it does not open as such. */
  open(sealed: Buffer, walletAccountId: string): string | undefined {
    if (sealed.length <= SEAL_HEADER_BYTES + SEAL_TAG_BYTES || sealed[0] !== CREDENTIAL_SEAL_VERSION) {
      return undefined;
    }
    const ephemeral = sealed.subarray(1, 1 + X25519_KEY_BYTES);
    const nonce = sealed.subarray(1 + X25519_KEY_BYTES, SEAL_HEADER_BYTES);
    const ciphertext = sealed.subarray(SEAL_HEADER_BYTES, sealed.length - SEAL_TAG_BYTES);
    const tag = sealed.subarray(sealed.length - SEAL_TAG_BYTES);
    try {
      const ephemeralKey = createPublicKey({
        key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(ephemeral).toString('base64url') },
        format: 'jwk',
      });
      const secret = diffieHellman({ privateKey: this.privateKey, publicKey: ephemeralKey });
      const decipher = createDecipheriv('aes-256-gcm', sealKey(secret, ephemeral, this.publicRaw), nonce);
      decipher.setAAD(sealAssociatedData(ephemeral, walletAccountId));
      decipher.setAuthTag(tag);
      const credential = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      return DFX_CREDENTIAL_PATTERN.test(credential) ? credential : undefined;
    } catch {
      return undefined;
    }
  }
}
