import { readEmailLoginSecrets } from './email-login-secrets';
import { WalletFamilySwitches, readWalletFamilies } from './wallet-families';
import { readWalletFeatures } from './wallet-features';
import { readWalletLifetimes } from './wallet-lifetimes';
import { readWalletLookups } from './wallet-lookups';
import { readWalletNetworks } from './wallet-networks';

export const WALLET_ENVIRONMENTS = ['prd', 'stg', 'dev', 'loc'] as const;

export type WalletEnvironment = (typeof WALLET_ENVIRONMENTS)[number];

export function parseEnvironment(value: unknown): WalletEnvironment {
  if (typeof value === 'string' && (WALLET_ENVIRONMENTS as readonly string[]).includes(value)) {
    return value as WalletEnvironment;
  }
  throw new Error('ENVIRONMENT must be one of prd, stg, dev, or loc');
}

/**
 * The test profile of a local run (README.md, "Configuration"): with `ENVIRONMENT=loc`, `WALLET_LOC_PROFILE=dev` or
 * `stg` gives a local or isolated stack (the full-stack harness of DFXswiss/app) the relying parties, the CORS origins,
 * and the switch file (`src/config/environments/<profile>.ts`) of that hosted environment, while everything else stays
 * `loc`: above all its Bitcoin networks (`bitcoinBlockchainsOf`, regtest and testnet4 included) with the network
 * switches of `loc.ts` (`readWalletNetworks`), and every rule that names `loc`. On any other environment a set value stops boot, so a hosted environment never runs with a profile.
 */
export const LOC_PROFILE_VARIABLE = 'WALLET_LOC_PROFILE';
export const LOC_PROFILES = ['dev', 'stg'] as const;

/**
 * The environment whose switch file, relying parties, and CORS origins apply: the profile of `WALLET_LOC_PROFILE` on
 * `loc`, else `ENVIRONMENT` itself. Unset or empty means no profile. Throws (boot stops) for a profile outside `loc` and
 * for any value but `dev` and `stg`; the message names the variable, not the value.
 */
export function profileEnvironment(env: Readonly<Record<string, unknown>>): WalletEnvironment {
  const environment = parseEnvironment(env.ENVIRONMENT);
  const profile = env[LOC_PROFILE_VARIABLE];
  if (profile === undefined || profile === '') {
    return environment;
  }
  if (environment !== 'loc') {
    throw new Error(`${LOC_PROFILE_VARIABLE} is allowed only when ENVIRONMENT is loc`);
  }
  if (typeof profile !== 'string' || !(LOC_PROFILES as readonly string[]).includes(profile)) {
    throw new Error(`${LOC_PROFILE_VARIABLE} must be dev or stg`);
  }
  return profile as WalletEnvironment;
}

/** `profileEnvironment` of the values a `ConfigService` (or any getter) answers. */
export function profileEnvironmentOf(config: { get(name: string): unknown }): WalletEnvironment {
  return profileEnvironment({
    ENVIRONMENT: config.get('ENVIRONMENT'),
    [LOC_PROFILE_VARIABLE]: config.get(LOC_PROFILE_VARIABLE),
  });
}

export type WalletRuntimeConfig = {
  environment: WalletEnvironment;
  /** The environment of the switches, relying parties, and CORS origins (`profileEnvironment`). */
  profile: WalletEnvironment;
  databaseUrl: string;
  sessionSecret: string;
  port: number;
  walletFamilies: WalletFamilySwitches;
};

export function readWalletRuntimeConfig(env: NodeJS.ProcessEnv = process.env): WalletRuntimeConfig {
  const environment = parseEnvironment(env.ENVIRONMENT);
  const profile = profileEnvironment(env);
  const databaseUrl = env.DATABASE_URL;
  const sessionSecret = env.WALLET_SESSION_SECRET;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }
  if (!sessionSecret || sessionSecret.length < 32) {
    throw new Error('WALLET_SESSION_SECRET must contain at least 32 characters');
  }
  const parsedPort = env.PORT ? Number(env.PORT) : 3000;
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  const walletFamilies = readWalletFamilies(profile);
  readWalletLookups(profile);
  readWalletFeatures(profile);
  // The networks of a local run stay those of loc, so their switches come from the file of ENVIRONMENT itself.
  readWalletNetworks(environment);
  readWalletLifetimes(profile, environment, env);
  return { environment, profile, databaseUrl, sessionSecret, port: parsedPort, walletFamilies };
}

export function isKnownEnvironment(value: unknown): value is WalletEnvironment {
  return typeof value === 'string' && (WALLET_ENVIRONMENTS as readonly string[]).includes(value);
}

export function validateEnvironment(config: Record<string, unknown>): Record<string, unknown> {
  const profile = profileEnvironment(config);
  readWalletFamilies(profile);
  readWalletLookups(profile);
  readWalletFeatures(profile);
  readWalletNetworks(parseEnvironment(config.ENVIRONMENT));
  readWalletLifetimes(profile, parseEnvironment(config.ENVIRONMENT), config);
  if (typeof config.DATABASE_URL !== 'string' || config.DATABASE_URL.length === 0) {
    throw new Error('DATABASE_URL is required');
  }
  if (typeof config.WALLET_SESSION_SECRET !== 'string' || config.WALLET_SESSION_SECRET.length < 32) {
    throw new Error('WALLET_SESSION_SECRET must contain at least 32 characters');
  }
  // The secrets of the e-mail login: optional, but a malformed pair stops boot.
  readEmailLoginSecrets(config);
  return config;
}
