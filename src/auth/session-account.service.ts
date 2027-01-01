import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { WalletAccount } from '../entities/wallet-account.entity';
import { SessionService, WALLET_SESSION_IDLE_SECONDS, WALLET_SESSION_TTL_SECONDS } from './session.service';

/**
 * Whether the session row of a token is live: it belongs to the token's account, is not ended and has not expired, all
 * by the database's clock. Sign-out and passkey revocation end rows (`revoked_at`), so no clock of this service is
 * compared with a stored time. The token's own expiry is checked by the service's clock as well
 * (`SessionService.verify`).
 *
 * This check records no use (README.md "Reload secret", SEC-260): it runs for every authenticated request, also the
 * ones a page sends without the user (polling, the reconnect of the live stream, the stream's own timed check every
 * heartbeat), so it cannot tell use from an open page. Only the sign-in and `POST /v1/wallet/session/activity`
 * (`USE_SESSION_SQL`) record a use. When the last use is at least `$3` seconds old
 * ({@link WALLET_SESSION_IDLE_SECONDS}) the check erases the session's reload secret and, for a session whose client
 * has signalled activity at least once (`signalled_at`), marks its reload ended (`reload_ended_at`), so the first request
 * after an idle time ends the secret and the password seed of the session for good ({@link RELOAD_LIVE_SQL}). A session
 * of a client that never signals (an app without the signal) is not marked: it keeps its seed as before, and only its
 * secret ends, counted from the sign-in. The data-modifying part sees the row as it was before the statement, and the
 * answer is the `SELECT` of the live row.
 */
export const LIVE_SESSION_SQL = `
WITH "live" AS (
  SELECT "id", "last_used_at" <= now() - make_interval(secs => $3) AS "idle" FROM "wallet_session"
  WHERE "id" = $1 AND "wallet_account_id" = $2 AND "revoked_at" IS NULL AND "expires_at" > now()
), "erased" AS (
  UPDATE "wallet_session" AS "s" SET "reload_secret" = NULL,
    "reload_ended_at" = CASE WHEN "s"."signalled_at" IS NOT NULL
      THEN COALESCE("s"."reload_ended_at", now()) ELSE "s"."reload_ended_at" END
  FROM "live"
  WHERE "s"."id" = "live"."id" AND "live"."idle"
    AND ("s"."reload_secret" IS NOT NULL OR ("s"."reload_ended_at" IS NULL AND "s"."signalled_at" IS NOT NULL))
)
SELECT 1 FROM "live"`;

/**
 * {@link LIVE_SESSION_SQL} for many sessions in one statement: `$1` the session ids, `$2` the account of each, `$3` the
 * idle time. It answers the ids of the live sessions and erases the reload secret of an idle one as the single check
 * does. The account itself needs no lookup here: its sessions are deleted with it (`ON DELETE CASCADE`).
 *
 * The comparison of all waiting requests waits for this statement, so it waits for no row lock: an idle session whose row
 * another statement holds is skipped (`SKIP LOCKED`) and still answered live; the session's own next request erases its
 * secret. The idle time is checked again on the locked row, so an activity committed after the statement
 * began keeps the secret.
 */
export const LIVE_SESSIONS_SQL = `
WITH "live" AS (
  SELECT DISTINCT "s"."id", "s"."last_used_at" <= now() - make_interval(secs => $3) AS "idle"
  FROM unnest($1::uuid[], $2::uuid[]) AS "w"("id", "wallet_account_id")
  JOIN "wallet_session" AS "s" ON "s"."id" = "w"."id" AND "s"."wallet_account_id" = "w"."wallet_account_id"
  WHERE "s"."revoked_at" IS NULL AND "s"."expires_at" > now()
), "locked" AS (
  SELECT "s"."id" FROM "wallet_session" AS "s"
  WHERE "s"."id" IN (SELECT "id" FROM "live" WHERE "idle")
    AND "s"."last_used_at" <= now() - make_interval(secs => $3)
    AND ("s"."reload_secret" IS NOT NULL OR ("s"."reload_ended_at" IS NULL AND "s"."signalled_at" IS NOT NULL))
  FOR UPDATE SKIP LOCKED
), "erased" AS (
  UPDATE "wallet_session" AS "s" SET "reload_secret" = NULL,
    "reload_ended_at" = CASE WHEN "s"."signalled_at" IS NOT NULL
      THEN COALESCE("s"."reload_ended_at", now()) ELSE "s"."reload_ended_at" END
  FROM "locked"
  WHERE "s"."id" = "locked"."id"
)
SELECT "id" FROM "live"`;

