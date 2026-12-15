import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { WalletAccount } from '../entities/wallet-account.entity';
import { SessionService, WALLET_SESSION_IDLE_SECONDS } from './session.service';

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
 * ({@link WALLET_SESSION_IDLE_SECONDS}) the check erases the session's reload secret, so the first request after an idle
 * time ends the secret for good. The data-modifying part sees the row as it was before the statement, and the answer
 * is the `SELECT` of the live row.
 */
export const LIVE_SESSION_SQL = `
WITH "live" AS (
  SELECT "id", "last_used_at" <= now() - make_interval(secs => $3) AS "idle" FROM "wallet_session"
  WHERE "id" = $1 AND "wallet_account_id" = $2 AND "revoked_at" IS NULL AND "expires_at" > now()
), "erased" AS (
  UPDATE "wallet_session" AS "s" SET "reload_secret" = NULL
  FROM "live"
  WHERE "s"."id" = "live"."id" AND "live"."idle" AND "s"."reload_secret" IS NOT NULL
)
SELECT 1 FROM "live"`;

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

  /** The account of a token whose session is still live; 401 `SessionInvalid` otherwise. */
  async requireAccountId(token: string): Promise<string> {
    const claims = await this.sessions.verify(token);
    const account = await this.accounts.findOneBy({ id: claims.sub });
    if (!account) {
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
