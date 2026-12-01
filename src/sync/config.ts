import { WalletEnvironment, parseEnvironment } from '../config/environment';

/**
 * Configuration of the sync service, read from environment variables only. Nothing here has a default that points at
 * a server: every endpoint is set by the infrastructure. Error messages name the variable, never its value, because a
 * value may carry credentials.
 */
export type SyncConfig = {
  environment: WalletEnvironment;
  /** Connection of the sync service's own database role (`wallet_sync`). */
  databaseUrl: string;
  health: { host: string; port: number };
  /** A job without a success for this long makes `/health` answer 503 (at least three of its intervals). */
  staleAfterMs: number;
};

export type Env = Readonly<Record<string, string | undefined>>;

export function requireVariable(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

export function integerVariable(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw.trim());
  if (!/^-?[0-9]+$/.test(raw.trim()) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function readSyncConfig(env: Env = process.env): SyncConfig {
  const environment = parseEnvironment(env.ENVIRONMENT);
  const databaseUrl = requireVariable(env, 'SYNC_DATABASE_URL');
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) {
    throw new Error('SYNC_DATABASE_URL must be a postgres:// URL');
  }
  const host = env.SYNC_HEALTH_HOST?.trim() || '0.0.0.0';
  // 0 lets the system pick a free port (tests).
  const port = integerVariable(env, 'SYNC_HEALTH_PORT', 3001, 0, 65535);
  const staleAfterMs = integerVariable(env, 'SYNC_STALE_AFTER_SECONDS', 120, 10, 86400) * 1000;
  return { environment, databaseUrl, health: { host, port }, staleAfterMs };
}
