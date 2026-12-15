import { ConfigService } from '@nestjs/config';
import { schnorr } from '@noble/curves/secp256k1';
import { EmailLoginKeys } from '../../src/email-login/email-login.keys';

export const SESSION_SECRET = 'email-login-test-session-secret-32-chars';
export const LOOKUP_SECRET = 'email-login-test-lookup-secret-of-32-chars';
export const VERIFIER_SECRET = 'email-login-test-verifier-secret-32-chars';

/** The variables of an instance with the e-mail login configured (or, with `configured` false, without its secrets). */
export function emailLoginConfig(configured = true): Record<string, string> {
  return {
    WALLET_SESSION_SECRET: SESSION_SECRET,
    ...(configured ? { WALLET_EMAIL_LOOKUP_SECRET: LOOKUP_SECRET, WALLET_EMAIL_VERIFIER_SECRET: VERIFIER_SECRET } : {}),
  };
}

/** A stub, not `new ConfigService(...)`: ConfigService prefers process.env. */
export function configOf(values: Record<string, string>): ConfigService {
  return { get: (key: string) => values[key] } as ConfigService;
}

export function emailLoginKeys(configured = true): EmailLoginKeys {
  return new EmailLoginKeys(configOf(emailLoginConfig(configured)));
}

/** A login proof: 32 bytes of `fill`, base64url (43 characters). */
export const proof = (fill = 1) => Buffer.alloc(32, fill).toString('base64url');

/** A confirmation private key (32 bytes of `fill`, a valid secp256k1 scalar for 1 to 255) as the device derives one. */
export const confirmPrivateKey = (fill = 1) => Buffer.alloc(32, fill);

/** Its BIP340 x-only public key, base64url: the `confirmKey` of a registration or a password change. */
export const confirmKey = (fill = 1) =>
  Buffer.from(schnorr.getPublicKey(confirmPrivateKey(fill))).toString('base64url');
