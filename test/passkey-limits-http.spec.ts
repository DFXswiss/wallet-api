import { INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { ClientKeyService } from '../src/common/client-key.service';
import { walletError } from '../src/common/wallet-error';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../src/common/wallet-exception.filter';
import { RelyingPartyService } from '../src/config/relying-party.service';
import { PasskeyConfiguredGuard } from '../src/passkey/passkey-configured.guard';
import { PasskeyController } from '../src/passkey/passkey.controller';
import {
  REGISTRATIONS_PER_NETWORK_WINDOW,
  REGISTRATIONS_PER_WINDOW,
  RegistrationLimiter,
} from '../src/passkey/registration-limiter';
import {
  CHALLENGE_TTL_SECONDS,
  MAX_LIVE_AUTHENTICATE_CHALLENGES,
  MAX_LIVE_CHALLENGES_PER_CLIENT,
  MAX_LIVE_CHALLENGES_PER_NETWORK,
  MAX_LIVE_REGISTER_CHALLENGES,
  MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT,
  MAX_LIVE_REVOKE_CHALLENGES_PER_NETWORK,
  MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION,
  PasskeyService,
} from '../src/passkey/passkey.service';
import { isolatedConfig } from './bitcoin-fixtures';

type Row = {
  id: string;
  purpose: string;
  walletAccountId: string | null;
  clientKey: string | null;
  clientNetworkKey: string | null;
  sessionKey?: string | null;
  expiresAt: Date;
};

/**
 * The passkey_challenge table in memory, answering exactly the queries `storeChallenge` sends: the sweep of expired
 * rows and the live counts (all ceremonies or all revocations of one client key, network or account, or all live
 * challenges of one purpose).
 */
function memoryChallenges() {
  const rows: Row[] = [];
  const repository = {
    createQueryBuilder: (alias?: string) => {
      if (!alias) {
        let now = new Date(0);
        const sweep = {
          delete: () => sweep,
          from: () => sweep,
          where: (_sql: string, params: { now: Date }) => {
            now = params.now;
            return sweep;
          },
          execute: async () => {
            const keep = rows.filter((row) => row.expiresAt > now);
            const affected = rows.length - keep.length;
            rows.splice(0, rows.length, ...keep);
            return { affected };
          },
        };
        return sweep;
      }
      let clause = '';
      const params: Record<string, any> = {};
      const counter = {
        where: (sql: string, values: Record<string, unknown>) => {
          clause = sql;
          Object.assign(params, values);
          return counter;
        },
        andWhere: (sql: string, values: Record<string, unknown>) => {
          clause = `${clause} ${sql}`;
          Object.assign(params, values);
          return counter;
        },
        orderBy: () => counter,
        addOrderBy: () => counter,
        getMany: async () => matching().sort((left, right) => left.expiresAt.getTime() - right.expiresAt.getTime()),
        getCount: async () => matching().length,
      };
      const matching = () =>
        rows.filter(
          (row) =>
            row.expiresAt > params.now &&
            (clause.includes('purpose = :purpose') ? row.purpose === params.purpose : row.purpose !== 'revoke') &&
            (!clause.includes('challenge.client_key') ||
              (clause.includes('client_key IS NULL') ? row.clientKey === null : row.clientKey === params.clientKey)) &&
            (!clause.includes('client_network_key') || row.clientNetworkKey === params.clientNetworkKey) &&
            (!clause.includes('wallet_account_id') || row.walletAccountId === params.walletAccountId) &&
            (!clause.includes('session_key') || row.sessionKey === params.sessionKey),
        );
      return counter;
    },
    delete: async (ids: string[]) => {
      const keep = rows.filter((row) => !ids.includes(row.id));
      const affected = rows.length - keep.length;
      rows.splice(0, rows.length, ...keep);
      return { affected };
    },
    create: (data: Row) => data,
    save: async (row: Row) => {
      rows.push(row);
      return row;
    },
  };
  const manager = { query: async () => undefined, withRepository: () => repository };
  return { rows, dataSource: { transaction: async (run: (m: typeof manager) => Promise<unknown>) => run(manager) } };
}

async function launch(store: ReturnType<typeof memoryChallenges>): Promise<INestApplication> {
  const relyingParty = { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) };
  const credentials = {
    findBy: async ({ walletAccountId }: { walletAccountId: string }) => [
      { credentialId: `cred-${walletAccountId}`, revokedAt: null, transports: '[]' },
    ],
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [PasskeyController],
    providers: [
      { provide: ConfigService, useValue: isolatedConfig({ WALLET_SESSION_SECRET: 's'.repeat(32) }) },
      { provide: RelyingPartyService, useValue: relyingParty },
      {
        provide: SessionAccountService,
        useValue: {
          requireAccountId: async (token: string) => {
            // `account-<id>` or `account-<id>.<session>`: several sessions of one account.
            if (!token.startsWith('account-')) throw walletError(401, 'SessionInvalid');
            return token.split('.')[0];
          },
        },
      },
      {
        provide: PasskeyService,
        useFactory: () =>
          new PasskeyService(
            credentials as any,
            {} as any,
            relyingParty as any,
            {} as any,
            store.dataSource as any,
            {} as any,
          ),
      },
      ClientKeyService,
      RegistrationLimiter,
      PasskeyConfiguredGuard,
      SessionGuard,
    ],
  }).compile();
  const app = moduleRef.createNestApplication({ bodyParser: false });
  const filter = new WalletExceptionFilter();
  app.use(json({ limit: '1mb' }));
  app.use(walletParserErrorMiddleware(filter));
  app.setGlobalPrefix('v1');
  app.useGlobalFilters(filter);
  await app.listen(0, '127.0.0.1');
  return app;
}

