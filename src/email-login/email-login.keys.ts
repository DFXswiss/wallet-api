import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { walletError } from '../common/wallet-error';
import {
  EMAIL_LOOKUP_SECRET_VARIABLE,
  EMAIL_VERIFIER_SECRET_VARIABLE,
  readEmailLoginSecrets,
} from '../config/email-login-secrets';
import { DEFAULT_LOGIN_KDF } from './email-login.format';

/** Label of the key of the stand-in salts, derived from the lookup secret so it is no `email_key`. */
const FAKE_SALT_LABEL = 'wallet-api e-mail login stand-in salt v1';
/** Bytes of an HMAC-SHA-256: `email_key` and `verifier`. */
export const EMAIL_HMAC_BYTES = 32;

function hmac(key: Buffer | string, data: Buffer | string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/**
 * The keyed hashes of the e-mail login (README.md, "E-mail login"), under the two secrets of
 * `src/config/email-login-secrets.ts`. Only HMAC-SHA-256 and a constant-time comparison: this service derives no key
 * from a password and holds nothing that could open a seed.
 *
 * - `emailKey`: HMAC-SHA-256 of the normalised address under `WALLET_EMAIL_LOOKUP_SECRET`; the only form of the address
 *   the database holds.
 * - `verifierOf`: HMAC-SHA-256 of the login proof under `WALLET_EMAIL_VERIFIER_SECRET`; a copy of the database alone
 *   cannot test a guess against it.
 * - `fakeSalt`: the salt of the stand-in parameters of an unknown address, the first 16 bytes of an HMAC of its
 *   `email_key` under a key derived from the lookup secret: the same address always gets the same salt.
 *
 * Nothing here logs an address, a proof or a verifier.
 */
@Injectable()
export class EmailLoginKeys {
  private readonly keys: { lookup: string; fakeSalt: Buffer; verifier: string } | undefined;
  /** What a proof is compared with when no account has the address, so both paths do the same work. */
  private readonly standIn = randomBytes(EMAIL_HMAC_BYTES);

  constructor(config: ConfigService) {
    const secrets = readEmailLoginSecrets({
      [EMAIL_LOOKUP_SECRET_VARIABLE]: config.get<string>(EMAIL_LOOKUP_SECRET_VARIABLE),
      [EMAIL_VERIFIER_SECRET_VARIABLE]: config.get<string>(EMAIL_VERIFIER_SECRET_VARIABLE),
      WALLET_SESSION_SECRET: config.get<string>('WALLET_SESSION_SECRET'),
    });
    this.keys = secrets && {
      lookup: secrets.lookup,
      fakeSalt: hmac(secrets.lookup, FAKE_SALT_LABEL),
      verifier: secrets.verifier,
    };
  }

  /** 503 `EmailLoginNotConfigured` while the two secrets are not set. */
  assertConfigured(): void {
    if (!this.keys) {
      throw walletError(503, 'EmailLoginNotConfigured');
    }
  }

  emailKey(email: string): Buffer {
    return hmac(this.configured().lookup, email);
  }

  verifierOf(proof: Buffer): Buffer {
    return hmac(this.configured().verifier, proof);
  }

  /** The stand-in salt of an unknown address, base64url (as long as the salt of every new login proof). */
  fakeSalt(emailKey: Buffer): string {
    return hmac(this.configured().fakeSalt, emailKey).subarray(0, DEFAULT_LOGIN_KDF.saltBytes).toString('base64url');
  }

  /**
   * Whether `proof` matches the stored verifier, compared in constant time. Without a stored verifier (no account has
   * the address) the proof is compared with a random stand-in all the same, so a wrong proof and an unknown address
   * take the same work, and the answer is false.
   */
  verifies(proof: Buffer, stored: Buffer | undefined): boolean {
    const computed = this.verifierOf(proof);
    const known = stored !== undefined && stored.length === EMAIL_HMAC_BYTES;
    const equal = timingSafeEqual(computed, known ? stored : this.standIn);
    return known && equal;
  }

  private configured(): { lookup: string; fakeSalt: Buffer; verifier: string } {
    this.assertConfigured();
    return this.keys as { lookup: string; fakeSalt: Buffer; verifier: string };
  }
}