/**
 * Whether the reload of a live session is still live (SEC-260): no request found it idle yet (`reload_ended_at`). The
 * password seed route asks it after `SessionGuard`, whose session check marks an idle session first, so a session that
 * was idle for {@link WALLET_SESSION_IDLE_SECONDS} never reads the seed again, also after a later activity signal: a
 * page reload of a password wallet kept with "Keep the wallet unlocked" then needs a new sign-in (passkey, or e-mail
 * and password for an e-mail account), as a PRF wallet's reload needs it once its reload secret is gone.
 */
export const RELOAD_LIVE_SQL = `
SELECT 1 FROM "wallet_session"
WHERE "id" = $1 AND "wallet_account_id" = $2 AND "revoked_at" IS NULL AND "expires_at" > now()
  AND "reload_ended_at" IS NULL`;

/**
 * Ends one live session of one account, in database time, and erases its reload secret; an expired or already ended
 * one is left as it is.
 */
export const END_SESSION_SQL = `
UPDATE "wallet_session" SET "revoked_at" = now(), "reload_secret" = NULL
WHERE "id" = $1 AND "wallet_account_id" = $2 AND "revoked_at" IS NULL AND "expires_at" > now()`;

@Injectable()
export class SessionAccountService {
  constructor(
    private readonly sessions: SessionService,
    @InjectRepository(WalletAccount)
    private readonly accounts: Repository<WalletAccount>,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * The account of a token whose session is still live; 401 `SessionInvalid` otherwise. With `signal` (the client of a
   * long poll, `GET send/:id`) a client that has gone after the account read gets 401 without the session statement:
   * nobody hears that answer, and the check stops.
   */
  async requireAccountId(token: string, signal?: AbortSignal): Promise<string> {
    const claims = await this.sessions.verify(token);
    const account = await this.accounts.findOneBy({ id: claims.sub });
    if (!account || signal?.aborted) {
      throw walletError(401, 'SessionInvalid');
    }
    const live = (await this.dataSource.query(LIVE_SESSION_SQL, [
      claims.jti,
      account.id,
      WALLET_SESSION_IDLE_SECONDS,
    ])) as unknown[];
    if (live.length === 0) {
      throw walletError(401, 'SessionInvalid');
    }
    return account.id;
  }

  /**
   * The session id (`jti`) of a token and the token's expiry in ms since the epoch (`iat` plus
   * {@link WALLET_SESSION_TTL_SECONDS}, the `exp` it was signed with); 401 `SessionInvalid` for a token that does not
   * verify.
   */
  async session(token: string): Promise<{ id: string; expiresAt: number }> {
    const claims = await this.sessions.verify(token);
    return { id: claims.jti, expiresAt: (claims.iat + WALLET_SESSION_TTL_SECONDS) * 1000 };
  }

  /**
   * The ids of the given sessions that are live, all in one statement ({@link LIVE_SESSIONS_SQL}); the check of the
   * sessions of all waiting `GET send/:id` of the process at once, after a connect of their listener.
   */
  async liveSessionIds(sessions: readonly { sessionId: string; accountId: string }[]): Promise<Set<string>> {
    if (sessions.length === 0) {
      return new Set();
    }
    const rows = (await this.dataSource.query(LIVE_SESSIONS_SQL, [
      sessions.map((session) => session.sessionId),
      sessions.map((session) => session.accountId),
      WALLET_SESSION_IDLE_SECONDS,
    ])) as { id: string }[];
    return new Set(rows.map((row) => row.id));
  }

  /**
   * 401 `SessionInvalid` unless the reload of the session of `token` is still live ({@link RELOAD_LIVE_SQL}). Asked
   * after {@link requireAccountId} (`SessionGuard`), which marks an idle session.
   */
  async requireReloadLive(token: string): Promise<void> {
    const claims = await this.sessions.verify(token);
    const live = (await this.dataSource.query(RELOAD_LIVE_SQL, [claims.jti, claims.sub])) as unknown[];
    if (live.length === 0) {
      throw walletError(401, 'SessionInvalid');
    }
  }

  /**
   * Signs out: ends the session of `token`, and only that one. The session is taken from the token itself, never from
   * the request body, so no caller can end a session it does not hold. 401 `SessionInvalid` when it is no longer live.
   */
  async endSession(token: string): Promise<void> {
    const claims = await this.sessions.verify(token);
    // TypeORM's postgres driver answers an UPDATE as [rows, affected].
    const [, affected] = (await this.dataSource.query(END_SESSION_SQL, [claims.jti, claims.sub])) as [
      unknown[],
      number,
    ];
    if (affected === 0) {
      throw walletError(401, 'SessionInvalid');
    }
  }
}
