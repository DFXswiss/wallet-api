import { ConfigService } from '@nestjs/config';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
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

/** The Ed25519 confirmation key a device derives from a password, here from the 32-byte seed of `fill`. */
export const confirmPrivateKey = (fill = 1) =>
  createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, fill)]),
    format: 'der',
    type: 'pkcs8',
  });

/** Its public key (32 raw bytes, base64url): the `confirmPublicKey` of a registration or a sign-in. */
export const confirmPublicKey = (fill = 1) =>
  createPublicKey(confirmPrivateKey(fill)).export({ format: 'jwk' }).x as string;

/** The signature (base64url) of `message` with the confirmation key of `fill`. */
export const confirmSignature = (message: Buffer, fill = 1) =>
  sign(null, message, confirmPrivateKey(fill)).toString('base64url');
