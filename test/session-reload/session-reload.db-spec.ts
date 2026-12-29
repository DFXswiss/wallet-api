import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { DataSource, EntityManager } from 'typeorm';
import { LIVE_SESSION_SQL, SessionAccountService } from '../../src/auth/session-account.service';
import {
  END_ACCOUNT_SESSIONS_SQL,
  SessionService,
  WALLET_SESSION_IDLE_SECONDS,
  WALLET_SESSION_TOUCH_SECONDS,
} from '../../src/auth/session.service';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { SessionReloadSecret1799140000000 } from '../../src/migrations/1799140000000-SessionReloadSecret';
import { SessionLastUse1799226000000 } from '../../src/migrations/1799226000000-SessionLastUse';
import {
  RELOAD_SECRET_BYTES,
  SessionReloadService,
  USE_SESSION_SQL,
} from '../../src/session-reload/session-reload.service';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000007b1';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000000007b2';
const SECRET = 'session-reload-db-spec-secret-with-32-chars';

/**
 * The reload secret of a wallet session on Postgres (feature `sessionReloadSecret`): one secret per live session, the
 * same on every call, refused once the session is ended or expired, and erased by sign-out, a passkey revocation, and
 * the account's next call after an expiry. Needs SYNC_TEST_DATABASE_URL (`npm run test:sync`), a database the test
 * wipes.
 */
