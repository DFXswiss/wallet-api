import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { SessionService } from '../auth/session.service';
import { walletError } from '../common/wallet-error';

/** The length of a reload secret in bytes (the column's check, migration `1799140000000-SessionReloadSecret`). */
export const RELOAD_SECRET_BYTES = 32;

/**
 * The reload secret of one live session, created on the first call and the same on every later one (`$3` is a fresh
 * candidate that only an empty row takes). The same statement erases the reload secrets of the account's expired
 * sessions, so a secret does not outlive its session by more than the account's next call; sign-out and a passkey
 * revocation erase it themselves. No row comes back for a session that is ended, expired, missing or of another
 * account.
 */
export const RELOAD_SECRET_SQL = `
WITH "erased" AS (
  UPDATE "wallet_session" SET "reload_secret" = NULL
  WHERE "wallet_account_id" = $2 AND "reload_secret" IS NOT NULL AND "expires_at" <= now()
)
UPDATE "wallet_session" SET "reload_secret" = COALESCE("reload_secret", $3)
WHERE "id" = $1 AND "wallet_account_id" = $2 AND "revoked_at" IS NULL AND "expires_at" > now()
RETURNING "reload_secret"`;

export type ReloadSecretAnswer = { secret: string };

@Injectable()
export class SessionReloadService {
  constructor(
    private readonly sessions: SessionService,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * The reload secret of the session of `token`, base64url without padding. The session comes from the token itself,
   * never from the request, so no caller can read the secret of a session it does not hold. 401 `SessionInvalid` when
   * the session is no longer live.
   */
  async secret(token: string): Promise<ReloadSecretAnswer> {
    const claims = await this.sessions.verify(token);
    // TypeORM's postgres driver answers an UPDATE as [rows, affected].
    const [rows] = (await this.dataSource.query(RELOAD_SECRET_SQL, [
      claims.jti,
      claims.sub,
      randomBytes(RELOAD_SECRET_BYTES),
    ])) as [{ reload_secret: Buffer }[], number];
    const row = rows[0];
    if (!row) {
      throw walletError(401, 'SessionInvalid');
    }
    return { secret: row.reload_secret.toString('base64url') };
  }
}
