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
import { WalletFeatures } from '../src/config/wallet-features';
import { featuresWith } from './wallet-features.fixtures';
import { PasskeyConfiguredGuard } from '../src/passkey/passkey-configured.guard';
import { PasskeyController } from '../src/passkey/passkey.controller';
import {
  REGISTRATIONS_PER_NETWORK_WINDOW,
  REGISTRATIONS_PER_WINDOW,
  RegistrationLimiter,
} from '../src/passkey/registration-limiter';
import { QueryFailedError } from 'typeorm';
import {
  CHALLENGE_RETRY_AFTER_SECONDS,
  CHALLENGE_TTL_SECONDS,
  CLIENT_BEGINS_SQL,
  MAX_LIVE_AUTHENTICATE_CHALLENGES,
  MAX_LIVE_CHALLENGES_PER_CLIENT,
  MAX_LIVE_CHALLENGES_PER_NETWORK,
  MAX_LIVE_REGISTER_CHALLENGES,
  MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT,
  MAX_LIVE_REVOKE_CHALLENGES_PER_NETWORK,
  MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION,
  PasskeyService,
  MIN_EVICTABLE_CHALLENGE_AGE_SECONDS,
  NETWORK_BEGINS_SQL,
  POOL_MAKE_ROOM_SQL,
  RECORD_BEGIN_SQL,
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

type Begin = { clientKey: string; clientNetworkKey: string | null; expiresAt: Date };

/**
 * The passkey_challenge table in memory, answering exactly the queries `storeChallenge` sends: the sweep of expired
 * rows and the live counts (all ceremonies or all revocations of one client key, network or account, or all live
 * challenges of one purpose).
 */
function memoryChallenges() {
  const rows: Row[] = [];
  // passkey_ceremony_begin: the recorded begins of known clients, each until its challenge would expire.
  const begins: Begin[] = [];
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
    // The begins of a client or network, the record of a begin (as test/passkey/ceremony-begins.db-spec.ts runs them
    // on Postgres), and `POOL_MAKE_ROOM_SQL`, as test/passkey/challenge-pool.db-spec.ts checks it on Postgres.
    query: async (sql: string, params: unknown[]) => {
      if (sql === CLIENT_BEGINS_SQL || sql === NETWORK_BEGINS_SQL) {
        const [key, now] = params as [string, Date];
        const own = (begin: Begin) => (sql === CLIENT_BEGINS_SQL ? begin.clientKey : begin.clientNetworkKey) === key;
        return [{ n: begins.filter((begin) => own(begin) && begin.expiresAt > now).length }];
      }
      if (sql === RECORD_BEGIN_SQL) {
        const [now, clientKey, clientNetworkKey, expiresAt] = params as [Date, string, string | null, Date];
        begins.splice(0, begins.length, ...begins.filter((begin) => begin.expiresAt > now));
        begins.push({ clientKey, clientNetworkKey, expiresAt });
        return [];
      }
      const [purpose, now, bucket, evictableUntil] = params as [string, Date, string | null, Date];
      expect(sql).toBe(POOL_MAKE_ROOM_SQL);
      const bucketOf = (row: Row) => row.clientNetworkKey ?? row.clientKey ?? null;
      const live = rows.filter((row) => row.purpose === purpose && row.expiresAt > now);
      const groups = new Map<string | null, Row[]>();
      for (const row of live) {
        groups.set(bucketOf(row), [...(groups.get(bucketOf(row)) ?? []), row]);
      }
      // Other buckets before the requester's own, then the most live challenges, then the smallest key.
      const [victim] = [...groups.entries()]
        .filter(([, members]) => members.some((row) => row.expiresAt <= evictableUntil))
        .sort(
          ([leftKey, left], [rightKey, right]) =>
            Number(leftKey === bucket) - Number(rightKey === bucket) ||
            right.length - left.length ||
            (leftKey === null ? 1 : rightKey === null ? -1 : leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0),
        );
      if (!victim) {
        return [];
      }
      const [oldest] = victim[1]
        .filter((row) => row.expiresAt <= evictableUntil)
        .sort((left, right) => left.expiresAt.getTime() - right.expiresAt.getTime() || (left.id < right.id ? -1 : 1));
      rows.splice(rows.indexOf(oldest), 1);
      evicted.push(oldest);
      return [{ id: oldest.id }];
    },
    create: (data: Row) => data,
    save: async (row: Row) => {
      rows.push(row);
      return row;
    },
  };
  const evicted: Row[] = [];
  const manager = { query: async () => undefined, withRepository: () => repository };
  return {
    rows,
    begins,
    evicted,
    repository,
    dataSource: {
      transaction: async (run: (m: typeof manager) => Promise<unknown>): Promise<unknown> => run(manager),
    },
  };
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
            store.repository as any,
            relyingParty as any,
            {} as any,
            store.dataSource as any,
            {} as any,
            {} as any,
          ),
      },
      ClientKeyService,
      RegistrationLimiter,
      PasskeyConfiguredGuard,
      SessionGuard,
      { provide: WalletFeatures, useValue: featuresWith({ passwordWallet: false }) },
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

  it('counts requests without a public client address in the pool only and warns once', async () => {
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
    store.begins.forEach((begin) => (begin.expiresAt = new Date(Date.now() - 1)));
    await expect(post(app, 'authenticate/begin', client)).resolves.toMatchObject({ status: 200 });
  });

  it('keeps a client and its network at their limits when their challenges were used or displaced', async () => {
    const keys = new ClientKeyService(isolatedConfig({ WALLET_SESSION_SECRET: 's'.repeat(32) }));
    const { key, networkKey } = keys.keysOfIp('81.2.75.1');
    // A finish used each challenge of the network, or a full pool displaced it: none of them is live any more.
    const removeNetwork = () =>
      store.rows.splice(0, store.rows.length, ...store.rows.filter((row) => row.clientNetworkKey !== networkKey));
    for (let index = 0; index < MAX_LIVE_CHALLENGES_PER_CLIENT; index += 1) {
      await expect(post(app, 'authenticate/begin', { 'cf-connecting-ip': '81.2.75.1' })).resolves.toMatchObject({
        status: 200,
      });
    }
    removeNetwork();
    expect(store.rows.some((row) => row.clientKey === key)).toBe(false);
    // Its begins of the challenge lifetime still count.
    await expect(post(app, 'authenticate/begin', { 'cf-connecting-ip': '81.2.75.1' })).resolves.toEqual({
      status: 429,
      body: limited,
    });
    await expect(post(app, 'register/begin', { 'cf-connecting-ip': '81.2.75.1' })).resolves.toEqual({
      status: 429,
      body: limited,
    });
    // The other clients of its /24 begin until the network made its limit, their challenges removed as well.
    const clients = MAX_LIVE_CHALLENGES_PER_NETWORK / MAX_LIVE_CHALLENGES_PER_CLIENT;
    for (let client = 2; client <= clients; client += 1) {
      for (let index = 0; index < MAX_LIVE_CHALLENGES_PER_CLIENT; index += 1) {
        await expect(
          post(app, 'authenticate/begin', { 'cf-connecting-ip': `81.2.75.${client}` }),
        ).resolves.toMatchObject({ status: 200 });
      }
      removeNetwork();
    }
    await expect(post(app, 'authenticate/begin', { 'cf-connecting-ip': '81.2.75.200' })).resolves.toEqual({
      status: 429,
      body: limited,
    });
    // Another network is served.
    await expect(post(app, 'authenticate/begin', { 'cf-connecting-ip': '81.2.76.1' })).resolves.toMatchObject({
      status: 200,
    });
  });
});

