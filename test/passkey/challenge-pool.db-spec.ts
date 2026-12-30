import { DataSource } from 'typeorm';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import {
  CHALLENGE_TTL_SECONDS,
  MAX_LIVE_AUTHENTICATE_CHALLENGES,
  MAX_LIVE_CHALLENGES_PER_CLIENT,
  MAX_LIVE_REGISTER_CHALLENGES,
  MIN_EVICTABLE_CHALLENGE_AGE_SECONDS,
  PasskeyService,
} from '../../src/passkey/passkey.service';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

/**
 * A full register or authenticate pool on Postgres: which challenge `POOL_MAKE_ROOM_SQL` deletes, and that it never
 * takes a challenge younger than MIN_EVICTABLE_CHALLENGE_AGE_SECONDS. Needs SYNC_TEST_DATABASE_URL (`npm run
 * test:sync`), a database the test wipes.
 */
describe('full passkey challenge pools on Postgres', () => {
  let source: DataSource;
  let service: PasskeyService;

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
    service = new PasskeyService(
      {} as any,
      source.getRepository(PasskeyChallenge),
      {} as any,
      {} as any,
      source,
      {} as any,
      {} as any,
    );
  }, 60_000);

  afterAll(async () => {
    await source?.destroy();
  });

  beforeEach(async () => {
    // The date stands still during a test, so no challenge ages while the work runs, however slowly (A38: no time
    // window). The service compares `expires_at` with it, and every seed is relative to it. The timers stay real.
    jest.useFakeTimers({
      now: Date.now(),
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    await source.query('DELETE FROM "passkey_challenge"');
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  /**
   * Live challenges of `purpose`, begun `ageSeconds` ago and a millisecond apart after: row `g` (0 to `count` - 1) in
   * network `network(g)`, 20 per client.
   */
  async function insert(purpose: string, count: number, ageSeconds: number, network: string) {
    await source.query(
      `INSERT INTO "passkey_challenge" ("id", "challenge", "purpose", "expires_at", "client_key", "client_network_key")
       SELECT gen_random_uuid(), "network" || '-' || g, $1,
              $4::timestamptz + make_interval(secs => $3) + g * interval '1 millisecond',
              "network" || '-client-' || (g / ${MAX_LIVE_CHALLENGES_PER_CLIENT}), "network"
       FROM generate_series(0, $2 - 1) g, LATERAL (SELECT ${network} AS "network") n`,
      [purpose, count, CHALLENGE_TTL_SECONDS - ageSeconds, new Date()],
    );
  }

  const store = (purpose: string, network: string, id: string) =>
    (service as any).storeChallenge(
      `${id}-challenge`,
      purpose,
      null,
      { key: `${network}-new`, networkKey: network },
      id,
    );
  const networkCounts = async (purpose: string): Promise<Record<string, number>> =>
    Object.fromEntries(
      (
        await source.query(
          `SELECT "client_network_key" AS "k", count(*)::int AS "n" FROM "passkey_challenge" WHERE "purpose" = $1
           GROUP BY 1`,
          [purpose],
        )
      ).map((row: { k: string; n: number }) => [row.k, row.n]),
    );
  const old = MIN_EVICTABLE_CHALLENGE_AGE_SECONDS + 30;

  it('never displaces a young challenge of a small network for a flood spread over many networks', async () => {
    // A user's network has 3 ceremonies in flight; 4,998 other networks hold 2 challenges each, one more network 1.
    await insert('authenticate', 3, 10, `'user'`);
    await insert('authenticate', MAX_LIVE_AUTHENTICATE_CHALLENGES - 3, 10, `'spread-' || lpad((g / 2)::text, 4, '0')`);
    expect(await networkCounts('authenticate')).toMatchObject({ user: 3, 'spread-0000': 2, 'spread-4998': 1 });
    // All young: the user's network is the heaviest, but nothing may be displaced.
    await expect(store('authenticate', 'fresh-1', '00000000-0000-4000-8000-000000000001')).rejects.toMatchObject({
      status: 429,
    });
    // The flood ages; the user's ceremonies stay young. A fresh network displaces an old flood challenge only.
    await source.query(
      `UPDATE "passkey_challenge" SET "expires_at" = "expires_at" - make_interval(secs => $1)
       WHERE "client_network_key" <> 'user'`,
      [old],
    );
    const fresh = '00000000-0000-4000-8000-000000000002';
    await expect(store('authenticate', 'fresh-2', fresh)).resolves.toMatchObject({ id: fresh });
    const counts = await networkCounts('authenticate');
    expect(counts.user).toBe(3);
    // Among the networks with 2, the one with the smallest key gave one up.
    expect(counts['spread-0000']).toBe(1);
    expect(counts['spread-0001']).toBe(2);
    // The fresh challenge is usable: a finish deletes it.
    await expect((service as any).consumeChallenge(fresh)).resolves.toBeUndefined();
  }, 120_000);

  it.each([
    ['authenticate', MAX_LIVE_AUTHENTICATE_CHALLENGES],
    ['register', MAX_LIVE_REGISTER_CHALLENGES],
  ])(
    'makes room in a full %s pool of old challenges deterministically, never from the fresh network',
    async (purpose, cap) => {
      // 20 networks with 500 old challenges each, inserted in descending key order.
      for (let network = 19; network >= 0; network -= 1) {
        await insert(purpose, cap / 20, old, `'net-${String(network).padStart(2, '0')}'`);
      }
      const fresh = '00000000-0000-4000-8000-000000000003';
      await expect(store(purpose, 'fresh', fresh)).resolves.toMatchObject({ id: fresh });
      // A tie of 20 networks at 500: the smallest key gives up its oldest, whatever the insert order.
      let counts = await networkCounts(purpose);
      expect(counts).toMatchObject({ 'net-00': cap / 20 - 1, 'net-19': cap / 20, fresh: 1 });
      expect(await source.query(`SELECT 1 FROM "passkey_challenge" WHERE "challenge" = 'net-00-0'`)).toHaveLength(0);
      // The flood goes on from net-00, which has room again: it displaces the next network, never the fresh one.
      await expect(store(purpose, 'net-00', '00000000-0000-4000-8000-000000000004')).resolves.toBeDefined();
      counts = await networkCounts(purpose);
      expect(counts).toMatchObject({ 'net-00': cap / 20, 'net-01': cap / 20 - 1, fresh: 1 });
      const total = await source.query(`SELECT count(*)::int AS "n" FROM "passkey_challenge" WHERE "purpose" = $1`, [
        purpose,
      ]);
      expect(total[0].n).toBe(cap);
    },
    120_000,
  );

  it('serves a network that already holds a challenge when the pool is filled thinly', async () => {
    // 10,000 networks with one old challenge each.
    await insert('authenticate', MAX_LIVE_AUTHENTICATE_CHALLENGES, old, `'thin-' || lpad(g::text, 5, '0')`);
    // A retry from a network that already holds a live challenge, twice: each displaces another network's old one.
    await expect(store('authenticate', 'thin-05000', '00000000-0000-4000-8000-000000000006')).resolves.toBeDefined();
    await expect(store('authenticate', 'thin-05000', '00000000-0000-4000-8000-000000000007')).resolves.toBeDefined();
    const counts = await networkCounts('authenticate');
    // Ties at one challenge go by the smallest key; the requester's own old challenge is kept while others have one.
    expect(counts['thin-00000']).toBeUndefined();
    expect(counts['thin-00001']).toBeUndefined();
    expect(counts['thin-00002']).toBe(1);
    expect(counts['thin-05000']).toBe(3);
  }, 120_000);

  it("replaces the requester's own old challenge as the last choice, and refuses only when nothing is old", async () => {
    // The requester's network holds the only old challenges; every other network's are young.
    await insert('authenticate', 400, old, `'own'`);
    await insert('authenticate', MAX_LIVE_AUTHENTICATE_CHALLENGES - 400, 10, `'young-' || lpad((g / 2)::text, 4, '0')`);
    await expect(store('authenticate', 'own', '00000000-0000-4000-8000-000000000008')).resolves.toBeDefined();
    expect(await source.query(`SELECT 1 FROM "passkey_challenge" WHERE "challenge" = 'own-0'`)).toHaveLength(0);
    expect((await networkCounts('authenticate')).own).toBe(400);
    // Once no challenge is old, nothing may be displaced.
    await source.query(
      `UPDATE "passkey_challenge" SET "expires_at" = $2::timestamptz + make_interval(secs => $1)
       WHERE "client_network_key" = 'own'`,
      [CHALLENGE_TTL_SECONDS - 10, new Date()],
    );
    await expect(store('authenticate', 'other', '00000000-0000-4000-8000-000000000009')).rejects.toMatchObject({
      status: 429,
    });
  }, 120_000);

  it('has the index the full-pool statement groups by', async () => {
    const [index] = await source.query(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'IDX_passkey_challenge_pool'`,
    );
    expect(index.indexdef).toContain('(purpose, COALESCE(client_network_key, client_key), expires_at)');
  });
});
