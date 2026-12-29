import { HttpException } from '@nestjs/common';
import { IsNull, Not, QueryFailedError } from 'typeorm';
import { WalletAccount } from '../src/entities/wallet-account.entity';
import {
  CHALLENGE_LOCK_TIMEOUT_MS,
  CHALLENGE_TTL_SECONDS,
  CLIENT_BEGINS_SQL,
  MAX_LIVE_AUTHENTICATE_CHALLENGES,
  MAX_LIVE_CHALLENGES_PER_CLIENT,
  MAX_LIVE_CHALLENGES_PER_NETWORK,
  MAX_LIVE_REGISTER_CHALLENGES,
  MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT,
  MAX_LIVE_REVOKE_CHALLENGES_PER_NETWORK,
  MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION,
  NETWORK_BEGINS_SQL,
  PasskeyService,
  MIN_EVICTABLE_CHALLENGE_AGE_SECONDS,
  POOL_MAKE_ROOM_SQL,
  RECORD_BEGIN_SQL,
} from '../src/passkey/passkey.service';
import { END_ACCOUNT_SESSIONS_SQL } from '../src/auth/session.service';
import { ClientKeys } from '../src/common/client-key.service';
import { WalletErrors, walletError } from '../src/common/wallet-error';
import { allFeaturesOn, featuresWith } from './wallet-features.fixtures';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const NETWORK = 'c'.repeat(64);
const CLIENT_A: ClientKeys = { key: KEY_A, networkKey: null };
const CLIENT_B: ClientKeys = { key: KEY_B, networkKey: null };
const SESSION_A = 'e'.repeat(64);
const SESSION_B = 'f'.repeat(64);