describe('full challenge pools of POST register/begin and authenticate/begin', () => {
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
    store.begins.splice(0, store.begins.length);
    store.evicted.splice(0, store.evicted.length);
  });

  const keys = new ClientKeyService(isolatedConfig({ WALLET_SESSION_SECRET: 's'.repeat(32) }));
  const clientsPerNetwork = MAX_LIVE_CHALLENGES_PER_NETWORK / MAX_LIVE_CHALLENGES_PER_CLIENT;
  const networks = MAX_LIVE_REGISTER_CHALLENGES / MAX_LIVE_CHALLENGES_PER_NETWORK;
  const attacker = (network: number, client: number) => `82.1.${network}.${client + 1}`;

  /**
   * Fills the pool of `purpose` as 20 IPv4 /24 networks do with 25 clients each at their own limits: every client and
   * every network is exactly at its limit, and the pool is full. The rows and the records of their begins carry the
   * keys `ClientKeyService` gives these addresses, as if they had come through `POST <purpose>/begin`. Measured from
   * the time the helper reads the
   * clock, the first row began `begunSecondsAgo + 20` seconds ago, each further row one millisecond later than the row
   * before, so the last (the 10,000th) began `begunSecondsAgo + 10.001` seconds ago, just over `begunSecondsAgo + 10`:
   * all of them are more than `begunSecondsAgo + 10` seconds old.
   */
  function fillPool(purpose: 'register' | 'authenticate', begunSecondsAgo: number) {
    const expiresAt = Date.now() + CHALLENGE_TTL_SECONDS * 1000;
    for (let network = 0; network < networks; network += 1) {
      for (let client = 0; client < clientsPerNetwork; client += 1) {
        const { key, networkKey } = keys.keysOfIp(attacker(network, client));
        for (let index = 0; index < MAX_LIVE_CHALLENGES_PER_CLIENT; index += 1) {
          // The first row begun `begunSecondsAgo + 20` seconds ago, each row one millisecond later than the row before.
          const rowExpiresAt = new Date(expiresAt - begunSecondsAgo * 1000 - 20_000 + store.rows.length);
          store.rows.push({
            id: `flood-${network}-${client}-${index}`,
            purpose,
            walletAccountId: null,
            clientKey: key,
            clientNetworkKey: networkKey,
            expiresAt: rowExpiresAt,
          });
          store.begins.push({ clientKey: key, clientNetworkKey: networkKey, expiresAt: rowExpiresAt });
        }
      }
    }
    expect(store.rows).toHaveLength(
      purpose === 'register' ? MAX_LIVE_REGISTER_CHALLENGES : MAX_LIVE_AUTHENTICATE_CHALLENGES,
    );
    return new Set(store.rows.map((row) => row.clientNetworkKey));
  }

  it.each<['register' | 'authenticate', number]>([
    ['authenticate', MAX_LIVE_AUTHENTICATE_CHALLENGES],
    ['register', MAX_LIVE_REGISTER_CHALLENGES],
  ])(
    'serves a fresh client at a full %s pool of old challenges; the flood cannot go on after a displacement',
    async (purpose, cap) => {
      const attackerNetworks = fillPool(purpose, MIN_EVICTABLE_CHALLENGE_AGE_SECONDS + 10);
      // The flooding clients themselves are at their own limits.
      await expect(post(app, `${purpose}/begin`, { 'cf-connecting-ip': attacker(0, 0) })).resolves.toEqual({
        status: 429,
        body: limited,
      });
      // A client of another network gets its challenge; an old challenge of a full flooding network makes room.
      const answer = await post(app, `${purpose}/begin`, { 'cf-connecting-ip': '81.9.9.9' });
      expect(answer).toMatchObject({ status: 200, body: { challengeId: expect.any(String) } });
      const challengeId = answer.body.challengeId as string;
      expect(store.evicted).toHaveLength(1);
      expect(store.rows).toHaveLength(cap);
      // The flood tries to go on from every flooding client. The displaced challenge no longer holds a place, but its
      // begin still counts for its client and network until it would expire: none gets through.
      for (let round = 0; round < 3; round += 1) {
        for (let network = 0; network < networks; network += 1) {
          for (let client = 0; client < clientsPerNetwork; client += 1) {
            const flood = await post(app, `${purpose}/begin`, { 'cf-connecting-ip': attacker(network, client) });
            expect(flood).toEqual({ status: 429, body: limited });
          }
        }
      }
      expect(store.evicted).toHaveLength(1);
      // Only clients that have not begun yet get through, from new networks; each displaces one old challenge of a
      // flooding network.
      for (let client = 0; client < clientsPerNetwork; client += 1) {
        const flood = await post(app, `${purpose}/begin`, { 'cf-connecting-ip': attacker(networks, client) });
        expect(flood).toMatchObject({ status: 200 });
      }
      expect(store.evicted).toHaveLength(clientsPerNetwork + 1);
      expect(store.evicted.every((row) => attackerNetworks.has(row.clientNetworkKey))).toBe(true);
      // The fresh client's challenge is still there and usable until it expires.
      const own = store.rows.find((row) => row.id === challengeId);
      expect(own).toMatchObject({ purpose });
      expect(own?.expiresAt.getTime()).toBeGreaterThan(Date.now());
      expect(store.rows).toHaveLength(cap);
      // A second client of the fresh network is served as well.
      await expect(post(app, `${purpose}/begin`, { 'cf-connecting-ip': '81.9.9.10' })).resolves.toMatchObject({
        status: 200,
      });
    },
    120_000,
  );

  it('refuses a fresh client while a flood keeps every challenge of the pool younger than the eviction age', async () => {
    // The documented residual: nothing in the pool may be displaced, so the begin is refused until challenges age.
    fillPool('authenticate', 0);
    await expect(post(app, 'authenticate/begin', { 'cf-connecting-ip': '81.9.9.9' })).resolves.toEqual({
      status: 429,
      body: limited,
    });
    expect(store.evicted).toHaveLength(0);
  });

  it('never displaces a young challenge of a small network for a flood spread over many networks', async () => {
    // A user's network has 3 ceremonies in flight; 4,998 other networks hold 2 old challenges each, one more network 1.
    const now = Date.now();
    const young = new Date(now + CHALLENGE_TTL_SECONDS * 1000 - 5_000);
    const old = new Date(now + (CHALLENGE_TTL_SECONDS - MIN_EVICTABLE_CHALLENGE_AGE_SECONDS - 10) * 1000);
    const row = (id: string, network: string, expiresAt: Date): Row => ({
      id,
      purpose: 'authenticate',
      walletAccountId: null,
      clientKey: `${network}-client`,
      clientNetworkKey: network,
      expiresAt,
    });
    for (let index = 0; index < 3; index += 1) {
      store.rows.push(row(`user-${index}`, 'user-network', young));
    }
    for (let index = 3; index < MAX_LIVE_AUTHENTICATE_CHALLENGES; index += 1) {
      store.rows.push(row(`spread-${index}`, `spread-${Math.floor(index / 2)}`, old));
    }
    await expect(post(app, 'authenticate/begin', { 'cf-connecting-ip': '81.9.9.9' })).resolves.toMatchObject({
      status: 200,
    });
    expect(store.evicted.map((evicted) => evicted.clientNetworkKey)).not.toContain('user-network');
    expect(store.rows.filter((candidate) => candidate.clientNetworkKey === 'user-network')).toHaveLength(3);
  });

  it('keeps login untouched while registrations fill their pool', async () => {
    fillPool('register', 0);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      for (const client of [{ 'cf-connecting-ip': '81.2.90.1' }, { 'cf-connecting-ip': '2a01:4f8:90::1' }, {}]) {
        await expect(post(app, 'authenticate/begin', client)).resolves.toMatchObject({
          status: 200,
          body: { challengeId: expect.any(String) },
        });
      }
    } finally {
      warn.mockRestore();
    }
    // The register pool is full, the authenticate pool is not, so a login evicts nothing.
    expect(store.evicted).toHaveLength(0);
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

  it('leaves the network budget of an IPv4 /24 to its other clients when finishes of ten addresses fail', async () => {
    const hosts = REGISTRATIONS_PER_NETWORK_WINDOW / REGISTRATIONS_PER_WINDOW;
    for (let host = 1; host <= hosts; host += 1) {
      for (let index = 0; index < REGISTRATIONS_PER_WINDOW; index += 1) {
        await expect(post(app, 'register/finish', { 'cf-connecting-ip': `81.2.73.${host}` })).resolves.toMatchObject({
          status: 400,
          body: { code: 'ChallengeInvalid' },
        });
      }
    }
    // A neighbour that never sent a finish reaches the service: its own finish fails on its challenge only.
    await expect(post(app, 'register/finish', { 'cf-connecting-ip': '81.2.73.200' })).resolves.toEqual({
      status: 400,
      body: { statusCode: 400, code: 'ChallengeInvalid', message: 'ChallengeInvalid' },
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

describe('per-network limit of valid POST register/finish', () => {
  let app: INestApplication;
  /** Clients whose finishes the service found valid and that created an account. */
  const created: string[] = [];

  beforeAll(async () => {
    app = await launch(memoryChallenges());
    // The service checks the challenge and the attestation; here a body `{ "valid": true }` passes both.
    const passkeys = app.get(PasskeyService);
    jest.spyOn(passkeys, 'finishRegistration').mockImplementation(async (body: unknown, beforeCreate?: () => void) => {
      if ((body as { valid?: boolean }).valid !== true) {
        throw walletError(400, 'ChallengeInvalid');
      }
      beforeCreate?.();
      created.push('account');
      return { token: 'token', accountId: `account-${created.length}` };
    });
  });

  afterAll(async () => {
    await app?.close();
  });

  async function finish(ip: string, valid: boolean) {
    const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    const response = await fetch(`${baseUrl}/v1/wallet/register/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify({ valid }),
    });
    return { status: response.status, body: await response.json() };
  }

  it('answers 429 to an IPv6 /48 over its budget of valid finishes, whichever /64 of it asks', async () => {
    const site = (subnet: number) => `2a01:4f8:77:${subnet.toString(16)}::1`;
    const subnets = REGISTRATIONS_PER_NETWORK_WINDOW / REGISTRATIONS_PER_WINDOW;
    for (let subnet = 1; subnet <= subnets; subnet += 1) {
      for (let index = 0; index < REGISTRATIONS_PER_WINDOW; index += 1) {
        await expect(finish(site(subnet), true)).resolves.toMatchObject({ status: 200 });
      }
    }
    expect(created).toHaveLength(REGISTRATIONS_PER_NETWORK_WINDOW);
    await expect(finish(site(subnets + 1), true)).resolves.toEqual({
      status: 429,
      body: { statusCode: 429, code: 'RegistrationRateLimited', message: 'RegistrationRateLimited' },
    });
    expect(created).toHaveLength(REGISTRATIONS_PER_NETWORK_WINDOW);
    // A failing finish of that network is still answered by the service, and another network is served.
    await expect(finish(site(subnets + 2), false)).resolves.toMatchObject({
      status: 400,
      body: { code: 'ChallengeInvalid' },
    });
    await expect(finish('2a01:4f8:78::1', true)).resolves.toMatchObject({ status: 200 });
  });

  it('charges the client budget for every finish and the network budget for valid ones only', async () => {
    // Nine failing finishes and one valid one use the client budget of 10.
    for (let index = 0; index < REGISTRATIONS_PER_WINDOW - 1; index += 1) {
      await expect(finish('81.2.74.1', false)).resolves.toMatchObject({ status: 400 });
    }
    await expect(finish('81.2.74.1', true)).resolves.toMatchObject({ status: 200 });
    await expect(finish('81.2.74.1', true)).resolves.toMatchObject({
      status: 429,
      body: { code: 'RegistrationRateLimited' },
    });
    // The network used one valid finish of its 100: 99 more valid ones of its other clients are served.
    for (let host = 2; host <= 11; host += 1) {
      const count = host === 11 ? 9 : REGISTRATIONS_PER_WINDOW;
      for (let index = 0; index < count; index += 1) {
        await expect(finish(`81.2.74.${host}`, true)).resolves.toMatchObject({ status: 200 });
      }
    }
    await expect(finish('81.2.74.12', true)).resolves.toMatchObject({
      status: 429,
      body: { code: 'RegistrationRateLimited' },
    });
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

  it("never lets one stolen session on the owner's client and eight elsewhere evict or block the owner", async () => {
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

describe('a busy challenge lock on the begin routes', () => {
  let app: INestApplication;
  const store = memoryChallenges();
  const free = store.dataSource.transaction;
  // Every transaction runs past its lock timeout, as Postgres answers it.
  const busy = async (): Promise<unknown> => {
    throw new QueryFailedError('SELECT pg_advisory_xact_lock($1::bigint)', [], { code: '55P03' } as any);
  };

  beforeAll(async () => {
    app = await launch(store);
  });

  afterEach(() => {
    store.dataSource.transaction = free;
  });

  afterAll(async () => {
    await app?.close();
  });

  async function begin(path: string, headers: Record<string, string>) {
    const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    const response = await fetch(`${baseUrl}/v1/wallet/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{}',
    });
    return { status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.json() };
  }

  it.each([
    ['register/begin', { 'cf-connecting-ip': '81.2.69.30' }],
    ['authenticate/begin', { 'cf-connecting-ip': '81.2.69.31' }],
    ['revoke/begin', { authorization: 'Bearer account-busy', 'cf-connecting-ip': '81.2.69.32' }],
  ])('answers 503 ChallengeLockBusy with Retry-After on %s', async (path, headers) => {
    store.dataSource.transaction = busy;
    await expect(begin(path, headers)).resolves.toEqual({
      status: 503,
      retryAfter: String(CHALLENGE_RETRY_AFTER_SECONDS),
      body: { statusCode: 503, code: 'ChallengeLockBusy', message: 'ChallengeLockBusy' },
    });
  });

  it('answers 429 without Retry-After to a client at its limit, before any lock is waited for', async () => {
    const client = { 'cf-connecting-ip': '81.2.69.33' };
    for (let index = 0; index < MAX_LIVE_CHALLENGES_PER_CLIENT; index += 1) {
      await expect(begin('authenticate/begin', client)).resolves.toMatchObject({ status: 200 });
    }
    // Were the transaction reached, it would answer 503; the client limit answers first.
    store.dataSource.transaction = busy;
    await expect(begin('register/begin', client)).resolves.toEqual({ status: 429, retryAfter: null, body: limited });
    await expect(begin('authenticate/begin', client)).resolves.toEqual({
      status: 429,
      retryAfter: null,
      body: limited,
    });
  });
});
