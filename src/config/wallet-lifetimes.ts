import type { WalletEnvironment } from './environment';
import { ENVIRONMENT_CONFIGS } from './environments';

// The lifetimes of short-lived challenges and of a prepared payment of a key set, settings of the deployment in whole
// seconds (README.md, "Configuration"). They are no switches: every environment has a value.
// - `transactionConfirmationSeconds`: the challenge of a transaction confirmation (`confirm/begin`), of a passkey and of
//   the password of an e-mail account alike;
// - `keyProofChallengeSeconds`: the challenge a key signs to bind its registration (README.md, "Hardware wallets");
// - `keySetPaymentSeconds`: a prepared payment of a 2-of-3 key set, whose signers take turns (README.md, "DFX Ultra").
export const WALLET_LIFETIMES = [
  'transactionConfirmationSeconds',
  'keyProofChallengeSeconds',
  'keySetPaymentSeconds',
] as const;

export type WalletLifetime = (typeof WALLET_LIFETIMES)[number];

export type WalletLifetimeSeconds = Readonly<Record<WalletLifetime, number>>;

/** Shortest and longest lifetime accepted, in seconds. */
export const MIN_LIFETIME_SECONDS = 10;
export const MAX_LIFETIME_SECONDS = 3600;

// The variables a local or isolated stack may shorten a lifetime with, so a test sees one expire (the full-stack harness
// of DFXswiss/app). Like `WALLET_LOC_PROFILE` they are allowed only on `loc`; a value elsewhere stops boot.
export const LIFETIME_VARIABLES: Readonly<Record<WalletLifetime, string>> = Object.freeze({
  transactionConfirmationSeconds: 'WALLET_CONFIRMATION_LIFETIME_SECONDS',
  keyProofChallengeSeconds: 'WALLET_KEY_PROOF_LIFETIME_SECONDS',
  keySetPaymentSeconds: 'WALLET_KEY_SET_PAYMENT_LIFETIME_SECONDS',
});

function isLifetime(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_LIFETIME_SECONDS &&
    value <= MAX_LIFETIME_SECONDS
  );
}

// Checks one record: exactly the known lifetimes, each in range. Anything else stops boot.
export function parseWalletLifetimes(value: unknown, source: string): WalletLifetimeSeconds {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${source}: walletLifetimes must be an object`);
  }
  const record = value as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((key) => !(WALLET_LIFETIMES as readonly string[]).includes(key));
  if (unknownKeys.length > 0) {
    throw new Error(`${source}: unknown wallet lifetimes ${unknownKeys.join(', ')}`);
  }
  const lifetimes = {} as Record<WalletLifetime, number>;
  for (const name of WALLET_LIFETIMES) {
    const seconds = Object.hasOwn(record, name) ? record[name] : undefined;
    if (!isLifetime(seconds)) {
      throw new Error(
        `${source}: walletLifetimes.${name} must be whole seconds from ${MIN_LIFETIME_SECONDS} to ${MAX_LIFETIME_SECONDS}`,
      );
    }
    lifetimes[name] = seconds;
  }
  return Object.freeze(lifetimes);
}

/**
 * The lifetimes of the process: those of the configuration file of `profile`, on `loc` with the variables of
 * {@link LIFETIME_VARIABLES}. Throws (boot stops) for a set variable outside `loc` and for one that is no whole number in
 * range; the message names the variable, not the value.
 */
export function readWalletLifetimes(
  profile: WalletEnvironment,
  environment: WalletEnvironment,
  env: Readonly<Record<string, unknown>>,
): WalletLifetimeSeconds {
  const source = `src/config/environments/${profile}.ts`;
  const lifetimes: Record<WalletLifetime, number> = {
    ...parseWalletLifetimes(ENVIRONMENT_CONFIGS[profile].walletLifetimes, source),
  };
  for (const name of WALLET_LIFETIMES) {
    const variable = LIFETIME_VARIABLES[name];
    const raw = env[variable];
    if (raw === undefined || raw === '') {
      continue;
    }
    if (environment !== 'loc') {
      throw new Error(`${variable} is allowed only when ENVIRONMENT is loc`);
    }
    const seconds = /^[0-9]{1,5}$/.test(String(raw)) ? Number(raw) : undefined;
    if (!isLifetime(seconds)) {
      throw new Error(`${variable} must be whole seconds from ${MIN_LIFETIME_SECONDS} to ${MAX_LIFETIME_SECONDS}`);
    }
    lifetimes[name] = seconds;
  }
  return Object.freeze(lifetimes);
}

// The lifetimes of the running process, read once when the application starts (WalletConfigModule).
export class WalletLifetimes {
  private readonly lifetimes: WalletLifetimeSeconds;

  constructor(lifetimes: WalletLifetimeSeconds) {
    this.lifetimes = parseWalletLifetimes(lifetimes, 'WalletLifetimes');
  }

  seconds(name: WalletLifetime): number {
    return this.lifetimes[name];
  }
}
