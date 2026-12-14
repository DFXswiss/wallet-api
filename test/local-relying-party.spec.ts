import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { corsOrigins } from '../src/config/cors';
import { evaluateLocalRelyingParty } from '../src/config/relying-party';
import { RelyingPartyService } from '../src/config/relying-party.service';
import { PasskeyService, clientDataOrigin } from '../src/passkey/passkey.service';

const STG = { rpId: 'stg-app.dfx.swiss', origin: 'https://stg-app.dfx.swiss' };
const DEV = { rpId: 'dev-app.dfx.swiss', origin: 'https://dev-app.dfx.swiss' };
const LOCAL_ORIGIN = 'http://localhost:3001';
const LOCAL = { rpId: 'localhost', origin: LOCAL_ORIGIN };

// ConfigService prefers process.env over the values passed in, and CI runs the tests with ENVIRONMENT=loc: every
// setting the relying party reads is taken out of process.env for these tests and put back afterwards.
const READ_KEYS = ['ENVIRONMENT', 'PASSKEY_RP_ID', 'PASSKEY_ORIGIN', 'PASSKEY_LOCAL_ORIGIN'];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of READ_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of READ_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function service(values: Record<string, string | undefined>): RelyingPartyService {
  return new RelyingPartyService(new ConfigService(values));
}

function clientData(origin: string, challenge = 'abc'): string {
  return Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }), 'utf8').toString('base64url');
}

describe('local relying party (PASSKEY_LOCAL_ORIGIN)', () => {
  it('is absent without a value', () => {
    expect(evaluateLocalRelyingParty('stg', undefined)).toEqual({ state: 'absent' });
    expect(evaluateLocalRelyingParty('prd', '')).toEqual({ state: 'absent' });
  });

  it.each(['stg', 'dev'])('accepts http://localhost with or without a port on %s', (environment) => {
    expect(evaluateLocalRelyingParty(environment, LOCAL_ORIGIN)).toEqual({ state: 'configured', relyingParty: LOCAL });
    expect(evaluateLocalRelyingParty(environment, 'http://localhost')).toEqual({
      state: 'configured',
      relyingParty: { rpId: 'localhost', origin: 'http://localhost' },
    });
  });

  it.each(['prd', 'loc', undefined, 'unknown'])('refuses any value on %s', (environment) => {
    expect(evaluateLocalRelyingParty(environment, LOCAL_ORIGIN)).toEqual({ state: 'invalid' });
  });

  it.each([
    'https://localhost:3001',
    'http://127.0.0.1:3001',
    'http://wallet.localhost:3001',
    'http://localhost.:3001',
    'http://localhost:3001/',
    'http://localhost:3001/app',
    'http://user:pass@localhost:3001',
    'http://LOCALHOST:3001',
    'https://stg-app.dfx.swiss',
    'not a url',
  ])('refuses %s on stg', (origin) => {
    expect(evaluateLocalRelyingParty('stg', origin)).toEqual({ state: 'invalid' });
  });
});

describe('RelyingPartyService with a local relying party', () => {
  const stg = {
    ENVIRONMENT: 'stg',
    PASSKEY_RP_ID: STG.rpId,
    PASSKEY_ORIGIN: STG.origin,
    PASSKEY_LOCAL_ORIGIN: LOCAL_ORIGIN,
  };

  it('selects the local relying party only for its exact origin', () => {
    const parties = service(stg);
    expect(parties.isConfigured).toBe(true);
    expect(parties.assertConfigured(LOCAL_ORIGIN)).toEqual(LOCAL);
    expect(parties.assertConfigured()).toEqual(STG);
    expect(parties.assertConfigured(STG.origin)).toEqual(STG);
    for (const other of ['http://localhost:3000', 'http://localhost', 'https://evil.example', '']) {
      expect(parties.assertConfigured(other)).toEqual(STG);
    }
  });

  it('works on dev as well', () => {
    const parties = service({
      ENVIRONMENT: 'dev',
      PASSKEY_RP_ID: DEV.rpId,
      PASSKEY_ORIGIN: DEV.origin,
      PASSKEY_LOCAL_ORIGIN: LOCAL_ORIGIN,
    });
    expect(parties.assertConfigured(LOCAL_ORIGIN)).toEqual(LOCAL);
    expect(parties.assertConfigured()).toEqual(DEV);
  });

  it('never selects localhost without the setting', () => {
    const parties = service({ ...stg, PASSKEY_LOCAL_ORIGIN: undefined });
    expect(parties.assertConfigured(LOCAL_ORIGIN)).toEqual(STG);
  });

  it('turns the whole passkey configuration off on prd with the setting (503)', () => {
    const parties = service({
      ENVIRONMENT: 'prd',
      PASSKEY_RP_ID: 'app.dfx.swiss',
      PASSKEY_ORIGIN: 'https://app.dfx.swiss',
      PASSKEY_LOCAL_ORIGIN: LOCAL_ORIGIN,
    });
    expect(parties.isConfigured).toBe(false);
    for (const origin of [undefined, LOCAL_ORIGIN, 'https://app.dfx.swiss']) {
      try {
        parties.assertConfigured(origin);
        throw new Error('expected 503');
      } catch (error) {
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(503);
      }
    }
  });

  it('turns the whole passkey configuration off on stg with an invalid setting (503)', () => {
    const parties = service({ ...stg, PASSKEY_LOCAL_ORIGIN: 'http://127.0.0.1:3001' });
    expect(parties.isConfigured).toBe(false);
    expect(() => parties.assertConfigured()).toThrow(HttpException);
  });
});

