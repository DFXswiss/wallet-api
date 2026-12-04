import { HttpException } from '@nestjs/common';
import { IsNull, Not } from 'typeorm';
import { WalletAccount } from '../src/entities/wallet-account.entity';
import {
  MAX_LIVE_CHALLENGES,
  MAX_LIVE_CHALLENGES_PER_CLIENT,
  MAX_LIVE_CHALLENGES_PER_NETWORK,
  MAX_LIVE_REVOKE_CHALLENGES,
  MAX_LIVE_REVOKE_CHALLENGES_PER_ACCOUNT,
  PasskeyService,
} from '../src/passkey/passkey.service';
import { ClientKeys } from '../src/common/client-key.service';
import { WalletErrors } from '../src/common/wallet-error';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const NETWORK = 'c'.repeat(64);
const CLIENT_A: ClientKeys = { key: KEY_A, networkKey: null };
const CLIENT_B: ClientKeys = { key: KEY_B, networkKey: null };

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
    );
    await expect(
      (service as any).findUsableChallenge(Buffer.from('{}').toString('base64url'), challengeId, 'register'),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('deletes expired challenges and refuses a new one at the live cap', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(challengeRepository(events, saved, { anonymous: MAX_LIVE_CHALLENGES }));
    const error = await captureError((service as any).storeChallenge('abc', 'register', null, CLIENT_A, 'preset-id'));
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({ code: 'ChallengeRateLimited' });
    expect(events).toEqual(['lock', 'sweep', 'count:client', 'count:global']);
    expect(saved).toEqual([]);

    const accepted: string[] = [];
    const openService = storeService(challengeRepository(accepted, saved, { anonymous: MAX_LIVE_CHALLENGES - 1 }));
    await expect(
      (openService as any).storeChallenge('abc', 'register', null, CLIENT_A, 'preset-id'),
    ).resolves.toMatchObject({ id: 'preset-id', clientKey: KEY_A, clientNetworkKey: null, walletAccountId: null });
    expect(accepted).toEqual(['lock', 'sweep', 'count:client', 'count:global', 'save']);
    expect(saved).toHaveLength(1);
    expect(saved[0].id).toBe('preset-id');
  });

  it('refuses a client at its own limit before the global cap and still stores another client', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(
      challengeRepository(events, saved, {
        anonymous: MAX_LIVE_CHALLENGES_PER_CLIENT,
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
    // The client limit answers before the global count is read.
    expect(events).toEqual(['lock', 'sweep', 'count:client', 'lock', 'sweep', 'count:client']);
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

  it('refuses an IPv6 network at its limit after the client limit and before the global cap', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(
      challengeRepository(events, saved, {
        anonymous: MAX_LIVE_CHALLENGES_PER_NETWORK,
        perNetwork: { [NETWORK]: MAX_LIVE_CHALLENGES_PER_NETWORK },
      }),
    );
    // A fresh /64 of a full /48: its own count is 0, the network count refuses.
    const error = await captureError(
      (service as any).storeChallenge('abc', 'register', null, { key: KEY_A, networkKey: NETWORK }),
    );
    expect(error.getResponse()).toEqual({
      statusCode: 429,
      code: 'ChallengeRateLimited',
      message: 'ChallengeRateLimited',
    });
    expect(events).toEqual(['lock', 'sweep', 'count:client', 'count:network']);
    // Another /48 and an IPv4 client (no network key) are still served.
    await expect(
      (service as any).storeChallenge('abc', 'authenticate', null, { key: KEY_B, networkKey: 'd'.repeat(64) }, 'v6'),
    ).resolves.toMatchObject({ id: 'v6', clientKey: KEY_B, clientNetworkKey: 'd'.repeat(64) });
    await expect((service as any).storeChallenge('abc', 'register', null, CLIENT_B, 'v4')).resolves.toMatchObject({
      id: 'v4',
      clientNetworkKey: null,
    });
    expect(events.slice(4)).toEqual([
      'lock',
      'sweep',
      'count:client',
      'count:network',
      'count:global',
      'save',
      'lock',
      'sweep',
      'count:client',
      'count:global',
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

  it('stores a revocation when anonymous ceremonies already fill their cap', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(challengeRepository(events, saved, { anonymous: MAX_LIVE_CHALLENGES }));
    await expect(
      (service as any).storeChallenge('abc', 'revoke', 'account-1', null, 'preset-id'),
    ).resolves.toMatchObject({ id: 'preset-id', purpose: 'revoke', walletAccountId: 'account-1', clientKey: null });
    expect(events).toEqual(['lock', 'sweep', 'count:account', 'count:global', 'save']);
    expect(saved).toHaveLength(1);
    expect(saved[0].id).toBe('preset-id');
  });

  it('refuses a revocation at the global revoke cap, still storing a registration below the other cap', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(
      challengeRepository(events, saved, { anonymous: MAX_LIVE_CHALLENGES - 1, revoke: MAX_LIVE_REVOKE_CHALLENGES }),
    );
    const error = await captureError((service as any).storeChallenge('abc', 'revoke', 'account-1', null, 'revoke-id'));
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({ code: 'ChallengeRateLimited' });
    await expect(
      (service as any).storeChallenge('abc', 'register', null, CLIENT_A, 'register-id'),
    ).resolves.toMatchObject({ id: 'register-id', purpose: 'register' });
    expect(events).toEqual([
      'lock',
      'sweep',
      'count:account',
      'count:global',
      'lock',
      'sweep',
      'count:client',
      'count:global',
      'save',
    ]);
    expect(saved).toHaveLength(1);
    expect(saved[0].id).toBe('register-id');
  });

  it('refuses an account at its own revocation limit without blocking another account', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    // Account A holds its limit of open revocations; they are all the live revocations there are.
    const service = storeService(
      challengeRepository(events, saved, {
        revoke: MAX_LIVE_REVOKE_CHALLENGES_PER_ACCOUNT,
        perAccount: { 'account-a': MAX_LIVE_REVOKE_CHALLENGES_PER_ACCOUNT },
      }),
    );
    const error = await captureError((service as any).storeChallenge('abc', 'revoke', 'account-a', null));
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({ code: 'ChallengeRateLimited' });
    expect(events).toEqual(['lock', 'sweep', 'count:account']);
    await expect((service as any).storeChallenge('abc', 'revoke', 'account-b', null, 'b-id')).resolves.toMatchObject({
      id: 'b-id',
      walletAccountId: 'account-b',
    });
    expect(saved.map((record) => record.id)).toEqual(['b-id']);
  });

  it('stores a revocation one below the account limit', async () => {
    const saved: SavedChallenge[] = [];
    const service = storeService(
      challengeRepository([], saved, { perAccount: { 'account-a': MAX_LIVE_REVOKE_CHALLENGES_PER_ACCOUNT - 1 } }),
    );
    await expect((service as any).storeChallenge('abc', 'revoke', 'account-a', null, 'id')).resolves.toMatchObject({
      id: 'id',
    });
  });

  it.each<[string, string | null, ClientKeys | null]>([
    ['register', null, { key: '', networkKey: null }],
    ['authenticate', null, { key: '', networkKey: null }],
    ['revoke', null, CLIENT_A],
    ['revoke', '', null],
  ])('refuses a %s challenge without its owner before any database access', async (purpose, account, client) => {
    const events: string[] = [];
    const service = storeService(challengeRepository(events, [], {}));
    await expect((service as any).storeChallenge('abc', purpose, account, client)).rejects.toThrow(/needs/);
    expect(events).toEqual([]);
  });

  it('counts a ceremony without a known client against the global cap only', async () => {
    const events: string[] = [];
    const saved: SavedChallenge[] = [];
    const service = storeService(challengeRepository(events, saved, { anonymous: MAX_LIVE_CHALLENGES - 1 }));
    await expect((service as any).storeChallenge('abc', 'authenticate', null, null, 'id')).resolves.toMatchObject({
      id: 'id',
      clientKey: null,
      clientNetworkKey: null,
    });
    expect(events).toEqual(['lock', 'sweep', 'count:global', 'save']);
    const full = storeService(challengeRepository([], [], { anonymous: MAX_LIVE_CHALLENGES }));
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
    expect(events).toEqual(['lock account', 'lock credential', 'count', 'now']);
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

    function revocation(options: { others: number; owner?: boolean }) {
      const updates: Array<Record<string, unknown>> = [];
      const deletes: string[] = [];
      const counted: Array<{ where: Record<string, unknown> }> = [];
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
          const deleted = {
            delete: () => deleted,
            from: () => deleted,
            where: () => deleted,
            andWhere: () => deleted,
            execute: async () => {
              deletes.push(challengeId);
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
      );
      return { service, updates, deletes, counted };
    }

    const body = (extra: Record<string, unknown> = {}) => ({
      challengeId,
      response: { id: 'cred', response: { clientDataJSON } },
      ...extra,
    });

    it('refuses the last passkey without confirmLast, keeps it active and uses up the challenge', async () => {
      const { service, updates, deletes, counted } = revocation({ others: 0 });
      const error = await captureError(service.finishRevocation(accountId, body()));
      expect(error.getStatus()).toBe(409);
      expect(error.getResponse()).toEqual({ statusCode: 409, code: 'LastCredential', message: 'LastCredential' });
      expect(updates).toEqual([]);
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
      const { service, updates, deletes } = revocation({ others: 0 });
      await expect(service.finishRevocation(accountId, body({ confirmLast: true }))).resolves.toEqual({
        revokedAt: expect.any(String),
      });
      expect(deletes).toEqual([challengeId]);
      expect(updates).toEqual([{ revokedAt: expect.any(Date) }, { sessionValidAfter: expect.any(Date) }]);
    });

    it('revokes one of two passkeys without a confirmation', async () => {
      const { service, updates } = revocation({ others: 1 });
      await expect(service.finishRevocation(accountId, body())).resolves.toEqual({ revokedAt: expect.any(String) });
      expect(updates).toHaveLength(2);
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
    );
    await expect(
      service.finishAuthentication({
        challengeId,
        response: { id: 'cred', response: { clientDataJSON } },
      }),
    ).resolves.toEqual({ token: 'token', accountId });
    expect(updates).toEqual([{ backedUp: true }]);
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
};

type LiveCounts = {
  anonymous?: number;
  revoke?: number;
  perClient?: Record<string, number>;
  perAccount?: Record<string, number>;
  perNetwork?: Record<string, number>;
};

function storeService(challenges: ReturnType<typeof challengeRepository>): PasskeyService {
  return new PasskeyService(
    {} as any,
    {} as any,
    { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
    {} as any,
    { transaction: async (run: (manager: unknown) => Promise<unknown>) => run(challenges.manager) } as any,
    {} as any,
  );
}

/**
 * A challenge repository whose live counts come from `counts`. Each count must select unexpired rows and either the
 * revocations or the other ceremonies; a count filtered by `client_key` or `wallet_account_id` answers the entry of
 * that key in `perClient` or `perAccount` (0 when absent), an unfiltered one the global count.
 */
function challengeRepository(events: string[], saved: SavedChallenge[], counts: LiveCounts) {
  const repository = {
    createQueryBuilder: (alias?: string) => {
      if (alias) {
        let clause = '';
        const params: Record<string, unknown> = {};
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
          getCount: async () => {
            expect(clause).toContain('challenge.expires_at > :now');
            expect(params.purpose).toBe('revoke');
            const revocations = clause.includes('challenge.purpose = :purpose');
            const ceremonies = clause.includes('challenge.purpose <> :purpose');
            if (revocations === ceremonies) {
              throw new Error('live count must select either revocations or anonymous ceremonies');
            }
            if (clause.includes('challenge.client_key = :clientKey')) {
              expect(ceremonies).toBe(true);
              events.push('count:client');
              return counts.perClient?.[params.clientKey as string] ?? 0;
            }
            if (clause.includes('challenge.wallet_account_id = :walletAccountId')) {
              expect(revocations).toBe(true);
              events.push('count:account');
              return counts.perAccount?.[params.walletAccountId as string] ?? 0;
            }
            if (clause.includes('challenge.client_network_key = :clientNetworkKey')) {
              expect(ceremonies).toBe(true);
              events.push('count:network');
              return counts.perNetwork?.[params.clientNetworkKey as string] ?? 0;
            }
            events.push('count:global');
            return (revocations ? counts.revoke : counts.anonymous) ?? 0;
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
    create: (data: { id?: string }) => data,
    save: async (record: { id?: string }) => {
      events.push('save');
      saved.push(record);
      return record;
    },
  };
  return {
    manager: {
      query: async (sql: string) => {
        expect(sql).toContain('pg_advisory_xact_lock');
        events.push('lock');
      },
      withRepository: () => repository,
    },
  };
}