async function post(app: INestApplication, path: string, headers: Record<string, string>) {
  const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const response = await fetch(`${baseUrl}/v1/wallet/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: '{}',
  });
  return { status: response.status, body: await response.json() };
}

const limited = { statusCode: 429, code: 'ChallengeRateLimited', message: 'ChallengeRateLimited' };

describe('per-client limit of POST register/begin and authenticate/begin', () => {
  let app: INestApplication;
  const store = memoryChallenges();

  beforeAll(async () => {
    app = await launch(store);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('answers 429 to a client at its limit and keeps serving other clients', async () => {
    const clientA = { 'cf-connecting-ip': '81.2.69.7' };
    for (let index = 0; index < MAX_LIVE_CHALLENGES_PER_CLIENT; index += 1) {
      const path = index % 2 === 0 ? 'register/begin' : 'authenticate/begin';
      await expect(post(app, path, clientA)).resolves.toMatchObject({ status: 200 });
    }
    await expect(post(app, 'register/begin', clientA)).resolves.toEqual({ status: 429, body: limited });
    await expect(post(app, 'authenticate/begin', clientA)).resolves.toEqual({ status: 429, body: limited });
    // The same client behind a proxy that does not set CF-Connecting-IP, and written IPv4-mapped.
    await expect(post(app, 'authenticate/begin', { 'x-forwarded-for': '81.2.69.7, 10.0.0.2' })).resolves.toEqual({
      status: 429,
      body: limited,
    });
    await expect(post(app, 'register/begin', { 'cf-connecting-ip': '::FFFF:81.2.69.7' })).resolves.toEqual({
      status: 429,
      body: limited,
    });
    // Another address of the same IPv6 /64 counts for the same client; another /64 does not.
    const v6 = (suffix: string) => ({ 'cf-connecting-ip': `2a01:4f8:1:2::${suffix}` });
    for (let index = 0; index < MAX_LIVE_CHALLENGES_PER_CLIENT; index += 1) {
      await expect(post(app, 'authenticate/begin', v6(String(index + 1)))).resolves.toMatchObject({ status: 200 });
    }
    await expect(post(app, 'register/begin', v6('ffff'))).resolves.toEqual({ status: 429, body: limited });
    await expect(post(app, 'register/begin', { 'cf-connecting-ip': '2a01:4f8:1:3::1' })).resolves.toMatchObject({
      status: 200,
    });
    await expect(post(app, 'register/begin', { 'cf-connecting-ip': '81.2.70.1' })).resolves.toMatchObject({
      status: 200,
    });
    // The database holds keys, not addresses.
    const keys = new Set(store.rows.map((row) => row.clientKey));
    expect(keys.size).toBe(4);
    for (const key of keys) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('answers 429 to an IPv6 /48 at its network limit, whichever /64 of it asks', async () => {
    const site = (subnet: number, host: number) => ({
      'cf-connecting-ip': `2a01:4f8:9:${subnet.toString(16)}::${host.toString(16)}`,
    });
    const subnets = MAX_LIVE_CHALLENGES_PER_NETWORK / MAX_LIVE_CHALLENGES_PER_CLIENT;
    for (let subnet = 1; subnet <= subnets; subnet += 1) {
      for (let host = 1; host <= MAX_LIVE_CHALLENGES_PER_CLIENT; host += 1) {
        await expect(post(app, 'authenticate/begin', site(subnet, host))).resolves.toMatchObject({ status: 200 });
      }
    }
    await expect(post(app, 'register/begin', site(subnets + 1, 1))).resolves.toEqual({ status: 429, body: limited });
    await expect(post(app, 'register/begin', site(0xffff, 1))).resolves.toEqual({ status: 429, body: limited });
    await expect(post(app, 'register/begin', { 'cf-connecting-ip': '2a01:4f8:a::1' })).resolves.toMatchObject({
      status: 200,
    });
    const networkKeys = new Set(store.rows.map((row) => row.clientNetworkKey).filter((key) => key !== null));
    for (const key of networkKeys) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('answers 429 to an IPv4 /24 at its network limit, whichever address of it asks', async () => {
    const host = (index: number) => ({ 'cf-connecting-ip': `81.2.80.${index}` });
    const clients = MAX_LIVE_CHALLENGES_PER_NETWORK / MAX_LIVE_CHALLENGES_PER_CLIENT;
    for (let client = 1; client <= clients; client += 1) {
      for (let index = 0; index < MAX_LIVE_CHALLENGES_PER_CLIENT; index += 1) {
        await expect(post(app, 'authenticate/begin', host(client))).resolves.toMatchObject({ status: 200 });
      }
    }
    await expect(post(app, 'register/begin', host(200))).resolves.toEqual({ status: 429, body: limited });
    await expect(post(app, 'authenticate/begin', host(254))).resolves.toEqual({ status: 429, body: limited });
    await expect(post(app, 'authenticate/begin', { 'cf-connecting-ip': '::ffff:81.2.80.9' })).resolves.toEqual({
      status: 429,
      body: limited,
    });
    await expect(post(app, 'register/begin', { 'cf-connecting-ip': '81.2.81.1' })).resolves.toMatchObject({
      status: 200,
    });
  });

  it('counts requests without a public client address against the global cap only and warns once', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      // No forwarding headers: the socket address is the local test client, which is not public.
      for (let index = 0; index < MAX_LIVE_CHALLENGES_PER_CLIENT + 5; index += 1) {
        await expect(post(app, 'authenticate/begin', {})).resolves.toMatchObject({ status: 200 });
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(/without a public client address/);
    } finally {
      warn.mockRestore();
    }
  });

  it('lets a client begin again once its challenges expired', async () => {
    const client = { 'cf-connecting-ip': '81.2.71.44' };
    for (let index = 0; index < MAX_LIVE_CHALLENGES_PER_CLIENT; index += 1) {
      await post(app, 'authenticate/begin', client);
    }
    await expect(post(app, 'authenticate/begin', client)).resolves.toMatchObject({ status: 429 });
    store.rows.forEach((row) => (row.expiresAt = new Date(Date.now() - 1)));
    await expect(post(app, 'authenticate/begin', client)).resolves.toMatchObject({ status: 200 });
  });
});

describe('global caps of POST register/begin and authenticate/begin', () => {
  let app: INestApplication;
  const store = memoryChallenges();

  beforeAll(async () => {
    app = await launch(store);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('keeps login available while registrations of many clients fill their cap', async () => {
    // Many clients, each within its own and its network's limit, together hold every live registration there may be.
    const expiresAt = new Date(Date.now() + CHALLENGE_TTL_SECONDS * 1000);
    const clientsPerNetwork = MAX_LIVE_CHALLENGES_PER_NETWORK / MAX_LIVE_CHALLENGES_PER_CLIENT;
    for (let index = 0; index < MAX_LIVE_REGISTER_CHALLENGES; index += 1) {
      const client = Math.floor(index / MAX_LIVE_CHALLENGES_PER_CLIENT);
      store.rows.push({
        id: `flood-${index}`,
        purpose: 'register',
        walletAccountId: null,
        clientKey: `client-${client}`,
        clientNetworkKey: `network-${Math.floor(client / clientsPerNetwork)}`,
        expiresAt,
      });
    }
    const fresh = [{ 'cf-connecting-ip': '81.2.90.1' }, { 'cf-connecting-ip': '2a01:4f8:90::1' }, {}];
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      for (const client of fresh) {
        await expect(post(app, 'register/begin', client)).resolves.toEqual({ status: 429, body: limited });
        await expect(post(app, 'authenticate/begin', client)).resolves.toMatchObject({
          status: 200,
          body: { challengeId: expect.any(String) },
        });
      }
    } finally {
      warn.mockRestore();
    }
    // The authenticate cap is a pool of its own and refuses logins once it is full.
    const logins = store.rows.filter((row) => row.purpose === 'authenticate');
    expect(logins).toHaveLength(fresh.length);
    for (let index = logins.length; index < MAX_LIVE_AUTHENTICATE_CHALLENGES; index += 1) {
      store.rows.push({ ...logins[0], id: `login-${index}`, clientKey: `login-${index}`, clientNetworkKey: null });
    }
    await expect(post(app, 'authenticate/begin', { 'cf-connecting-ip': '81.2.91.1' })).resolves.toEqual({
      status: 429,
      body: limited,
    });
  });
});

describe('per-client limit of POST register/finish', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await launch(memoryChallenges());
  });

  afterAll(async () => {
    await app?.close();
  });

  it('answers 429 RegistrationRateLimited to a client over its budget, before the service', async () => {
    const client = { 'cf-connecting-ip': '81.2.72.10' };
    // An empty body fails in the service (400 ChallengeInvalid) and still uses the budget.
    for (let index = 0; index < REGISTRATIONS_PER_WINDOW; index += 1) {
      await expect(post(app, 'register/finish', client)).resolves.toMatchObject({
        status: 400,
        body: { code: 'ChallengeInvalid' },
      });
    }
    await expect(post(app, 'register/finish', client)).resolves.toEqual({
      status: 429,
      body: { statusCode: 429, code: 'RegistrationRateLimited', message: 'RegistrationRateLimited' },
    });
    await expect(post(app, 'register/finish', { 'cf-connecting-ip': '81.2.72.11' })).resolves.toMatchObject({
      status: 400,
    });
  });

  it('answers 429 to an IPv6 /48 over its network budget, whichever /64 of it asks', async () => {
    const site = (subnet: number) => ({ 'cf-connecting-ip': `2a01:4f8:77:${subnet.toString(16)}::1` });
    const subnets = REGISTRATIONS_PER_NETWORK_WINDOW / REGISTRATIONS_PER_WINDOW;
    for (let subnet = 1; subnet <= subnets; subnet += 1) {
      for (let index = 0; index < REGISTRATIONS_PER_WINDOW; index += 1) {
        await expect(post(app, 'register/finish', site(subnet))).resolves.toMatchObject({ status: 400 });
      }
    }
    await expect(post(app, 'register/finish', site(subnets + 1))).resolves.toMatchObject({
      status: 429,
      body: { code: 'RegistrationRateLimited' },
    });
    await expect(post(app, 'register/finish', { 'cf-connecting-ip': '2a01:4f8:78::1' })).resolves.toMatchObject({
      status: 400,
    });
  });

  it('does not limit a finish without a public client address', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      for (let index = 0; index < REGISTRATIONS_PER_WINDOW + 2; index += 1) {
        await expect(post(app, 'register/finish', {})).resolves.toMatchObject({ status: 400 });
      }
    } finally {
      warn.mockRestore();
    }
  });
});

describe('per-session limit of POST revoke/begin', () => {
  let app: INestApplication;
  const store = memoryChallenges();

  beforeAll(async () => {
    app = await launch(store);
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    store.rows.splice(0, store.rows.length);
  });

  const session = (token: string, ip = '81.2.69.9') => ({ authorization: `Bearer ${token}`, 'cf-connecting-ip': ip });
  const begin = async (token: string, ip?: string) => {
    const answer = await post(app, 'revoke/begin', session(token, ip));
    expect(answer).toMatchObject({ status: 200 });
    return answer.body.challengeId as string;
  };

  it('lets the owner revoke while a stolen session of the same account keeps beginning revocations', async () => {
    const thief = session('account-a.stolen');
    const challengeIds: string[] = [];
    for (let index = 0; index < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION + 3; index += 1) {
      const answer = await post(app, 'revoke/begin', thief);
      expect(answer).toMatchObject({ status: 200 });
      challengeIds.push(answer.body.challengeId);
    }
    // The stolen session holds its newest challenges only; the oldest ones were replaced.
    const own = store.rows.filter((row) => row.walletAccountId === 'account-a');
    expect(own.map((row) => row.id)).toEqual(challengeIds.slice(-MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION));
    await expect(post(app, 'revoke/begin', session('account-a.owner'))).resolves.toMatchObject({ status: 200 });
    expect(store.rows.filter((row) => row.walletAccountId === 'account-a')).toHaveLength(
      MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION + 1,
    );
    const keys = new Set(store.rows.map((row) => row.sessionKey));
    expect(keys.size).toBe(2);
    for (const key of keys) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(store.rows.every((row) => row.purpose === 'revoke' && /^[0-9a-f]{64}$/.test(row.clientKey ?? ''))).toBe(
      true,
    );
  });

  it('lets an account revoke while many other accounts hold their open revocations', async () => {
    // 200 accounts with 5 open revocations each filled the former shared cap of 1000; each account on its own client,
    // 20 of them in one /24.
    for (let account = 0; account < 200; account += 1) {
      const ip = `81.3.${Math.floor(account / 20)}.${(account % 20) + 1}`;
      for (let index = 0; index < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION; index += 1) {
        await begin(`account-flood${account}`, ip);
      }
    }
    await expect(post(app, 'revoke/begin', session('account-victim'))).resolves.toMatchObject({
      status: 200,
      body: { challengeId: expect.any(String) },
    });
  });

  it('keeps one account from growing the table with new sessions, without blocking another account', async () => {
    const owner = '81.2.69.9';
    // Each login makes a new session; the attacker's own account logs in again and again on the owner's client.
    const sessions = MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT / MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION;
    for (let index = 0; index < sessions; index += 1) {
      for (let begun = 0; begun < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION; begun += 1) {
        await begin(`account-x.login${index}`, owner);
      }
    }
    await expect(post(app, 'revoke/begin', session('account-x.login-next', owner))).resolves.toEqual({
      status: 429,
      body: limited,
    });
    // A session at its limit replaces its oldest challenge, so it is never refused and the table does not grow.
    await begin('account-x.login0', owner);
    expect(store.rows).toHaveLength(MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT);
    // More logins from other addresses of the owner's /24 fill the attacker's network limit as well.
    for (let host = 10; store.rows.length < MAX_LIVE_REVOKE_CHALLENGES_PER_NETWORK; host += 1) {
      for (let begun = 0; begun < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION; begun += 1) {
        await begin(`account-x.host${host}`, `81.2.69.${host}`);
      }
    }
    await expect(post(app, 'revoke/begin', session('account-x.next', '81.2.69.200'))).resolves.toEqual({
      status: 429,
      body: limited,
    });
    // The attacker's rows fill the owner's client and network, but count for the attacker's account only.
    await begin('account-owner.fresh', owner);
    await begin('account-other.fresh', '81.2.69.201');
    expect(store.rows.filter((row) => row.walletAccountId === 'account-x')).toHaveLength(
      MAX_LIVE_REVOKE_CHALLENGES_PER_NETWORK,
    );
  });

  it('limits revocations without a client address per account and serves other accounts', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      // No forwarding headers: the socket address is the local test client, which is not public.
      const unknown = (token: string) => ({ authorization: `Bearer ${token}` });
      const sessions = MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT / MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION;
      for (let index = 0; index < sessions; index += 1) {
        for (let begun = 0; begun < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION; begun += 1) {
          await expect(post(app, 'revoke/begin', unknown(`account-x.login${index}`))).resolves.toMatchObject({
            status: 200,
          });
        }
      }
      await expect(post(app, 'revoke/begin', unknown('account-x.next'))).resolves.toEqual({
        status: 429,
        body: limited,
      });
      await expect(post(app, 'revoke/begin', unknown('account-x.login0'))).resolves.toMatchObject({ status: 200 });
      await expect(post(app, 'revoke/begin', unknown('account-owner'))).resolves.toMatchObject({ status: 200 });
      expect(store.rows.every((row) => row.clientKey === null && row.clientNetworkKey === null)).toBe(true);
      expect(store.rows).toHaveLength(MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT + 1);
    } finally {
      warn.mockRestore();
    }
  });

  it('never lets a thief with many sessions evict or block the owner', async () => {
    const owner = '81.5.0.1';
    // One stolen session on the owner's own client, eight more stolen sessions on clients of other networks.
    const thieves = [{ token: 'account-a.stolen-local', ip: owner }];
    for (let index = 0; index < 8; index += 1) {
      thieves.push({ token: `account-a.stolen${index}`, ip: `81.6.${index}.1` });
    }
    for (const thief of thieves) {
      for (let begun = 0; begun < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION + 2; begun += 1) {
        await begin(thief.token, thief.ip);
      }
    }
    const ownerChallenge = await begin('account-a.owner', owner);
    // The thieves go on beginning revocations in every session; none of it reaches the owner's challenge.
    for (const thief of thieves) {
      for (let begun = 0; begun < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION; begun += 1) {
        await begin(thief.token, thief.ip);
      }
    }
    expect(store.rows.map((row) => row.id)).toContain(ownerChallenge);
    await begin('account-a.owner', owner);
    expect(store.rows.filter((row) => row.walletAccountId === 'account-a')).toHaveLength(
      thieves.length * MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION + 2,
    );
  });
});
