import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { EntityManager } from 'typeorm';
import { walletError } from '../common/wallet-error';

export const WALLET_SESSION_ISSUER = 'wallet-api';
export const WALLET_SESSION_AUDIENCE = 'wallet';
export const WALLET_SESSION_TTL_SECONDS = 12 * 60 * 60;
/**
 * The idle limit of a session's reload secret (README.md, "Reload secret"; SEC-260): once a session has had no use for
 * this long (its sign-in or the app's activity signal, `POST /v1/wallet/session/activity`; requests a page sends without
 * its user do not count), its reload secret is erased and never handed out again, so a page reload needs
 * the passkey. 15 minutes, the idle lock of the passkey wallet (decision E-07 of M-07 in DFXswiss/app). The absolute
 * limit stays {@link WALLET_SESSION_TTL_SECONDS}.
 */
export const WALLET_SESSION_IDLE_SECONDS = 15 * 60;
/**
 * How often the activity signal writes the last use of a session at most: a signal within this time of the last
 * written use writes nothing, so a session costs at most one write per minute, and the idle time is measured to
 * within this step. Must stay well below {@link WALLET_SESSION_IDLE_SECONDS}.
 */
export const WALLET_SESSION_TOUCH_SECONDS = 60;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type WalletSessionClaims = {
  sub: string;
  iss: string;
  aud: string;
  iat: number;
  /** The `wallet_session` row of this token. */
  jti: string;
};

/**
 * Inserts the `wallet_session` row of a new token: issued now and expiring after {@link WALLET_SESSION_TTL_SECONDS},
 * both in database time. Rows of the account that expired are deleted on the way, so the table holds at most the live
 * sessions of each account plus the ones that expired since its last sign-in. The reload secrets of the account's live
 * sessions that were idle for {@link WALLET_SESSION_IDLE_SECONDS} (`$3`) are erased on the way as well. The new row's
 * last use (`last_used_at`) is its sign-in.
 */
export const OPEN_SESSION_SQL = `
WITH "swept" AS (
  DELETE FROM "wallet_session" WHERE "wallet_account_id" = $1 AND "expires_at" <= now()
), "idle" AS (
  UPDATE "wallet_session" SET "reload_secret" = NULL
  WHERE "wallet_account_id" = $1 AND "reload_secret" IS NOT NULL AND "expires_at" > now()
    AND "last_used_at" <= now() - make_interval(secs => $3)
)
INSERT INTO "wallet_session" ("wallet_account_id", "expires_at")
VALUES ($1, now() + make_interval(secs => $2))
RETURNING "id"`;

/**
 * Ends every live session of an account in database time and erases their reload secrets; a passkey revocation runs
 * it in its transaction.
 */
export const END_ACCOUNT_SESSIONS_SQL = `
UPDATE "wallet_session" SET "revoked_at" = now(), "reload_secret" = NULL
WHERE "wallet_account_id" = $1 AND "revoked_at" IS NULL`;

@Injectable()
export class SessionService implements OnModuleInit {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    const secret = this.config.get<string>('WALLET_SESSION_SECRET');
    if (!secret || secret.length < 32) {
      throw new Error('WALLET_SESSION_SECRET must contain at least 32 characters');
    }
  }

  /**
   * Opens a session of the account: stores its `wallet_session` row through `manager` (inside the caller's transaction,
   * so a failed sign-in leaves no row) and signs a token whose `jti` names that row. `POST /v1/wallet/logout` ends it.
   */
  async issue(walletAccountId: string, manager: EntityManager): Promise<string> {
    const rows = (await manager.query(OPEN_SESSION_SQL, [
      walletAccountId,
      WALLET_SESSION_TTL_SECONDS,
      WALLET_SESSION_IDLE_SECONDS,
    ])) as {
      id: string;
    }[];
    return this.sign(walletAccountId, rows[0].id);
  }

  /** Signs a token for the stored session `sessionId`; {@link issue} stores the row first. */
  sign(walletAccountId: string, sessionId: string): string {
    return this.jwt.sign(
      { sub: walletAccountId },
      {
        secret: this.config.get<string>('WALLET_SESSION_SECRET'),
        issuer: WALLET_SESSION_ISSUER,
        audience: WALLET_SESSION_AUDIENCE,
        expiresIn: WALLET_SESSION_TTL_SECONDS,
        jwtid: sessionId,
        algorithm: 'HS256',
      },
    );
  }

  /** Checks signature, issuer, audience and expiry. A token without a session id (`jti`) is refused. */
  async verify(token: string): Promise<WalletSessionClaims> {
    try {
      const payload = await this.jwt.verifyAsync<Record<string, unknown>>(token, {
        secret: this.config.get<string>('WALLET_SESSION_SECRET'),
        issuer: WALLET_SESSION_ISSUER,
        audience: WALLET_SESSION_AUDIENCE,
        algorithms: ['HS256'],
      });
      if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
        throw walletError(401, 'SessionInvalid');
      }
      if (typeof payload.iat !== 'number' || !Number.isSafeInteger(payload.iat)) {
        throw walletError(401, 'SessionInvalid');
      }
      if (typeof payload.jti !== 'string' || !UUID_PATTERN.test(payload.jti)) {
        throw walletError(401, 'SessionInvalid');
      }
      return {
        sub: payload.sub,
        iss: WALLET_SESSION_ISSUER,
        aud: WALLET_SESSION_AUDIENCE,
        iat: payload.iat,
        jti: payload.jti,
      };
    } catch {
      throw walletError(401, 'SessionInvalid');
    }
  }
}
