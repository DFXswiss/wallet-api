/**
 * The two server secrets of the e-mail login (feature `emailPasswordLogin`, README.md "E-mail login"), from the
 * environment variables of the deployment, never from the versioned configuration files:
 *
 * - `WALLET_EMAIL_LOOKUP_SECRET`: the key of `email_key`, the HMAC-SHA-256 of the normalised e-mail address that finds
 *   an account, and of the salt of the stand-in parameters `prelogin` answers for an unknown address.
 * - `WALLET_EMAIL_VERIFIER_SECRET`: the key of `verifier`, the HMAC-SHA-256 of the login proof.
 *
 * Both or neither: without them the e-mail routes answer 503 `EmailLoginNotConfigured` (also while the feature is on),
 * and nothing else changes. One alone, one shorter than 32 characters, two equal ones, or one equal to
 * `WALLET_SESSION_SECRET` stops boot. Changing either makes every stored e-mail account unreachable (a changed lookup
 * secret finds no account, a changed verifier secret matches no proof); their seeds stay recoverable with the recovery
 * words only.
 */
export const EMAIL_LOOKUP_SECRET_VARIABLE = 'WALLET_EMAIL_LOOKUP_SECRET';
export const EMAIL_VERIFIER_SECRET_VARIABLE = 'WALLET_EMAIL_VERIFIER_SECRET';
export const MIN_EMAIL_LOGIN_SECRET_LENGTH = 32;

export type EmailLoginSecrets = { lookup: string; verifier: string };

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

/** The two secrets, or undefined when neither is set; throws (stops boot) for every other combination it refuses. */
export function readEmailLoginSecrets(config: Record<string, unknown>): EmailLoginSecrets | undefined {
  const lookup = config[EMAIL_LOOKUP_SECRET_VARIABLE];
  const verifier = config[EMAIL_VERIFIER_SECRET_VARIABLE];
  if (!isSet(lookup) && !isSet(verifier)) {
    return undefined;
  }
  if (typeof lookup !== 'string' || typeof verifier !== 'string' || !isSet(lookup) || !isSet(verifier)) {
    throw new Error(
      `${EMAIL_LOOKUP_SECRET_VARIABLE} and ${EMAIL_VERIFIER_SECRET_VARIABLE} are set together or not at all`,
    );
  }
  if (lookup.length < MIN_EMAIL_LOGIN_SECRET_LENGTH || verifier.length < MIN_EMAIL_LOGIN_SECRET_LENGTH) {
    throw new Error(
      `${EMAIL_LOOKUP_SECRET_VARIABLE} and ${EMAIL_VERIFIER_SECRET_VARIABLE} must contain at least ` +
        `${MIN_EMAIL_LOGIN_SECRET_LENGTH} characters`,
    );
  }
  if (lookup === verifier || lookup === config.WALLET_SESSION_SECRET || verifier === config.WALLET_SESSION_SECRET) {
    throw new Error(
      `${EMAIL_LOOKUP_SECRET_VARIABLE}, ${EMAIL_VERIFIER_SECRET_VARIABLE} and WALLET_SESSION_SECRET must differ`,
    );
  }
  return { lookup, verifier };
}
