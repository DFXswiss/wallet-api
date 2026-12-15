import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import {
  OPEN_SESSION_SQL,
  SessionService,
  WALLET_SESSION_AUDIENCE,
  WALLET_SESSION_ISSUER,
  WALLET_SESSION_IDLE_SECONDS,
  WALLET_SESSION_TOUCH_SECONDS,
  WALLET_SESSION_TTL_SECONDS,
} from '../src/auth/session.service';

const SECRET = 'a-test-session-secret-with-at-least-32-characters';
const SESSION_ID = '5b2f1d94-2b5a-4f45-bca2-4a2e7f9e20ff';

describe('wallet session tokens', () => {
  const previousSecret = process.env.WALLET_SESSION_SECRET;

  afterEach(() => {
    if (previousSecret === undefined) {
      delete process.env.WALLET_SESSION_SECRET;
    } else {
      process.env.WALLET_SESSION_SECRET = previousSecret;
    }
  });

  function service(): SessionService {
    delete process.env.WALLET_SESSION_SECRET;
    return new SessionService(new JwtService(), new ConfigService({ WALLET_SESSION_SECRET: SECRET }));
  }

  it('issues an HMAC token with the wallet issuer and audience for a stored session row', async () => {
    const queries: unknown[][] = [];
    const manager = {
      query: async (sql: string, parameters: unknown[]) => {
        queries.push([sql, parameters]);
        return [{ id: SESSION_ID }];
      },
    };
    const sessions = service();
    const token = await sessions.issue('5b2f1d94-2b5a-4f45-bca2-4a2e7f9e2028', manager as any);
    expect(queries).toEqual([
      [
        OPEN_SESSION_SQL,
        ['5b2f1d94-2b5a-4f45-bca2-4a2e7f9e2028', WALLET_SESSION_TTL_SECONDS, WALLET_SESSION_IDLE_SECONDS],
      ],
    ]);
    const payload = await new JwtService().verifyAsync(token, { secret: SECRET });
    expect(payload.iss).toBe(WALLET_SESSION_ISSUER);
    expect(payload.aud).toBe(WALLET_SESSION_AUDIENCE);
    expect(payload.sub).toBe('5b2f1d94-2b5a-4f45-bca2-4a2e7f9e2028');
    expect(payload.jti).toBe(SESSION_ID);
    expect(payload.exp - payload.iat).toBe(12 * 60 * 60);
    await expect(sessions.verify(token)).resolves.toMatchObject({
      sub: '5b2f1d94-2b5a-4f45-bca2-4a2e7f9e2028',
      jti: SESSION_ID,
    });
  });

  it('refuses a token without a session id, as tokens issued before sign-out existed', async () => {
    const legacy = new JwtService().sign(
      { sub: '5b2f1d94-2b5a-4f45-bca2-4a2e7f9e2028' },
      { secret: SECRET, issuer: WALLET_SESSION_ISSUER, audience: WALLET_SESSION_AUDIENCE, expiresIn: 60 },
    );
    await expect(service().verify(legacy)).rejects.toMatchObject({ response: { code: 'SessionInvalid' } });
    const notUuid = new JwtService().sign(
      { sub: '5b2f1d94-2b5a-4f45-bca2-4a2e7f9e2028' },
      {
        secret: SECRET,
        issuer: WALLET_SESSION_ISSUER,
        audience: WALLET_SESSION_AUDIENCE,
        expiresIn: 60,
        jwtid: 'session-1',
      },
    );
    await expect(service().verify(notUuid)).rejects.toMatchObject({ response: { code: 'SessionInvalid' } });
  });

  it('limits the idle time of a reload secret to 15 minutes, below the lifetime, measured in steps far below it', () => {
    expect(WALLET_SESSION_IDLE_SECONDS).toBe(15 * 60);
    expect(WALLET_SESSION_IDLE_SECONDS).toBeLessThan(WALLET_SESSION_TTL_SECONDS);
    // The session check erases an idle secret only in a write; a step at or above the limit would skip that write.
    expect(WALLET_SESSION_TOUCH_SECONDS).toBeGreaterThan(0);
    expect(WALLET_SESSION_TOUCH_SECONDS * 10).toBeLessThanOrEqual(WALLET_SESSION_IDLE_SECONDS);
  });

  it('refuses a session secret shorter than 32 characters at boot', () => {
    delete process.env.WALLET_SESSION_SECRET;
    const config = new ConfigService({ WALLET_SESSION_SECRET: 'short' });
    const sessionService = new SessionService(new JwtService(), config);
    expect(() => sessionService.onModuleInit()).toThrow();
  });
});