async function captureError(operation: Promise<unknown>): Promise<HttpException> {
  try {
    await operation;
  } catch (error) {
    if (error instanceof HttpException) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the operation to fail');
}

describe('single-use passkey challenges', () => {
  it('cannot consume a challenge twice', async () => {
    let used = false;
    const challenges = {
      createQueryBuilder: jest.fn(() => {
        let id = '';
        const builder = {
          delete: () => builder,
          from: () => builder,
          where: (_sql: string, params: { id: string }) => {
            id = params.id;
            return builder;
          },
          andWhere: () => builder,
          execute: async () => {
            expect(id).toBe('challenge-1');
            if (used) {
              return { affected: 0 };
            }
            used = true;
            return { affected: 1 };
          },
        };
        return builder;
      }),
    };
    const service = new PasskeyService(
      {} as any,
      challenges as any,
      { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const consume = (service as any).consumeChallenge.bind(service);
    await expect(consume('challenge-1')).resolves.toBeUndefined();
    const error = await captureError(consume('challenge-1'));
    expect(error.getStatus()).toBe(400);
    expect(error.getResponse()).toMatchObject({ code: 'ChallengeInvalid' });
    expect(WalletErrors.challengeInvalid().getStatus()).toBe(400);
  });

  it('rejects an expired challenge before verification', async () => {
    const challengeId = '00000000-0000-4000-8000-000000000001';
    const challenges = {
      findOneBy: jest.fn(async () => ({
        id: challengeId,
        purpose: 'register',
        challenge: 'abc',
        usedAt: null,
        expiresAt: new Date(Date.now() - 1),
      })),
    };
    const service = new PasskeyService(
      {} as any,
      challenges as any,
      { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    await expect(
      (service as any).findUsableChallenge(Buffer.from('{}').toString('base64url'), challengeId, 'register'),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('deletes expired challenges and refuses a new one at a full pool when no challenge of the route is old enough to replace', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(challengeRepository(events, saved, { register: MAX_LIVE_REGISTER_CHALLENGES }));
    const error = await captureError((service as any).storeChallenge('abc', 'register', null, CLIENT_A, 'preset-id'));
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({ code: 'ChallengeRateLimited' });
    expect(events).toEqual(['pre-count:client', 'lock', 'sweep', 'count:client', 'count:pool', `make-room:${KEY_A}`]);
    expect(saved).toEqual([]);

    const accepted: string[] = [];
    const openService = storeService(
      challengeRepository(accepted, saved, { register: MAX_LIVE_REGISTER_CHALLENGES - 1 }),
    );
    const before = Date.now();
    await expect(
      (openService as any).storeChallenge('abc', 'register', null, CLIENT_A, 'preset-id'),
    ).resolves.toMatchObject({ id: 'preset-id', clientKey: KEY_A, clientNetworkKey: null, walletAccountId: null });
    const after = Date.now();
    expect(accepted).toEqual(['pre-count:client', 'lock', 'sweep', 'count:client', 'count:pool', 'save']);
    expect(saved).toHaveLength(1);
    expect(saved[0].id).toBe('preset-id');
    // A challenge outlives the 60-second WebAuthn timeout hint, for passkey sheets that stay open longer.
    expect(CHALLENGE_TTL_SECONDS).toBe(300);
    // It expires the lifetime after a moment within the call, however long the call took (A38: no time window).
    const expiresAt = saved[0].expiresAt?.getTime() ?? 0;
    expect(expiresAt).toBeGreaterThanOrEqual(before + CHALLENGE_TTL_SECONDS * 1000);
    expect(expiresAt).toBeLessThanOrEqual(after + CHALLENGE_TTL_SECONDS * 1000);
  });

  it('stores a login while registrations fill their pool, and refuses one at its own full pool', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(
      challengeRepository(events, saved, {
        register: MAX_LIVE_REGISTER_CHALLENGES,
        authenticate: MAX_LIVE_AUTHENTICATE_CHALLENGES - 1,
      }),
    );
    await expect(
      (service as any).storeChallenge('abc', 'authenticate', null, CLIENT_A, 'login-id'),
    ).resolves.toMatchObject({ id: 'login-id', purpose: 'authenticate' });
    const register = await captureError((service as any).storeChallenge('abc', 'register', null, CLIENT_B));
    expect(register.getStatus()).toBe(429);
    const full = storeService(challengeRepository([], [], { authenticate: MAX_LIVE_AUTHENTICATE_CHALLENGES }));
    const login = await captureError((full as any).storeChallenge('abc', 'authenticate', null, CLIENT_A));
    expect(login.getResponse()).toMatchObject({ code: 'ChallengeRateLimited' });
    expect(saved.map((record) => record.id)).toEqual(['login-id']);
  });

  it('makes room in a full pool with one statement, for challenges older than the eviction age only', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(
      challengeRepository(events, saved, { authenticate: MAX_LIVE_AUTHENTICATE_CHALLENGES, room: 'old-id' }),
    );
    await expect(
      (service as any).storeChallenge('abc', 'authenticate', null, { key: KEY_A, networkKey: NETWORK }, 'login-id'),
    ).resolves.toMatchObject({ id: 'login-id' });
    // The requester's bucket is its network key, else its client key, else null for no known client.
    await (service as any).storeChallenge('abc', 'authenticate', null, CLIENT_B, 'client-id');
    await (service as any).storeChallenge('abc', 'authenticate', null, null, 'anonymous-id');
    expect(events.filter((event) => event.startsWith('make-room'))).toEqual([
      `make-room:${NETWORK}`,
      `make-room:${KEY_B}`,
      'make-room:none',
    ]);
    expect(events.slice(0, 9)).toEqual([
      'pre-count:client',
      'pre-count:network',
      'lock',
      'sweep',
      'count:client',
      'count:network',
      'count:pool',
      `make-room:${NETWORK}`,
      'save',
    ]);
    expect(saved.map((record) => record.id)).toEqual(['login-id', 'client-id', 'anonymous-id']);
    expect(MIN_EVICTABLE_CHALLENGE_AGE_SECONDS).toBe(90);
  });

  it('refuses at a full pool when no challenge of the pool, in any bucket, is old enough to replace', async () => {
    const events: string[] = [];
    const service = storeService(challengeRepository(events, [], { register: MAX_LIVE_REGISTER_CHALLENGES }));
    const error = await captureError((service as any).storeChallenge('abc', 'register', null, CLIENT_A));
    expect(error.getResponse()).toEqual({
      statusCode: 429,
      code: 'ChallengeRateLimited',
      message: 'ChallengeRateLimited',
    });
    expect(events).toEqual(['pre-count:client', 'lock', 'sweep', 'count:client', 'count:pool', `make-room:${KEY_A}`]);
  });

  it('refuses a client at its own limit before the pool is counted and still stores another client', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(
      challengeRepository(events, saved, {
        register: MAX_LIVE_CHALLENGES_PER_CLIENT,
        perClient: { [KEY_A]: MAX_LIVE_CHALLENGES_PER_CLIENT },
      }),
    );
    for (const purpose of ['register', 'authenticate']) {
      const error = await captureError((service as any).storeChallenge('abc', purpose, null, CLIENT_A));
      expect(error.getStatus()).toBe(429);
      expect(error.getResponse()).toEqual({
        statusCode: 429,
        code: 'ChallengeRateLimited',
        message: 'ChallengeRateLimited',
      });
    }
    // The client limit answers before the challenge lock is taken, so before the pool is counted.
    expect(events).toEqual(['pre-count:client', 'pre-count:client']);
    await expect(
      (service as any).storeChallenge('abc', 'authenticate', null, CLIENT_B, 'other-id'),
    ).resolves.toMatchObject({ id: 'other-id', purpose: 'authenticate', clientKey: KEY_B });
    expect(saved.map((record) => record.id)).toEqual(['other-id']);
  });

  it('stores a challenge one below the client limit', async () => {
    const saved: SavedChallenge[] = [];
    const service = storeService(
      challengeRepository([], saved, { perClient: { [KEY_A]: MAX_LIVE_CHALLENGES_PER_CLIENT - 1 } }),
    );
    await expect((service as any).storeChallenge('abc', 'register', null, CLIENT_A, 'id')).resolves.toMatchObject({
      id: 'id',
    });
  });

  it('checks the client limit again under the lock, so a begin that lost the race for the last place is refused', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const counts: LiveCounts = { perClient: { [KEY_A]: MAX_LIVE_CHALLENGES_PER_CLIENT - 1 } };
    // Another begin of the same client stores its challenge while this one waits for the lock.
    counts.onLock = () => {
      counts.perClient = { [KEY_A]: MAX_LIVE_CHALLENGES_PER_CLIENT };
    };
    const service = storeService(challengeRepository(events, saved, counts));
    const error = await captureError((service as any).storeChallenge('abc', 'register', null, CLIENT_A));
    expect(error.getResponse()).toMatchObject({ code: 'ChallengeRateLimited' });
    expect(events).toEqual(['pre-count:client', 'lock', 'sweep', 'count:client']);
    expect(saved).toEqual([]);
  });

  it.each(['register', 'authenticate', 'revoke'])(
    'answers 503 ChallengeLockBusy when the %s transaction runs past its lock timeout',
    async (purpose) => {
      const timeout = new QueryFailedError('SELECT pg_advisory_xact_lock($1::bigint)', [], {
        code: '55P03',
      } as any);
      const service = new PasskeyService(
        {} as any,
        challengeRepository([], [], {}).precheck as any,
        {} as any,
        {} as any,
        { transaction: async () => Promise.reject(timeout) } as any,
        {} as any,
        {} as any,
      );
      const error = await captureError(
        (service as any).storeChallenge('abc', purpose, 'account-a', CLIENT_A, 'id', SESSION_A),
      );
      expect(error.getStatus()).toBe(503);
      expect(error.getResponse()).toEqual({
        statusCode: 503,
        code: 'ChallengeLockBusy',
        message: 'ChallengeLockBusy',
      });
    },
  );

  it('passes any other database error of the challenge transaction on unchanged', async () => {
    const other = new QueryFailedError('INSERT', [], { code: '23505' } as any);
    const plain = new Error('connection lost');
    for (const failure of [other, plain]) {
      const service = new PasskeyService(
        {} as any,
        challengeRepository([], [], {}).precheck as any,
        {} as any,
        {} as any,
        { transaction: async () => Promise.reject(failure) } as any,
        {} as any,
        {} as any,
      );
      await expect((service as any).storeChallenge('abc', 'register', null, CLIENT_A, 'id')).rejects.toBe(failure);
    }
  });

  it('refuses a network at its limit after the client limit and before the pool is counted', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(
      challengeRepository(events, saved, {
        register: MAX_LIVE_CHALLENGES_PER_NETWORK,
        perNetwork: { [NETWORK]: MAX_LIVE_CHALLENGES_PER_NETWORK },
      }),
    );
    // A fresh client of a full network: its own count is 0, the network count refuses.
    const error = await captureError(
      (service as any).storeChallenge('abc', 'register', null, { key: KEY_A, networkKey: NETWORK }),
    );
    expect(error.getResponse()).toEqual({
      statusCode: 429,
      code: 'ChallengeRateLimited',
      message: 'ChallengeRateLimited',
    });
    expect(events).toEqual(['pre-count:client', 'pre-count:network']);
    // Another network and a client without a network key are still served.
    await expect(
      (service as any).storeChallenge('abc', 'authenticate', null, { key: KEY_B, networkKey: 'd'.repeat(64) }, 'v6'),
    ).resolves.toMatchObject({ id: 'v6', clientKey: KEY_B, clientNetworkKey: 'd'.repeat(64) });
    await expect((service as any).storeChallenge('abc', 'register', null, CLIENT_B, 'v4')).resolves.toMatchObject({
      id: 'v4',
      clientNetworkKey: null,
    });
    expect(events.slice(2)).toEqual([
      'pre-count:client',
      'pre-count:network',
      'lock',
      'sweep',
      'count:client',
      'count:network',
      'count:pool',
      'save',
      'pre-count:client',
      'lock',
      'sweep',
      'count:client',
      'count:pool',
      'save',
    ]);
  });

  it('stores a challenge one below the network limit', async () => {
    const service = storeService(
      challengeRepository([], [], { perNetwork: { [NETWORK]: MAX_LIVE_CHALLENGES_PER_NETWORK - 1 } }),
    );
    await expect(
      (service as any).storeChallenge('abc', 'register', null, { key: KEY_A, networkKey: NETWORK }, 'id'),
    ).resolves.toMatchObject({ id: 'id', clientNetworkKey: NETWORK });
  });

  it('stores a revocation when anonymous ceremonies already fill their pools', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(
      challengeRepository(events, saved, {
        register: MAX_LIVE_REGISTER_CHALLENGES,
        authenticate: MAX_LIVE_AUTHENTICATE_CHALLENGES,
      }),
    );
    await expect(
      (service as any).storeChallenge('abc', 'revoke', 'account-1', null, 'preset-id', SESSION_A),
    ).resolves.toMatchObject({
      id: 'preset-id',
      purpose: 'revoke',
      walletAccountId: 'account-1',
      clientKey: null,
      sessionKey: SESSION_A,
    });
    // A revocation reads only its own session's and account's challenges: no pool count.
    expect(events).toEqual(['lock', 'sweep', 'list:session', 'count:revoke-no-client', 'save']);
    expect(saved).toHaveLength(1);
    expect(saved[0].id).toBe('preset-id');
  });

  it('replaces the oldest revocation of a session at its limit and never touches another session', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    // A stolen session of account A holds its limit of open revocations.
    const service = storeService(
      challengeRepository(events, saved, {
        perSession: { [`account-a/${SESSION_A}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION },
      }),
    );
    await expect(
      (service as any).storeChallenge('abc', 'revoke', 'account-a', null, 'thief-id', SESSION_A),
    ).resolves.toMatchObject({ id: 'thief-id', sessionKey: SESSION_A });
    expect(events).toEqual(['lock', 'sweep', 'list:session', 'evict:old-0', 'save']);
    // The owner's other session of the same account begins its revocation without evicting anything.
    await expect(
      (service as any).storeChallenge('abc', 'revoke', 'account-a', null, 'owner-id', SESSION_B),
    ).resolves.toMatchObject({ id: 'owner-id', walletAccountId: 'account-a', sessionKey: SESSION_B });
    expect(events.slice(5)).toEqual(['lock', 'sweep', 'list:session', 'count:revoke-no-client', 'save']);
    expect(saved.map((record) => record.id)).toEqual(['thief-id', 'owner-id']);
  });

  it('evicts every surplus revocation of a session, oldest first', async () => {
    const events: string[] = [];
    const service = storeService(
      challengeRepository(events, [], {
        perSession: { [`account-a/${SESSION_A}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION + 1 },
      }),
    );
    await (service as any).storeChallenge('abc', 'revoke', 'account-a', null, 'id', SESSION_A);
    expect(events).toContain('evict:old-0,old-1');
  });

  it('refuses a revocation that adds a row once its account holds its limit on the client or network', async () => {
    const events: string[] = [];
    const service = storeService(
      challengeRepository(events, [], {
        revokePerClient: { [`account-a/${KEY_A}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT },
        revokePerNetwork: { [`account-a/${NETWORK}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_NETWORK },
        // Ceremonies of the same client do not count against revocations.
        perClient: { [KEY_B]: MAX_LIVE_CHALLENGES_PER_CLIENT },
      }),
    );
    const full = await captureError(
      (service as any).storeChallenge('abc', 'revoke', 'account-a', CLIENT_A, 'id', SESSION_A),
    );
    expect(full.getResponse()).toEqual({
      statusCode: 429,
      code: 'ChallengeRateLimited',
      message: 'ChallengeRateLimited',
    });
    expect(events).toEqual(['lock', 'sweep', 'list:session', 'count:revoke-client']);
    const network = await captureError(
      (service as any).storeChallenge(
        'abc',
        'revoke',
        'account-a',
        { key: KEY_B, networkKey: NETWORK },
        'id',
        SESSION_A,
      ),
    );
    expect(network.getStatus()).toBe(429);
    expect(events.slice(4)).toEqual(['lock', 'sweep', 'list:session', 'count:revoke-client', 'count:revoke-network']);
    // Another account on the same full client and network is served: only its own rows count.
    await expect(
      (service as any).storeChallenge(
        'abc',
        'revoke',
        'account-b',
        { key: KEY_A, networkKey: NETWORK },
        'b-id',
        SESSION_B,
      ),
    ).resolves.toMatchObject({ id: 'b-id', walletAccountId: 'account-b' });
  });

  it('limits revocations without a client address per account, never an account without live ones', async () => {
    const events: string[] = [];
    const service = storeService(
      challengeRepository(events, [], {
        revokePerClient: { 'account-a/none': MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT },
      }),
    );
    const error = await captureError(
      (service as any).storeChallenge('abc', 'revoke', 'account-a', null, 'a', SESSION_A),
    );
    expect(error.getStatus()).toBe(429);
    expect(events).toEqual(['lock', 'sweep', 'list:session', 'count:revoke-no-client']);
    await expect(
      (service as any).storeChallenge('abc', 'revoke', 'account-b', null, 'b', SESSION_B),
    ).resolves.toMatchObject({ id: 'b', clientKey: null, clientNetworkKey: null });
  });

  it('stores a revocation one below its client and network limits, with the client keys', async () => {
    const events: string[] = [];
    const service = storeService(
      challengeRepository(events, [], {
        revokePerClient: { [`account-a/${KEY_A}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT - 1 },
        revokePerNetwork: { [`account-a/${NETWORK}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_NETWORK - 1 },
      }),
    );
    await expect(
      (service as any).storeChallenge(
        'abc',
        'revoke',
        'account-a',
        { key: KEY_A, networkKey: NETWORK },
        'id',
        SESSION_A,
      ),
    ).resolves.toMatchObject({ id: 'id', clientKey: KEY_A, clientNetworkKey: NETWORK, sessionKey: SESSION_A });
    expect(events).toEqual(['lock', 'sweep', 'list:session', 'count:revoke-client', 'count:revoke-network', 'save']);
  });

  it('lets a session at its limit replace its oldest revocation even when its client is full', async () => {
    const events: string[] = [];
    const service = storeService(
      challengeRepository(events, [], {
        perSession: { [`account-a/${SESSION_A}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION },
        sessionClient: CLIENT_A,
        revokePerClient: { [`account-a/${KEY_A}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT },
      }),
    );
    await expect(
      (service as any).storeChallenge('abc', 'revoke', 'account-a', CLIENT_A, 'id', SESSION_A),
    ).resolves.toMatchObject({ id: 'id' });
    // The replaced row was in the same client bucket, so no bucket grows and the client limit is not read.
    expect(events).toEqual(['lock', 'sweep', 'list:session', 'evict:old-0', 'save']);
  });

  // A session at its limit must not move its rows to another client or network to grow the account there.
  it('checks the limits of a replacement from another client and refuses it at its limit there', async () => {
    const events: string[] = [];
    const service = storeService(
      challengeRepository(events, [], {
        perSession: { [`account-a/${SESSION_A}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION },
        sessionClient: CLIENT_A,
        revokePerClient: { [`account-a/${KEY_B}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT },
      }),
    );
    const error = await captureError(
      (service as any).storeChallenge('abc', 'revoke', 'account-a', { key: KEY_B, networkKey: null }, 'id', SESSION_A),
    );
    expect(error.getStatus()).toBe(429);
    expect(events).toEqual(['lock', 'sweep', 'list:session', 'evict:old-0', 'count:revoke-client']);
    // Below the limit of the other client the replacement is stored there.
    const below = storeService(
      challengeRepository(events, [], {
        perSession: { [`account-a/${SESSION_A}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION },
        sessionClient: CLIENT_A,
        revokePerClient: { [`account-a/${KEY_B}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT - 1 },
      }),
    );
    await expect(
      (below as any).storeChallenge('abc', 'revoke', 'account-a', { key: KEY_B, networkKey: null }, 'id', SESSION_A),
    ).resolves.toMatchObject({ id: 'id', clientKey: KEY_B });
  });

  it('checks the limits of a replacement from the same client but another network and refuses it there', async () => {
    const events: string[] = [];
    const service = storeService(
      challengeRepository(events, [], {
        perSession: { [`account-a/${SESSION_A}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION },
        sessionClient: { key: KEY_A, networkKey: 'd'.repeat(64) },
        revokePerNetwork: { [`account-a/${NETWORK}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_NETWORK },
      }),
    );
    const error = await captureError(
      (service as any).storeChallenge(
        'abc',
        'revoke',
        'account-a',
        { key: KEY_A, networkKey: NETWORK },
        'id',
        SESSION_A,
      ),
    );
    expect(error.getStatus()).toBe(429);
    expect(events).toEqual([
      'lock',
      'sweep',
      'list:session',
      'evict:old-0',
      'count:revoke-client',
      'count:revoke-network',
    ]);
  });

  it('stores a revocation one below the session limit without evicting', async () => {
    const events: string[] = [];
    const service = storeService(
      challengeRepository(events, [], {
        perSession: { [`account-a/${SESSION_A}`]: MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION - 1 },
      }),
    );
    await expect(
      (service as any).storeChallenge('abc', 'revoke', 'account-a', null, 'id', SESSION_A),
    ).resolves.toMatchObject({ id: 'id' });
    expect(events).toEqual(['lock', 'sweep', 'list:session', 'count:revoke-no-client', 'save']);
  });

  it.each<[string, string | null, ClientKeys | null, string | null]>([
    ['register', null, { key: '', networkKey: null }, null],
    ['authenticate', null, { key: '', networkKey: null }, null],
    ['revoke', null, CLIENT_A, SESSION_A],
    ['revoke', '', null, SESSION_A],
    ['revoke', 'account-a', null, null],
    ['revoke', 'account-a', null, ''],
  ])(
    'refuses a %s challenge without its owner before any database access',
    async (purpose, account, client, session) => {
      const events: string[] = [];
      const service = storeService(challengeRepository(events, [], {}));
      await expect((service as any).storeChallenge('abc', purpose, account, client, 'id', session)).rejects.toThrow(
        /needs/,
      );
      expect(events).toEqual([]);
    },
  );

  it('counts a ceremony without a known client in its pool only', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(
      challengeRepository(events, saved, { authenticate: MAX_LIVE_AUTHENTICATE_CHALLENGES - 1 }),
    );
    await expect((service as any).storeChallenge('abc', 'authenticate', null, null, 'id')).resolves.toMatchObject({
      id: 'id',
      clientKey: null,
      clientNetworkKey: null,
    });
    expect(events).toEqual(['lock', 'sweep', 'count:pool', 'save']);
    const full = storeService(challengeRepository([], [], { register: MAX_LIVE_REGISTER_CHALLENGES }));
    const error = await captureError((full as any).storeChallenge('abc', 'register', null, null));
    expect(error.getStatus()).toBe(429);
  });

  it('passes the client key of the request to register and authenticate', async () => {
    const service = new PasskeyService(
      { findOneBy: jest.fn() } as any,
      {} as any,
      { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const store = jest.fn(
      async (_challenge: string, purpose: string, _account: unknown, _client: unknown, id?: string) => ({
        id: id ?? 'generated',
        purpose,
      }),
    );
    (service as any).storeChallenge = store;
    await service.beginRegistration(CLIENT_A);
    await service.beginAuthentication(undefined, CLIENT_B);
    expect(store.mock.calls.map((call) => [call[1], call[2], call[3]])).toEqual([
      ['register', null, CLIENT_A],
      ['authenticate', null, CLIENT_B],
    ]);
  });

  it('locks the account and the credential before it samples the revocation clock', async () => {
    const events: string[] = [];
    const updates: Array<{ revokedAt?: Date; sessionValidAfter?: Date }> = [];
    const challengeId = '00000000-0000-4000-8000-000000000001';
    const accountId = '00000000-0000-4000-8000-000000000002';
    const clientDataJSON = Buffer.from(JSON.stringify({ challenge: 'abc' })).toString('base64url');
    const credential = {
      id: 'cred-row',
      credentialId: 'cred',
      publicKey: 'pk',
      walletAccountId: accountId,
      revokedAt: null,
      transports: '[]',
    };
    const manager = {
      createQueryBuilder: (entity?: unknown) => {
        if (entity) {
          const builder = {
            setLock: () => {
              events.push(entity === WalletAccount ? 'lock account' : 'lock credential');
              return builder;
            },
            where: () => builder,
            andWhere: () => builder,
            getOne: async () => (entity === WalletAccount ? { id: accountId } : credential),
          };
          return builder;
        }
        const deleted = {
          delete: () => deleted,
          from: () => deleted,
          where: () => deleted,
          andWhere: () => deleted,
          execute: async () => ({ affected: 1 }),
        };
        return deleted;
      },
      count: async () => {
        events.push('count');
        return 1;
      },
      update: async (_entity: unknown, _criteria: unknown, values: { revokedAt?: Date; sessionValidAfter?: Date }) => {
        updates.push(values);
        return { affected: 1 };
      },
      query: async (sql: string, parameters: unknown[]) => {
        events.push(sql === END_ACCOUNT_SESSIONS_SQL ? `end sessions of ${parameters[0]}` : 'other query');
        return [[], 1];
      },
    };
    const service = new PasskeyService(
      { findOneBy: async () => credential } as any,
      {
        findOneBy: async () => ({
          id: challengeId,
          purpose: 'revoke',
          challenge: 'abc',
          usedAt: null,
          expiresAt: new Date(Date.now() + 60_000),
          walletAccountId: accountId,
        }),
      } as any,
      { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
      {} as any,
      { transaction: async (run: (tx: typeof manager) => Promise<unknown>) => run(manager) } as any,
      { verifyAuthentication: async () => ({ verified: true }) } as any,
      allFeaturesOn(),
    );
    const stamped = new Date('2026-11-05T12:00:01.250Z');
    (service as any).currentTime = () => {
      events.push('now');
      return stamped;
    };
    await expect(
      service.finishRevocation(accountId, {
        challengeId,
        response: { id: 'cred', response: { clientDataJSON } },
      }),
    ).resolves.toEqual({ revokedAt: stamped.toISOString() });
    expect(events).toEqual(['lock account', 'lock credential', 'count', 'now', `end sessions of ${accountId}`]);
    expect(updates).toEqual([{ revokedAt: stamped }, { sessionValidAfter: stamped }]);
  });

  it('stores a changed backup flag on the locked credential before revoking it', async () => {
    const updates: Array<{ revokedAt?: Date; backedUp?: boolean; sessionValidAfter?: Date }> = [];
    const challengeId = '00000000-0000-4000-8000-000000000001';
    const accountId = '00000000-0000-4000-8000-000000000002';
    const clientDataJSON = Buffer.from(JSON.stringify({ challenge: 'abc' })).toString('base64url');
    const credential = {
      id: 'cred-row',
      credentialId: 'cred',
      publicKey: 'pk',
      walletAccountId: accountId,
      revokedAt: null,
      backedUp: false,
      transports: '[]',
    };
    const manager = {
      createQueryBuilder: (entity?: unknown) => {
        if (entity) {
          return {
            setLock: () => manager.createQueryBuilder(entity),
            where: () => manager.createQueryBuilder(entity),
            andWhere: () => manager.createQueryBuilder(entity),
            getOne: async () => credential,
          };
        }
        return {
          delete: () => manager.createQueryBuilder(),
          from: () => manager.createQueryBuilder(),
          where: () => manager.createQueryBuilder(),
          andWhere: () => manager.createQueryBuilder(),
          execute: async () => ({ affected: 1 }),
        };
      },
      count: async () => 0,
      update: async (_entity: unknown, _criteria: unknown, values: { revokedAt?: Date; backedUp?: boolean }) => {
        updates.push(values);
        return { affected: 1 };
      },
      query: async () => [[], 1],
    };
    const service = new PasskeyService(
      { findOneBy: async () => credential } as any,
      {
        findOneBy: async () => ({
          id: challengeId,
          purpose: 'revoke',
          challenge: 'abc',
          usedAt: null,
          expiresAt: new Date(Date.now() + 60_000),
          walletAccountId: accountId,
        }),
      } as any,
      { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
      {} as any,
      { transaction: async (run: (tx: typeof manager) => Promise<unknown>) => run(manager) } as any,
      { verifyAuthentication: async () => ({ verified: true, backedUp: true }) } as any,
      allFeaturesOn(),
    );
    await service.finishRevocation(accountId, {
      challengeId,
      confirmLast: true,
      response: { id: 'cred', response: { clientDataJSON } },
    });
    expect(updates[0]).toMatchObject({ backedUp: true });
  });

  describe('the last active passkey', () => {
    const challengeId = '00000000-0000-4000-8000-000000000031';
    const accountId = '00000000-0000-4000-8000-000000000032';
    const clientDataJSON = Buffer.from(JSON.stringify({ challenge: 'abc' })).toString('base64url');

    function revocation(options: { others: number; owner?: boolean; featureOff?: boolean }) {
      const updates: Array<Record<string, unknown>> = [];
      const deletes: string[] = [];
      const counted: Array<{ where: Record<string, unknown> }> = [];
      const ended: string[] = [];
      const credential = {
        id: 'cred-row',
        credentialId: 'cred',
        publicKey: 'pk',
        walletAccountId: accountId,
        revokedAt: null,
        transports: '[]',
      };
      const manager = {
        createQueryBuilder: (entity?: unknown) => {
          if (entity) {
            const builder = {
              setLock: () => builder,
              where: () => builder,
              andWhere: () => builder,
              getOne: async () => {
                if (entity === WalletAccount) {
                  return options.owner === false ? null : { id: accountId };
                }
                return credential;
              },
            };
            return builder;
          }
          // The revoke deletes the challenge and, with the passkey, its key slots of imported seeds (M-03 part B).
          let target: unknown;
          const deleted = {
            delete: () => deleted,
            from: (from: unknown) => {
              target = from;
              return deleted;
            },
            where: () => deleted,
            andWhere: () => deleted,
            execute: async () => {
              deletes.push(target === 'encrypted_secret_slot' ? 'encrypted_secret_slot' : challengeId);
              return { affected: 1 };
            },
          };
          return deleted;
        },
        count: async (_entity: unknown, query: { where: Record<string, unknown> }) => {
          counted.push(query);
          return options.others;
        },
        update: async (_entity: unknown, _criteria: unknown, values: Record<string, unknown>) => {
          updates.push(values);
          return { affected: 1 };
        },
        // A revocation ends every session of the account in its transaction.
        query: async (sql: string, parameters: unknown[]) => {
          ended.push(sql === END_ACCOUNT_SESSIONS_SQL ? String(parameters[0]) : 'other query');
          return [[], 1];
        },
      };
      const service = new PasskeyService(
        { findOneBy: async () => credential } as any,
        {
          findOneBy: async () => ({
            id: challengeId,
            purpose: 'revoke',
            challenge: 'abc',
            usedAt: null,
            expiresAt: new Date(Date.now() + 60_000),
            walletAccountId: accountId,
          }),
        } as any,
        { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
        {} as any,
        { transaction: async (run: (tx: typeof manager) => Promise<unknown>) => run(manager) } as any,
        { verifyAuthentication: async () => ({ verified: true }) } as any,
        options.featureOff ? featuresWith({ lastPasskeyConfirmation: false }) : allFeaturesOn(),
      );
      return { service, updates, deletes, counted, ended };
    }

    const body = (extra: Record<string, unknown> = {}) => ({
      challengeId,
      response: { id: 'cred', response: { clientDataJSON } },
      ...extra,
    });

    it('refuses the last passkey without confirmLast, keeps it active and uses up the challenge', async () => {
      const { service, updates, deletes, counted, ended } = revocation({ others: 0 });
      const error = await captureError(service.finishRevocation(accountId, body()));
      expect(error.getStatus()).toBe(409);
      expect(error.getResponse()).toEqual({ statusCode: 409, code: 'LastCredential', message: 'LastCredential' });
      expect(updates).toEqual([]);
      // The refusal leaves the sessions of the account open.
      expect(ended).toEqual([]);
      expect(deletes).toEqual([challengeId]);
      expect(counted).toHaveLength(1);
      expect(counted[0].where).toMatchObject({ walletAccountId: accountId });
      expect(counted[0].where.revokedAt).toEqual(IsNull());
      expect(counted[0].where.id).toEqual(Not('cred-row'));
    });

    it.each([['true'], [1], [{}], [false], [null]])(
      'counts only the boolean true as the confirmation (%p)',
      async (confirmLast) => {
        const { service, updates } = revocation({ others: 0 });
        const error = await captureError(service.finishRevocation(accountId, body({ confirmLast })));
        expect(error.getResponse()).toMatchObject({ code: 'LastCredential' });
        expect(updates).toEqual([]);
      },
    );

    it('revokes the last passkey with confirmLast: true', async () => {
      const { service, updates, deletes, ended } = revocation({ others: 0 });
      await expect(service.finishRevocation(accountId, body({ confirmLast: true }))).resolves.toEqual({
        revokedAt: expect.any(String),
      });
      expect(deletes).toEqual([challengeId, 'encrypted_secret_slot']);
      expect(ended).toEqual([accountId]);
      expect(updates).toEqual([{ revokedAt: expect.any(Date) }, { sessionValidAfter: expect.any(Date) }]);
    });

    it('revokes one of two passkeys without a confirmation', async () => {
      const { service, updates } = revocation({ others: 1 });
      await expect(service.finishRevocation(accountId, body())).resolves.toEqual({ revokedAt: expect.any(String) });
      expect(updates).toHaveLength(2);
    });

    it('revokes the last passkey without confirmLast while the feature lastPasskeyConfirmation is off', async () => {
      const { service, updates, deletes, ended } = revocation({ others: 0, featureOff: true });
      await expect(service.finishRevocation(accountId, body())).resolves.toEqual({ revokedAt: expect.any(String) });
      expect(deletes).toEqual([challengeId, 'encrypted_secret_slot']);
      expect(ended).toEqual([accountId]);
      expect(updates).toEqual([{ revokedAt: expect.any(Date) }, { sessionValidAfter: expect.any(Date) }]);
    });

    it('answers 401 SessionInvalid when the account row is gone', async () => {
      const { service, updates, deletes, counted } = revocation({ others: 0, owner: false });
      const error = await captureError(service.finishRevocation(accountId, body({ confirmLast: true })));
      expect(error.getResponse()).toMatchObject({ statusCode: 401, code: 'SessionInvalid' });
      expect(counted).toEqual([]);
      expect(deletes).toEqual([]);
      expect(updates).toEqual([]);
    });
  });

  it('stores a changed backup flag during authentication', async () => {
    const updates: Array<{ backedUp?: boolean }> = [];
    const challengeId = '00000000-0000-4000-8000-000000000011';
    const accountId = '00000000-0000-4000-8000-000000000012';
    const clientDataJSON = Buffer.from(JSON.stringify({ challenge: 'abc' })).toString('base64url');
    const credential = {
      id: 'cred-row',
      credentialId: 'cred',
      publicKey: 'pk',
      walletAccountId: accountId,
      revokedAt: null,
      backedUp: false,
      transports: '[]',
    };
    const manager = {
      createQueryBuilder: (entity?: unknown) => {
        if (entity) {
          return {
            setLock: () => manager.createQueryBuilder(entity),
            where: () => manager.createQueryBuilder(entity),
            andWhere: () => manager.createQueryBuilder(entity),
            getOne: async () => credential,
          };
        }
        return {
          delete: () => manager.createQueryBuilder(),
          from: () => manager.createQueryBuilder(),
          where: () => manager.createQueryBuilder(),
          andWhere: () => manager.createQueryBuilder(),
          execute: async () => ({ affected: 1 }),
        };
      },
      update: async (_entity: unknown, _criteria: unknown, values: { backedUp?: boolean }) => {
        updates.push(values);
        return { affected: 1 };
      },
    };
    const service = new PasskeyService(
      { findOneBy: async () => credential } as any,
      {
        findOneBy: async () => ({
          id: challengeId,
          purpose: 'authenticate',
          challenge: 'abc',
          usedAt: null,
          expiresAt: new Date(Date.now() + 60_000),
          walletAccountId: null,
        }),
      } as any,
      { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
      { issue: () => 'token' } as any,
      { transaction: async (run: (tx: typeof manager) => Promise<unknown>) => run(manager) } as any,
      { verifyAuthentication: async () => ({ verified: true, backedUp: true }) } as any,
      {} as any,
    );
    await expect(
      service.finishAuthentication({
        challengeId,
        response: { id: 'cred', response: { clientDataJSON } },
      }),
    ).resolves.toEqual({ token: 'token', accountId });
    expect(updates).toEqual([{ backedUp: true }]);
  });

  it('records a stored ceremony of a known client until its challenge expires, and nothing else', async () => {
    const recorded: unknown[][] = [];
    const saved: SavedChallenge[] = [];
    const client: ClientKeys = { key: KEY_A, networkKey: NETWORK };
    const service = storeService(challengeRepository([], saved, { recorded }));
    await (service as any).storeChallenge('abc', 'authenticate', null, client, 'id-1');
    expect(recorded).toHaveLength(1);
    const [now, key, network, expiresAt] = recorded[0] as [Date, string, string, Date];
    expect([key, network]).toEqual([KEY_A, NETWORK]);
    // The record counts as long as the challenge would live, also once a finish used it or a full pool displaced it.
    expect(expiresAt.getTime() - now.getTime()).toBe(CHALLENGE_TTL_SECONDS * 1000);
    expect(expiresAt).toEqual(saved[0].expiresAt);
    // A client without a network key is recorded with its client key only.
    await (service as any).storeChallenge('abc', 'register', null, CLIENT_A, 'id-2');
    expect(recorded[1].slice(1, 3)).toEqual([KEY_A, null]);
    // Without a public client address, for a revocation, and for a begin that a limit or a full pool refuses, nothing.
    await (service as any).storeChallenge('abc', 'register', null, null, 'id-3');
    await (service as any).storeChallenge('abc', 'revoke', 'account-a', client, 'id-4', SESSION_A);
    const full = storeService(challengeRepository([], [], { register: MAX_LIVE_REGISTER_CHALLENGES, recorded }));
    await expect((full as any).storeChallenge('abc', 'register', null, client)).rejects.toMatchObject({ status: 429 });
    const atLimit = storeService(
      challengeRepository([], [], { perNetwork: { [NETWORK]: MAX_LIVE_CHALLENGES_PER_NETWORK }, recorded }),
    );
    await expect((atLimit as any).storeChallenge('abc', 'register', null, client)).rejects.toMatchObject({
      status: 429,
    });
    expect(recorded).toHaveLength(2);
    expect(saved.map((row) => row.id)).toEqual(['id-1', 'id-2', 'id-3', 'id-4']);
  });

  it('runs the hook of a registration once, in its transaction after the account and credential are saved', async () => {
    const events: string[] = [];
    const { service, body } = registrationFinishService(async (value) => {
      events.push('save');
      return value;
    });
    const hook = () => {
      events.push('hook');
    };
    await expect(service.finishRegistration(body, hook)).resolves.toMatchObject({ token: 'token' });
    // Once, after the account and its credential are saved in the transaction.
    expect(events).toEqual(['save', 'save', 'hook']);
  });

  it('never runs the hook of a registration whose body, challenge or attestation is invalid', async () => {
    const hook = jest.fn();
    const { service, body } = registrationFinishService(async (value) => value);
    await expect(service.finishRegistration({}, hook)).rejects.toMatchObject({ status: 400 });
    await expect(service.finishRegistration(undefined, hook)).rejects.toMatchObject({ status: 400 });
    (service as any).verifier = { verifyRegistration: async () => ({ verified: false }) };
    await expect(service.finishRegistration(body, hook)).rejects.toMatchObject({
      status: 400,
      response: { code: 'ChallengeInvalid' },
    });
    (service as any).challenges = { findOneBy: async () => null };
    await expect(service.finishRegistration(body, hook)).rejects.toMatchObject({
      status: 400,
      response: { code: 'ChallengeInvalid' },
    });
    expect(hook).not.toHaveBeenCalled();
  });

  it('passes a refusal of the hook on from inside the transaction, so the transaction rolls back', async () => {
    const events: string[] = [];
    const { service, body } = registrationFinishService(async (value) => {
      events.push('save');
      return value;
    });
    let inTransaction = false;
    const run = (service as any).dataSource.transaction;
    (service as any).dataSource.transaction = async (work: (manager: unknown) => Promise<unknown>) =>
      run(async (manager: unknown) => {
        inTransaction = true;
        try {
          return await work(manager);
        } finally {
          inTransaction = false;
        }
      });
    const error = await captureError(
      service.finishRegistration(body, () => {
        events.push(`hook in transaction: ${inTransaction}`);
        throw walletError(429, 'RegistrationRateLimited');
      }),
    );
    // Not mapped to 409; on Postgres the account and the used challenge are rolled back
    // (test/passkey/registration-finish.db-spec.ts).
    expect(error.getStatus()).toBe(429);
    expect(events).toEqual(['save', 'save', 'hook in transaction: true']);
  });

  it('never runs the hook of a registration whose credential is already registered', async () => {
    const hook = jest.fn();
    let saves = 0;
    const { service, body } = registrationFinishService(async (value) => {
      saves += 1;
      if (saves === 2) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      }
      return value;
    });
    await expect(service.finishRegistration(body, hook)).rejects.toMatchObject({ status: 409 });
    expect(hook).not.toHaveBeenCalled();
  });

  it('maps a duplicate credential id to 409', async () => {
    let saves = 0;
    const { service, body } = registrationFinishService(async (value) => {
      saves += 1;
      if (saves === 2) {
        const error = new Error('duplicate key') as Error & { code: string };
        error.code = '23505';
        throw error;
      }
      return { id: 'account', ...(value as object) };
    });
    const error = await captureError(service.finishRegistration(body));
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toMatchObject({
      statusCode: 409,
      code: 'PasskeyCredentialAlreadyRegistered',
      message: 'PasskeyCredentialAlreadyRegistered',
    });
  });

  it('leaves a different database error unchanged', async () => {
    const { service, body } = registrationFinishService(async () => {
      const error = new Error('foreign key') as Error & { code: string };
      error.code = '23503';
      throw error;
    });
    await expect(service.finishRegistration(body)).rejects.toMatchObject({ code: '23503' });
  });
});

function registrationFinishService(save: (value: unknown) => Promise<unknown>) {
  const challengeId = '00000000-0000-4000-8000-000000000021';
  const clientDataJSON = Buffer.from(JSON.stringify({ challenge: 'abc' })).toString('base64url');
  const manager = {
    createQueryBuilder: () => {
      const deleted = {
        delete: () => deleted,
        from: () => deleted,
        where: () => deleted,
        andWhere: () => deleted,
        execute: async () => ({ affected: 1 }),
      };
      return deleted;
    },
    create: (_entity: unknown, value: unknown) => value,
    save,
  };
  const service = new PasskeyService(
    {} as any,
    {
      findOneBy: async () => ({
        id: challengeId,
        purpose: 'register',
        challenge: 'abc',
        usedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        walletAccountId: null,
      }),
    } as any,
    { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
    { issue: () => 'token' } as any,
    { transaction: async (run: (tx: typeof manager) => Promise<unknown>) => run(manager) } as any,
    {
      verifyRegistration: async () => ({
        verified: true,
        credentialId: 'cred',
        publicKey: 'pk',
        counter: 0,
        backupEligible: true,
        backedUp: false,
        transports: [],
      }),
    } as any,
    {} as any,
  );
  return {
    service,
    body: {
      challengeId,
      response: { id: 'cred', response: { clientDataJSON } },
    },
  };
}

type SavedChallenge = {
  id?: string;
  purpose?: string;
  walletAccountId?: string | null;
  clientKey?: string | null;
  clientNetworkKey?: string | null;
  expiresAt?: Date;
};

type LiveCounts = {
  register?: number;
  authenticate?: number;
  /** Register and authenticate begins within the challenge lifetime per client key and per network key. */
  perClient?: Record<string, number>;
  perNetwork?: Record<string, number>;
  /** Receives the parameters of every recorded begin (`RECORD_BEGIN_SQL`) when given. */
  recorded?: unknown[][];
  /** Live revocations per `<account>/<session key>`. */
  perSession?: Record<string, number>;
  /** The client of the listed revocations of a session (default: no client address). */
  sessionClient?: ClientKeys | null;
  /** Live revocations of one account per `<account>/<client key>`, or `<account>/none` without a client. */
  revokePerClient?: Record<string, number>;
  /** Live revocations of one account per `<account>/<network key>`. */
  revokePerNetwork?: Record<string, number>;
  /** The id the full-pool statement deletes; absent when it finds nothing to replace. */
  room?: string;
  /** Runs when the challenge lock is taken, for example to let another begin win the race to a client's last place. */
  onLock?: () => void;
};

function storeService(challenges: ReturnType<typeof challengeRepository>): PasskeyService {
  return new PasskeyService(
    {} as any,
    challenges.precheck as any,
    { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
    {} as any,
    { transaction: async (run: (manager: unknown) => Promise<unknown>) => run(challenges.manager) } as any,
    {} as any,
    {} as any,
  );
}

/**
 * A challenge repository whose live counts come from `counts`. Each count must select unexpired rows. A count of the
 * register and authenticate begins of one client or network answers `perClient`/`perNetwork`; a count of the
 * revocations of the caller's account answers `revokePerClient` under `<account>/<client key>` (`<account>/none`
 * without a client) or `revokePerNetwork` under `<account>/<network key>` (0 when absent). An unfiltered count must
 * select one ceremony and answers the count of its pool. The list of one session's revocations has as many rows as
 * `perSession` names; `delete` records the evicted ids.
 */
function challengeRepository(events: string[], saved: SavedChallenge[], counts: LiveCounts) {
  let timeoutSet = false;
  const repository = {
    // `prefix` marks the counts of the check before the lock (`pre-`).
    createQueryBuilder: (alias?: string, prefix = '') => {
      if (alias) {
        let clause = '';
        const params: Record<string, unknown> = {};
        const order: string[] = [];
        const counter = {
          where: (sql: string, values: Record<string, unknown> = {}) => {
            clause = sql;
            Object.assign(params, values);
            return counter;
          },
          andWhere: (sql: string, values: Record<string, unknown> = {}) => {
            clause = `${clause} ${sql}`;
            Object.assign(params, values);
            return counter;
          },
          orderBy: (column: string, direction: string) => {
            order.push(`${column} ${direction}`);
            return counter;
          },
          addOrderBy: (column: string, direction: string) => {
            order.push(`${column} ${direction}`);
            return counter;
          },
          getMany: async () => {
            // Only the revocations of one session of one account are listed, oldest first.
            expect(clause).toBe(
              'challenge.expires_at > :now challenge.purpose = :purpose ' +
                'challenge.wallet_account_id = :walletAccountId challenge.session_key = :sessionKey',
            );
            expect(params.purpose).toBe('revoke');
            expect(order).toEqual(['challenge.expires_at ASC', 'challenge.id ASC']);
            events.push('list:session');
            const live = counts.perSession?.[`${params.walletAccountId}/${params.sessionKey}`] ?? 0;
            return Array.from({ length: live }, (_, index) => ({
              id: `old-${index}`,
              clientKey: counts.sessionClient?.key ?? null,
              clientNetworkKey: counts.sessionClient?.networkKey ?? null,
            }));
          },
          getCount: async () => {
            expect(clause).toContain('challenge.expires_at > :now');
            const filtered = ['client_key = ', 'client_key IS NULL', 'client_network_key = '].some((filter) =>
              clause.includes(`challenge.${filter}`),
            );
            if (!filtered) {
              // A pool counts the live challenges of one ceremony only; revocations have none.
              expect(clause).toBe('challenge.expires_at > :now challenge.purpose = :purpose');
              expect(['register', 'authenticate']).toContain(params.purpose);
              events.push('count:pool');
              return counts[params.purpose as 'register' | 'authenticate'] ?? 0;
            }
            expect(params.purpose).toBe('revoke');
            const revocations = clause.includes('challenge.purpose = :purpose');
            expect(clause.includes('challenge.purpose <> :purpose')).toBe(!revocations);
            // Revocations count the caller's own account only; ceremonies count every account.
            expect(clause.includes('challenge.wallet_account_id = :walletAccountId')).toBe(revocations);
            if (!revocations) {
              if (clause.includes('challenge.client_key = :clientKey')) {
                events.push(`${prefix}count:client`);
                return counts.perClient?.[params.clientKey as string] ?? 0;
              }
              expect(clause).toContain('challenge.client_network_key = :clientNetworkKey');
              events.push(`${prefix}count:network`);
              return counts.perNetwork?.[params.clientNetworkKey as string] ?? 0;
            }
            const account = params.walletAccountId as string;
            if (clause.includes('challenge.client_key = :clientKey')) {
              events.push('count:revoke-client');
              return counts.revokePerClient?.[`${account}/${params.clientKey}`] ?? 0;
            }
            if (clause.includes('challenge.client_key IS NULL')) {
              events.push('count:revoke-no-client');
              return counts.revokePerClient?.[`${account}/none`] ?? 0;
            }
            expect(clause).toContain('challenge.client_network_key = :clientNetworkKey');
            events.push('count:revoke-network');
            return counts.revokePerNetwork?.[`${account}/${params.clientNetworkKey}`] ?? 0;
          },
        };
        return counter;
      }
      events.push('sweep');
      const deleted = {
        delete: () => deleted,
        from: () => deleted,
        where: () => deleted,
        execute: async () => ({ affected: 0 }),
      };
      return deleted;
    },
    // The statement of a full register or authenticate pool; which row it picks is tested on Postgres
    // (test/passkey/challenge-pool.db-spec.ts). The begins of one client or network and the record of a begin run on
    // Postgres in test/passkey/ceremony-begins.db-spec.ts.
    query: async (sql: string, params: unknown[], prefix = '') => {
      if (sql === CLIENT_BEGINS_SQL || sql === NETWORK_BEGINS_SQL) {
        const [key, now] = params as [string, Date];
        expect(now).toBeInstanceOf(Date);
        const client = sql === CLIENT_BEGINS_SQL;
        events.push(`${prefix}${client ? 'count:client' : 'count:network'}`);
        return [{ n: (client ? counts.perClient : counts.perNetwork)?.[key] ?? 0 }];
      }
      if (sql === RECORD_BEGIN_SQL) {
        counts.recorded?.push(params);
        return [];
      }
      const [purpose, now, bucket, evictableUntil] = params as [string, Date, string | null, Date];
      expect(sql).toBe(POOL_MAKE_ROOM_SQL);
      expect(['register', 'authenticate']).toContain(purpose);
      // Only challenges at least MIN_EVICTABLE_CHALLENGE_AGE_SECONDS old: they expire within the rest of the lifetime.
      expect(evictableUntil.getTime() - now.getTime()).toBe(
        (CHALLENGE_TTL_SECONDS - MIN_EVICTABLE_CHALLENGE_AGE_SECONDS) * 1000,
      );
      events.push(`make-room:${bucket ?? 'none'}`);
      return counts.room ? [{ id: counts.room }] : [];
    },
    create: (data: { id?: string }) => data,
    delete: async (ids: string[]) => {
      events.push(`evict:${ids.join(',')}`);
      return { affected: ids.length };
    },
    save: async (record: { id?: string }) => {
      events.push('save');
      saved.push(record);
      return record;
    },
  };
  return {
    // The repository the service holds: the check before the lock reads through it.
    precheck: {
      createQueryBuilder: (alias: string) => repository.createQueryBuilder(alias, 'pre-'),
      // The check before the lock counts begin records only; it never records, sweeps or makes room.
      query: (sql: string, params: unknown[]) => {
        expect([CLIENT_BEGINS_SQL, NETWORK_BEGINS_SQL]).toContain(sql);
        return repository.query(sql, params, 'pre-');
      },
    },
    manager: {
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('set_config')) {
          expect(sql).toBe(`SELECT set_config('lock_timeout', $1, true)`);
          expect(params).toEqual([`${CHALLENGE_LOCK_TIMEOUT_MS}ms`]);
          timeoutSet = true;
          return;
        }
        expect(sql).toContain('pg_advisory_xact_lock');
        // The wait for the lock is bounded in the same transaction.
        expect(timeoutSet).toBe(true);
        timeoutSet = false;
        events.push('lock');
        counts.onLock?.();
      },
      withRepository: () => repository,
    },
  };
}