describe('reload secrets on Postgres', () => {
  let source: DataSource;
  let sessions: SessionService;
  let accounts: SessionAccountService;
  let reload: SessionReloadService;

  beforeAll(async () => {
    await (await freshSchema()).destroy();
    source = new DataSource({
      type: 'postgres',
      url: testDatabaseUrl(),
      entities: [
        WalletAccount,
        PasskeyCredential,
        PasskeyChallenge,
        PasskeyAddress,
        PasskeyDiagnostic,
        BitcoinPreparedPayment,
      ],
    });
    await source.initialize();
    sessions = new SessionService(new JwtService(), new ConfigService({ WALLET_SESSION_SECRET: SECRET }));
    accounts = new SessionAccountService(sessions, source.getRepository(WalletAccount), source);
    reload = new SessionReloadService(sessions, source);
  }, 60_000);

  afterAll(async () => {
    await source?.destroy();
  });

  beforeEach(async () => {
    await source.query('DELETE FROM "wallet_account"');
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)', [ACCOUNT, OTHER_ACCOUNT]);
  });

  const open = (account = ACCOUNT) => sessions.issue(account, source.manager);
  const status = (promise: Promise<unknown>) =>
    promise.then(
      () => 'ok',
      (error: { getStatus?: () => number; getResponse?: () => { code?: string } }) =>
        `${error.getStatus?.()} ${error.getResponse?.().code}`,
    );
  const stored = async (token: string) => {
    const { jti } = await sessions.verify(token);
    const [row] = (await source.query('SELECT "reload_secret" FROM "wallet_session" WHERE "id" = $1', [jti])) as {
      reload_secret: Buffer | null;
    }[];
    return row.reload_secret;
  };

  it('has no secret before the first call, then one of 32 bytes that stays the same', async () => {
    const token = await open();
    expect(await stored(token)).toBeNull();
    const first = await reload.secret(token);
    expect(Buffer.from(first.secret, 'base64url')).toHaveLength(RELOAD_SECRET_BYTES);
    expect(await reload.secret(token)).toEqual(first);
    expect((await stored(token))?.toString('base64url')).toBe(first.secret);
  });

  it('gives every session its own secret', async () => {
    const first = await reload.secret(await open());
    const second = await reload.secret(await open());
    const other = await reload.secret(await open(OTHER_ACCOUNT));
    expect(new Set([first.secret, second.secret, other.secret]).size).toBe(3);
  });

  it('refuses after sign-out and erases the secret; another session keeps its own', async () => {
    const signedOut = await open();
    const other = await open();
    await reload.secret(signedOut);
    const kept = await reload.secret(other);
    await accounts.endSession(signedOut);
    expect(await stored(signedOut)).toBeNull();
    expect(await status(reload.secret(signedOut))).toBe('401 SessionInvalid');
    expect(await stored(signedOut)).toBeNull();
    expect(await reload.secret(other)).toEqual(kept);
  });

  it('refuses after a passkey revocation and erases the secrets of every session of the account', async () => {
    const first = await open();
    const second = await open();
    const other = await open(OTHER_ACCOUNT);
    await reload.secret(first);
    await reload.secret(second);
    const kept = await reload.secret(other);
    await source.transaction((manager) => manager.query(END_ACCOUNT_SESSIONS_SQL, [ACCOUNT]));
    expect(await stored(first)).toBeNull();
    expect(await stored(second)).toBeNull();
    expect(await status(reload.secret(first))).toBe('401 SessionInvalid');
    expect(await reload.secret(other)).toEqual(kept);
  });

  it('refuses an expired session, and the account next call erases its secret', async () => {
    const expired = await open();
    await reload.secret(expired);
    const { jti } = await sessions.verify(expired);
    await source.query(`UPDATE "wallet_session" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [jti]);
    expect(await status(reload.secret(expired))).toBe('401 SessionInvalid');
    // The refused call already erased it: the account's own call runs the erasure in the same statement.
    expect(await stored(expired)).toBeNull();

    // A live session's call erases them too. The live session is opened first: a sign-in deletes expired rows.
    const otherExpired = await open();
    const live = await open();
    await reload.secret(otherExpired);
    const { jti: otherJti } = await sessions.verify(otherExpired);
    await source.query(`UPDATE "wallet_session" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [
      otherJti,
    ]);
    expect(await stored(otherExpired)).not.toBeNull();
    await reload.secret(live);
    expect(await stored(otherExpired)).toBeNull();
    expect(await stored(live)).not.toBeNull();
  });

  it('does not erase the expired secrets of another account', async () => {
    const foreign = await open(OTHER_ACCOUNT);
    await reload.secret(foreign);
    const { jti } = await sessions.verify(foreign);
    await source.query(`UPDATE "wallet_session" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [jti]);
    await reload.secret(await open());
    expect(await stored(foreign)).not.toBeNull();
  });

  it('cannot read the secret of another account, even with its session id', async () => {
    const victim = await open(OTHER_ACCOUNT);
    await reload.secret(victim);
    const { jti } = await sessions.verify(victim);
    const forged = sessions.sign(ACCOUNT, jti);
    expect(await status(reload.secret(forged))).toBe('401 SessionInvalid');
  });

  it('refuses a token without a stored session', async () => {
    const token = sessions.sign(ACCOUNT, '00000000-0000-4000-8000-0000000007ff');
    expect(await status(reload.secret(token))).toBe('401 SessionInvalid');
  });

  it('keeps only 32-byte secrets in the column', async () => {
    const token = await open();
    const { jti } = await sessions.verify(token);
    await expect(
      source.query('UPDATE "wallet_session" SET "reload_secret" = $2 WHERE "id" = $1', [jti, Buffer.alloc(31)]),
    ).rejects.toThrow(/CHK_wallet_session_reload_secret/);
  });

  describe('idle limit (SEC-260)', () => {
    const IDLE = WALLET_SESSION_IDLE_SECONDS;
    const idOf = async (token: string) => (await sessions.verify(token)).jti;
    // Sets the last use of the token's session to `seconds` before the database's now; the sign-in moves back with it
    // when it was later, as a session is never used before its sign-in.
    const usedAgo = async (token: string, seconds: number, manager: EntityManager = source.manager) =>
      manager.query(
        `UPDATE "wallet_session" SET "last_used_at" = now() - make_interval(secs => $2),
           "issued_at" = LEAST("issued_at", now() - make_interval(secs => $2)) WHERE "id" = $1`,
        [await idOf(token), seconds],
      );
    // How many seconds ago the token's session was last used, by the database's clock.
    const lastUseAgo = async (token: string) => {
      const [row] = (await source.query(
        `SELECT extract(epoch FROM now() - "last_used_at")::float AS "ago" FROM "wallet_session" WHERE "id" = $1`,
        [await idOf(token)],
      )) as { ago: number }[];
      return row.ago;
    };
    // The database's clock, as text in its full precision.
    const databaseNow = async () => {
      const [row] = (await source.query(`SELECT now()::text AS "now"`)) as { now: string }[];
      return row.now;
    };
    // Whether the token's session was last used at or after `since`, a `databaseNow` read before the use: true however
    // long the work took (A38: no time window).
    const usedSince = async (token: string, since: string) => {
      const [row] = (await source.query(
        `SELECT "last_used_at" >= $2::timestamptz AS "used" FROM "wallet_session" WHERE "id" = $1`,
        [await idOf(token), since],
      )) as { used: boolean }[];
      return row.used;
    };

    it('starts the last use at the sign-in', async () => {
      const before = await databaseNow();
      const token = await open();
      expect(await usedSince(token, before)).toBe(true);
    });

    // Moves every time of the token's session `seconds` into the past: as if that much time had passed.
    const passes = async (token: string, seconds: number) =>
      source.query(
        `UPDATE "wallet_session" SET "last_used_at" = "last_used_at" - make_interval(secs => $2),
           "issued_at" = "issued_at" - make_interval(secs => $2) WHERE "id" = $1`,
        [await idOf(token), seconds],
      );
    // The timed check of an open live stream (live-events.controller.ts): the session check of the token.
    const heartbeat = async (token: string) => (await accounts.requireAccountId(token)) === ACCOUNT;

    it('hands out the same secret while the session was used within the limit', async () => {
      const token = await open();
      const first = await reload.secret(token);
      await usedAgo(token, IDLE - WALLET_SESSION_TOUCH_SECONDS);
      await expect(accounts.requireAccountId(token)).resolves.toBe(ACCOUNT);
      expect(await reload.secret(token)).toEqual(first);
    });

    it('records no use in the session check of the other routes, the live stream and the reload route', async () => {
      const token = await open();
      await reload.secret(token);
      await usedAgo(token, 10 * WALLET_SESSION_TOUCH_SECONDS);
      await accounts.requireAccountId(token);
      await reload.secret(token);
      expect(await lastUseAgo(token)).toBeGreaterThanOrEqual(10 * WALLET_SESSION_TOUCH_SECONDS);
    });

    it('lets the secret expire under 16 minutes of live stream heartbeats without activity', async () => {
      const token = await open();
      const first = await reload.secret(token);
      // One heartbeat every 15 s (LIVE_STREAM_TIMING), 64 of them.
      for (let beat = 1; beat <= 64; beat += 1) {
        await passes(token, 15);
        expect(await heartbeat(token)).toBe(true);
        if (beat === 56) {
          // 14 minutes: still within the limit.
          expect(await reload.secret(token)).toEqual(first);
        }
      }
      expect(await stored(token)).toBeNull();
      expect(await status(reload.secret(token))).toBe('401 SessionInvalid');
      // The stream itself stays open: the session lives on for the other routes.
      expect(await heartbeat(token)).toBe(true);
    });

    it('lets the secret expire under 16 minutes of automatic requests without activity', async () => {
      const token = await open();
      await reload.secret(token);
      // Polling of balances, prices, history and sync every 30 s, a stream reconnect and a reload-secret call every minute.
      for (let tick = 1; tick <= 32; tick += 1) {
        await passes(token, 30);
        await expect(accounts.requireAccountId(token)).resolves.toBe(ACCOUNT);
        if (tick % 2 === 0 && tick < 30) {
          await expect(accounts.requireAccountId(token)).resolves.toBe(ACCOUNT);
          await reload.secret(token);
        }
      }
      expect(await stored(token)).toBeNull();
      expect(await status(reload.secret(token))).toBe('401 SessionInvalid');
    });

    it('keeps the secret while the user is active, also under heartbeats, and lets it expire 15 minutes after', async () => {
      const token = await open();
      const first = await reload.secret(token);
      let beforeSignal = '';
      // 30 minutes with an activity signal every minute and heartbeats in between.
      for (let minute = 1; minute <= 30; minute += 1) {
        for (let beat = 0; beat < 4; beat += 1) {
          await passes(token, 15);
          expect(await heartbeat(token)).toBe(true);
        }
        beforeSignal = await databaseNow();
        await reload.recordUse(token);
      }
      expect(await usedSince(token, beforeSignal)).toBe(true);
      expect(await reload.secret(token)).toEqual(first);
      // The user leaves; the page and its stream stay open.
      for (let beat = 1; beat <= 64; beat += 1) {
        await passes(token, 15);
        expect(await heartbeat(token)).toBe(true);
      }
      expect(await status(reload.secret(token))).toBe('401 SessionInvalid');
    });

    it('erases the secret at the first request after the limit and refuses it from then on; the session stays', async () => {
      const token = await open();
      await reload.secret(token);
      await usedAgo(token, IDLE + 1);
      // The restore checks the token first (GET credentials): that request erases the secret, recording no use.
      await expect(accounts.requireAccountId(token)).resolves.toBe(ACCOUNT);
      expect(await stored(token)).toBeNull();
      expect(await lastUseAgo(token)).toBeGreaterThan(IDLE);
      // An activity signal after the limit records the use but never revives the secret.
      const beforeSignal = await databaseNow();
      await reload.recordUse(token);
      expect(await usedSince(token, beforeSignal)).toBe(true);
      expect(await status(reload.secret(token))).toBe('401 SessionInvalid');
      expect(await stored(token)).toBeNull();
      expect(await status(reload.secret(token))).toBe('401 SessionInvalid');
    });

    it('erases an idle secret also when the activity signal is the first call after the limit', async () => {
      const token = await open();
      await reload.secret(token);
      await usedAgo(token, IDLE + 1);
      await reload.recordUse(token);
      expect(await stored(token)).toBeNull();
      expect(await status(reload.secret(token))).toBe('401 SessionInvalid');
    });

    it('ends the password seed of the session for good with the first request after the limit', async () => {
      const token = await open();
      // A session without a reload secret (a password wallet) keeps the seed while it is used.
      await usedAgo(token, IDLE - WALLET_SESSION_TOUCH_SECONDS);
      await expect(accounts.requireAccountId(token)).resolves.toBe(ACCOUNT);
      await expect(accounts.requireReloadLive(token)).resolves.toBeUndefined();
      await reload.recordUse(token);
      await usedAgo(token, IDLE + 1);
      // The restore's first request (the session check) marks the reload ended; the seed is refused from then on.
      await expect(accounts.requireAccountId(token)).resolves.toBe(ACCOUNT);
      expect(await status(accounts.requireReloadLive(token))).toBe('401 SessionInvalid');
      // An activity signal afterwards records the use but never revives the seed or the secret.
      const beforeSignal = await databaseNow();
      await reload.recordUse(token);
      expect(await usedSince(token, beforeSignal)).toBe(true);
      expect(await status(accounts.requireReloadLive(token))).toBe('401 SessionInvalid');
      // A new sign-in is a new session with a live reload; another account's session is not touched.
      await expect(accounts.requireReloadLive(await open())).resolves.toBeUndefined();
    });

    it('ends the password seed of a signalling session also when the activity signal is the first call after the limit', async () => {
      const token = await open();
      await reload.recordUse(token);
      await usedAgo(token, IDLE + 1);
      await reload.recordUse(token);
      expect(await status(accounts.requireReloadLive(token))).toBe('401 SessionInvalid');
    });

    it('marks a session as signalling with its first signal at once, also within the write step', async () => {
      const token = await open();
      const signalled = async () =>
        (
          (await source.query(`SELECT "signalled_at" IS NOT NULL AS "s" FROM "wallet_session" WHERE "id" = $1`, [
            await idOf(token),
          ])) as { s: boolean }[]
        )[0].s;
      expect(await signalled()).toBe(false);
      await reload.recordUse(token);
      expect(await signalled()).toBe(true);
      // Right after the sign-in the last use is not written again (write step), but the session now counts as signalling.
      await usedAgo(token, IDLE + 1);
      await accounts.requireAccountId(token);
      expect(await status(accounts.requireReloadLive(token))).toBe('401 SessionInvalid');
    });

    it('keeps the seed of a session whose client never signals (an app without the signal), only its secret ends', async () => {
      const token = await open();
      await reload.secret(token);
      // 16 minutes of requests without a signal.
      for (let tick = 1; tick <= 32; tick += 1) {
        await passes(token, 30);
        await expect(accounts.requireAccountId(token)).resolves.toBe(ACCOUNT);
      }
      await expect(accounts.requireReloadLive(token)).resolves.toBeUndefined();
      // The reload secret is limited as before, counted from the sign-in.
      expect(await stored(token)).toBeNull();
      expect(await status(reload.secret(token))).toBe('401 SessionInvalid');
      // A first signal after the limit starts the tracking without ending the seed; the next idle time ends it.
      await reload.recordUse(token);
      await accounts.requireAccountId(token);
      await expect(accounts.requireReloadLive(token)).resolves.toBeUndefined();
      await usedAgo(token, IDLE + 1);
      await accounts.requireAccountId(token);
      expect(await status(accounts.requireReloadLive(token))).toBe('401 SessionInvalid');
    });

    it('keeps the seed of a signalling session while its user is active for 16 minutes, then ends it for good', async () => {
      const token = await open();
      await reload.recordUse(token);
      // 20 minutes: an activity signal every minute (the route belongs to no switch), heartbeats in between.
      for (let minute = 1; minute <= 20; minute += 1) {
        for (let beat = 0; beat < 4; beat += 1) {
          await passes(token, 15);
          expect(await heartbeat(token)).toBe(true);
        }
        await reload.recordUse(token);
        await expect(accounts.requireReloadLive(token)).resolves.toBeUndefined();
      }
      // The user leaves: 16 minutes of heartbeats alone end the seed, and a later signal does not bring it back.
      for (let beat = 1; beat <= 64; beat += 1) {
        await passes(token, 15);
        expect(await heartbeat(token)).toBe(true);
      }
      expect(await status(accounts.requireReloadLive(token))).toBe('401 SessionInvalid');
      await reload.recordUse(token);
      expect(await status(accounts.requireReloadLive(token))).toBe('401 SessionInvalid');
    });

    it('refuses the password seed for an ended, expired or foreign session', async () => {
      const token = await open();
      const foreign = await open(OTHER_ACCOUNT);
      const { jti } = await sessions.verify(foreign);
      expect(await status(accounts.requireReloadLive(sessions.sign(ACCOUNT, jti)))).toBe('401 SessionInvalid');
      await accounts.endSession(token);
      expect(await status(accounts.requireReloadLive(token))).toBe('401 SessionInvalid');
    });

    it('refuses the activity signal of a session that is ended, expired or of another account', async () => {
      const token = await open();
      const foreign = await open(OTHER_ACCOUNT);
      const { jti } = await sessions.verify(foreign);
      expect(await status(reload.recordUse(sessions.sign(ACCOUNT, jti)))).toBe('401 SessionInvalid');
      await accounts.endSession(token);
      expect(await status(reload.recordUse(token))).toBe('401 SessionInvalid');
    });

    it('refuses and erases an idle secret also when the reload route is the first call after the limit', async () => {
      const token = await open();
      await reload.secret(token);
      await usedAgo(token, IDLE + 1);
      expect(await status(reload.secret(token))).toBe('401 SessionInvalid');
      expect(await stored(token)).toBeNull();
    });

    it('extends the limit with every use, writing at most once per step', async () => {
      const token = await open();
      const first = await reload.secret(token);
      // A use within the step writes nothing.
      await usedAgo(token, WALLET_SESSION_TOUCH_SECONDS / 2);
      await reload.recordUse(token);
      expect(await lastUseAgo(token)).toBeGreaterThanOrEqual(WALLET_SESSION_TOUCH_SECONDS / 2);
      // A use after the step, still within the limit, starts the limit again. One transaction: now() is the same in both
      // statements, so the use stays within the limit however long they take.
      const beforeSignal = await databaseNow();
      await source.transaction(async (manager) => {
        await usedAgo(token, IDLE - 1, manager);
        await new SessionReloadService(sessions, manager as unknown as DataSource).recordUse(token);
      });
      expect(await usedSince(token, beforeSignal)).toBe(true);
      // So the secret stays past the limit counted from the sign-in.
      const { jti } = await sessions.verify(token);
      await source.query(
        `UPDATE "wallet_session" SET "issued_at" = now() - make_interval(secs => $2) WHERE "id" = $1`,
        [jti, 2 * IDLE],
      );
      expect(await reload.secret(token)).toEqual(first);
    });

    it('keeps the absolute lifetime: an expired session is refused however recently it was used', async () => {
      const before = await databaseNow();
      const token = await open();
      await reload.secret(token);
      const { jti } = await sessions.verify(token);
      await source.query(`UPDATE "wallet_session" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [
        jti,
      ]);
      expect(await usedSince(token, before)).toBe(true);
      expect(await status(accounts.requireAccountId(token))).toBe('401 SessionInvalid');
      expect(await status(reload.secret(token))).toBe('401 SessionInvalid');
      expect(await stored(token)).toBeNull();
    });

    it('counts a use exactly the limit ago as idle, and one just inside it as used (one database clock)', async () => {
      const edge = async (secondsAgo: number, sql: string, parameters: unknown[]) => {
        const token = await open();
        await reload.secret(token);
        const { jti } = await sessions.verify(token);
        // One transaction: now() is the same in both statements, so the edge is exact.
        await source.transaction(async (manager) => {
          await manager.query(
            `UPDATE "wallet_session" SET "last_used_at" = now() - make_interval(secs => $2) WHERE "id" = $1`,
            [jti, secondsAgo],
          );
          await manager.query(sql, [jti, ACCOUNT, ...parameters]);
        });
        return stored(token);
      };
      // The session check and the activity signal draw the same edge.
      for (const [sql, parameters] of [
        [LIVE_SESSION_SQL, [IDLE]],
        [USE_SESSION_SQL, [IDLE, WALLET_SESSION_TOUCH_SECONDS]],
      ] as const) {
        expect(await edge(IDLE, sql, [...parameters])).toBeNull();
        expect(await edge(IDLE - 0.001, sql, [...parameters])).not.toBeNull();
      }
    });

    // The session check of the one watch of all waiting `GET /v1/wallet/spark/send/:id` (LIVE_SESSIONS_SQL).
    it('checks many sessions in one statement as the single check does: the live ones, and an idle secret erased', async () => {
      const live = await open();
      const idle = await open();
      const ended = await open();
      const foreign = await open(OTHER_ACCOUNT);
      await reload.secret(live);
      await reload.secret(idle);
      await usedAgo(idle, IDLE + 1);
      await accounts.endSession(ended);
      const [liveId, idleId, endedId, foreignId] = await Promise.all([live, idle, ended, foreign].map(idOf));
      const answer = await accounts.liveSessionIds([
        { sessionId: liveId, accountId: ACCOUNT },
        { sessionId: idleId, accountId: ACCOUNT },
        { sessionId: endedId, accountId: ACCOUNT },
        // A session of another account named with this one, and a session named twice (two waits of one session).
        { sessionId: foreignId, accountId: ACCOUNT },
        { sessionId: liveId, accountId: ACCOUNT },
      ]);
      // An idle session stays live; the check ends only its reload secret, as `requireAccountId` does.
      expect(answer).toEqual(new Set([liveId, idleId]));
      expect(await stored(idle)).toBeNull();
      expect(await stored(live)).not.toBeNull();
      // The session of a token and the expiry it was signed with (`exp`), where a wait of the watch ends at the latest.
      const { exp } = JSON.parse(Buffer.from(live.split('.')[1], 'base64url').toString()) as { exp: number };
      expect(await accounts.session(live)).toEqual({ id: liveId, expiresAt: exp * 1000 });
      expect(await accounts.liveSessionIds([])).toEqual(new Set());
    });

    // The one watch of the process waits for LIVE_SESSIONS_SQL, so the statement waits for no row lock of another write.
    it('checks many sessions without waiting for a session row another statement holds, and erases its secret later', async () => {
      const idle = await open();
      await reload.secret(idle);
      await usedAgo(idle, IDLE + 1);
      const idleId = await idOf(idle);
      const holder = source.createQueryRunner();
      await holder.connect();
      try {
        await holder.startTransaction();
        await holder.query('SELECT 1 FROM "wallet_session" WHERE "id" = $1 FOR UPDATE', [idleId]);
        // While the row is held the check answers at once: the session is live, its secret is left for later.
        expect(await accounts.liveSessionIds([{ sessionId: idleId, accountId: ACCOUNT }])).toEqual(new Set([idleId]));
        expect(await stored(idle)).not.toBeNull();
      } finally {
        await holder.rollbackTransaction();
        await holder.release();
      }
      expect(await accounts.liveSessionIds([{ sessionId: idleId, accountId: ACCOUNT }])).toEqual(new Set([idleId]));
      expect(await stored(idle)).toBeNull();
    });

    it('creates a secret only within the limit after the sign-in', async () => {
      const late = await open();
      const { jti } = await sessions.verify(late);
      await source.query(
        `UPDATE "wallet_session" SET "issued_at" = now() - make_interval(secs => $2) WHERE "id" = $1`,
        [jti, IDLE],
      );
      expect(await status(reload.secret(late))).toBe('401 SessionInvalid');
      expect(await stored(late)).toBeNull();
      await expect(accounts.requireAccountId(late)).resolves.toBe(ACCOUNT);
    });

    it("erases the idle secrets of the account's other sessions at its next reload call and sign-in", async () => {
      const idle = await open();
      const live = await open();
      const foreign = await open(OTHER_ACCOUNT);
      await reload.secret(idle);
      await reload.secret(live);
      await reload.secret(foreign);
      await usedAgo(idle, IDLE + 1);
      await usedAgo(foreign, IDLE + 1);
      await reload.secret(live);
      expect(await stored(idle)).toBeNull();
      expect(await stored(live)).not.toBeNull();
      expect(await stored(foreign)).not.toBeNull();

      const again = await open();
      await reload.secret(again);
      await usedAgo(again, IDLE + 1);
      await open();
      expect(await stored(again)).toBeNull();
      expect(await stored(live)).not.toBeNull();
      expect(await stored(foreign)).not.toBeNull();
    });

    it('migrates the last use down and up again, starting the rows that exist at the migration', async () => {
      const token = await open();
      const runner = source.createQueryRunner();
      try {
        const migration = new SessionLastUse1799226000000();
        await migration.down(runner);
        expect(await runner.hasColumn('wallet_session', 'last_used_at')).toBe(false);
        expect(await runner.hasColumn('wallet_session', 'reload_ended_at')).toBe(false);
        expect(await runner.hasColumn('wallet_session', 'signalled_at')).toBe(false);
        const beforeUp = await databaseNow();
        await migration.up(runner);
        expect(await runner.hasColumn('wallet_session', 'last_used_at')).toBe(true);
        expect(await runner.hasColumn('wallet_session', 'reload_ended_at')).toBe(true);
        expect(await runner.hasColumn('wallet_session', 'signalled_at')).toBe(true);
        // Existing rows start with a live reload and as sessions that have not signalled, so the idle limit ends no
        // seed of a session that was open at the deployment.
        await expect(accounts.requireReloadLive(token)).resolves.toBeUndefined();
        const [row] = (await source.query(
          `SELECT "signalled_at", "reload_ended_at" FROM "wallet_session" WHERE "id" = $1`,
          [await idOf(token)],
        )) as { signalled_at: Date | null; reload_ended_at: Date | null }[];
        expect(row).toEqual({ signalled_at: null, reload_ended_at: null });
        expect(await usedSince(token, beforeUp)).toBe(true);
      } finally {
        await runner.release();
      }
    });
  });

  it('migrates down and up again', async () => {
    const runner = source.createQueryRunner();
    try {
      const migration = new SessionReloadSecret1799140000000();
      await migration.down(runner);
      expect(await runner.hasColumn('wallet_session', 'reload_secret')).toBe(false);
      await migration.up(runner);
      expect(await runner.hasColumn('wallet_session', 'reload_secret')).toBe(true);
    } finally {
      await runner.release();
    }
  });
});
