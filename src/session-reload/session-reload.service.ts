import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { SessionService, WALLET_SESSION_IDLE_SECONDS, WALLET_SESSION_TOUCH_SECONDS } from '../auth/session.service';
import { walletError } from '../common/wallet-error';

/** The length of a reload secret in bytes (the column's check, migration `1799140000000-SessionReloadSecret`). */
export const RELOAD_SECRET_BYTES = 32;

/**
 * The reload secret of one live session, created on the first call and the same on every later one (`$3` is a fresh
 * candidate that only an empty row takes). The same statement erases the reload secrets of the account's sessions that
 * expired or were idle for `$4` seconds ({@link WALLET_SESSION_IDLE_SECONDS}), this one included (the rows it erases and
 * the row it answers are disjoint, so no row is changed twice), so a secret does not
 * outlive its session or its idle limit by more than the account's next call; sign-out and a passkey revocation erase
 * it themselves, and the session check erases it on the first request after an idle time (`LIVE_SESSION_SQL`). This
 * route records no use: only the sign-in and the activity signal do (`USE_SESSION_SQL`). No row
 * comes back for a session that is ended, expired, missing or of another account, for one idle for `$4` seconds, and for
 * one without a secret whose sign-in is `$4` seconds or more ago: the app asks for the secret right after the sign-in,
 * so a secret that the idle limit erased is never created again.
 */
export const RELOAD_SECRET_SQL = `
WITH "erased" AS (
  UPDATE "wallet_session" SET "reload_secret" = NULL
  WHERE "wallet_account_id" = $2 AND "reload_secret" IS NOT NULL
    AND ("expires_at" <= now() OR "last_used_at" <= now() - make_interval(secs => $4))
)
UPDATE "wallet_session" SET "reload_secret" = COALESCE("reload_secret", $3)
WHERE "id" = $1 AND "wallet_account_id" = $2 AND "revoked_at" IS NULL AND "expires_at" > now()
  AND "last_used_at" > now() - make_interval(secs => $4)
  AND ("reload_secret" IS NOT NULL OR "issued_at" > now() - make_interval(secs => $4))
RETURNING "reload_secret"`;

/**
 * Records a use of one live session (`last_used_at`, README.md "Reload secret"; SEC-260), the statement of
 * `POST /v1/wallet/session/activity`, which the app sends only after activity of the user. The first call marks the
 * session as signalling (`signalled_at`), at once, also within the write step: from then on the idle limit also ends
 * the session's password seed (`reload_ended_at`, `RELOAD_LIVE_SQL`); a session whose client never signals (an app
 * without the signal) keeps its seed. The last use is written only when the last written use is at least `$4` seconds
 * old ({@link WALLET_SESSION_TOUCH_SECONDS}). When it is at least `$3` seconds old
 * ({@link WALLET_SESSION_IDLE_SECONDS}) the same write erases the reload secret and, for a session that signalled
 * before, marks its reload ended, so a use after an idle time never revives what the limit ended. The data-modifying
 * part sees the row as it was before the statement; the answer is the `SELECT` of the live row.
 */
export const USE_SESSION_SQL = `
WITH "live" AS (
  SELECT "id", "last_used_at" <= now() - make_interval(secs => $3) AS "idle",
    "last_used_at" <= now() - make_interval(secs => $4) AS "due", "signalled_at" IS NOT NULL AS "signalled"
  FROM "wallet_session"
  WHERE "id" = $1 AND "wallet_account_id" = $2 AND "revoked_at" IS NULL AND "expires_at" > now()
), "used" AS (
  UPDATE "wallet_session" AS "s"
  SET "last_used_at" = CASE WHEN "live"."due" THEN now() ELSE "s"."last_used_at" END,
    "signalled_at" = COALESCE("s"."signalled_at", now()),
    "reload_secret" = CASE WHEN "live"."idle" THEN NULL ELSE "s"."reload_secret" END,
    "reload_ended_at" = CASE WHEN "live"."idle" AND "live"."signalled"
      THEN COALESCE("s"."reload_ended_at", now()) ELSE "s"."reload_ended_at" END
  FROM "live"
  WHERE "s"."id" = "live"."id" AND ("live"."due" OR NOT "live"."signalled")
)
SELECT 1 FROM "live"`;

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
   * the session is no longer live or its secret ended with the idle limit.
   */
  async secret(token: string): Promise<ReloadSecretAnswer> {
    const claims = await this.sessions.verify(token);
    // TypeORM's postgres driver answers an UPDATE as [rows, affected].
    const [rows] = (await this.dataSource.query(RELOAD_SECRET_SQL, [
      claims.jti,
      claims.sub,
      randomBytes(RELOAD_SECRET_BYTES),
      WALLET_SESSION_IDLE_SECONDS,
    ])) as [{ reload_secret: Buffer }[], number];
    const row = rows[0];
    if (!row) {
      throw walletError(401, 'SessionInvalid');
    }
    return { secret: row.reload_secret.toString('base64url') };
  }

  /**
   * Records a use of the session of `token` (`USE_SESSION_SQL`): the app's signal of user activity. The session comes
   * from the token itself. 401 `SessionInvalid` when the session is no longer live. A caller that sends it without the
   * user gains nothing a token alone did not give before: within the idle limit the token already reads the secret
   * from `secret` (README.md "Reload secret", "What counts as use").
   */
  async recordUse(token: string): Promise<void> {
    const claims = await this.sessions.verify(token);
    const live = (await this.dataSource.query(USE_SESSION_SQL, [
      claims.jti,
      claims.sub,
      WALLET_SESSION_IDLE_SECONDS,
      WALLET_SESSION_TOUCH_SECONDS,
    ])) as unknown[];
    if (live.length === 0) {
      throw walletError(401, 'SessionInvalid');
    }
  }
}