describe('CORS with a local relying party', () => {
  it('adds the local origin on stg and dev only', () => {
    expect(corsOrigins('stg', undefined, LOCAL_ORIGIN)).toEqual([STG.origin, LOCAL_ORIGIN]);
    expect(corsOrigins('dev', undefined, LOCAL_ORIGIN)).toEqual([DEV.origin, LOCAL_ORIGIN]);
    expect(corsOrigins('prd', undefined, LOCAL_ORIGIN)).toEqual(['https://app.dfx.swiss']);
    expect(corsOrigins('loc', undefined, LOCAL_ORIGIN)).toEqual(['http://localhost:3000']);
  });

  it('adds nothing for an invalid local origin', () => {
    expect(corsOrigins('stg', undefined, 'http://127.0.0.1:3001')).toEqual([STG.origin]);
    expect(corsOrigins('stg', undefined, undefined)).toEqual([STG.origin]);
  });
});

describe('ceremonies with a local relying party', () => {
  it('reads the origin of the client data', () => {
    expect(clientDataOrigin(clientData(LOCAL_ORIGIN))).toBe(LOCAL_ORIGIN);
    expect(clientDataOrigin(Buffer.from('{}').toString('base64url'))).toBeUndefined();
    expect(clientDataOrigin('%%%')).toBeUndefined();
    expect(clientDataOrigin(undefined)).toBeUndefined();
    expect(clientDataOrigin(42)).toBeUndefined();
  });

  function passkeys(verifyAuthentication: jest.Mock) {
    const parties = service({
      ENVIRONMENT: 'stg',
      PASSKEY_RP_ID: STG.rpId,
      PASSKEY_ORIGIN: STG.origin,
      PASSKEY_LOCAL_ORIGIN: LOCAL_ORIGIN,
    });
    const credential = { id: 'row', credentialId: 'cred', publicKey: 'pk', walletAccountId: 'acc', revokedAt: null };
    const manager = {
      createQueryBuilder: () => ({
        setLock() {
          return this;
        },
        where() {
          return this;
        },
        getOne: async () => credential,
      }),
      update: jest.fn(),
      query: jest.fn(async () => [[], 1]),
      delete: jest.fn(async () => ({ affected: 1 })),
    };
    return new PasskeyService(
      { findOneBy: async () => ({ ...credential, transports: '[]', backedUp: false }) } as any,
      {
        findOneBy: async () => ({
          id: '00000000-0000-4000-8000-000000000001',
          purpose: 'authenticate',
          challenge: 'abc',
          usedAt: null,
          expiresAt: new Date(Date.now() + 60_000),
          walletAccountId: null,
        }),
      } as any,
      parties,
      { issue: () => 'token' } as any,
      { transaction: async (run: (tx: typeof manager) => Promise<unknown>) => run(manager) } as any,
      { verifyRegistration: jest.fn(), verifyAuthentication } as any,
      {} as any,
    );
  }

  it.each([
    [LOCAL_ORIGIN, LOCAL],
    [STG.origin, STG],
    ['https://evil.example', STG],
  ])('verifies an assertion from %s against its relying party', async (origin, expected) => {
    const verifyAuthentication = jest.fn(async () => ({ verified: false }));
    const error = await passkeys(verifyAuthentication)
      .finishAuthentication({
        challengeId: '00000000-0000-4000-8000-000000000001',
        response: { id: 'cred', response: { clientDataJSON: clientData(origin) } },
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpException);
    expect(verifyAuthentication).toHaveBeenCalledWith(
      expect.objectContaining({ expectedOrigin: expected.origin, expectedRPID: expected.rpId }),
    );
  });

  it('returns the local RP ID from a begin with the local Origin header', async () => {
    const parties = service({
      ENVIRONMENT: 'stg',
      PASSKEY_RP_ID: STG.rpId,
      PASSKEY_ORIGIN: STG.origin,
      PASSKEY_LOCAL_ORIGIN: LOCAL_ORIGIN,
    });
    const passkeyService = new PasskeyService(
      {} as any,
      {} as any,
      parties,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const stored = jest
      .spyOn(passkeyService as any, 'storeChallenge')
      .mockResolvedValue({ id: '00000000-0000-4000-8000-000000000002' });
    const local = await passkeyService.beginRegistration(null, LOCAL_ORIGIN);
    expect(local.rpId).toBe('localhost');
    expect(local.options.rp.id).toBe('localhost');
    const hosted = await passkeyService.beginRegistration(null, STG.origin);
    expect(hosted.rpId).toBe(STG.rpId);
    const login = await passkeyService.beginAuthentication(undefined, null, LOCAL_ORIGIN);
    expect(login.options.rpId).toBe('localhost');
    const none = await passkeyService.beginAuthentication(undefined, null);
    expect(none.options.rpId).toBe(STG.rpId);
    expect(stored).toHaveBeenCalledTimes(4);
  });
});
