import { DataSource, QueryRunner } from 'typeorm';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import {
  CHALLENGE_TTL_SECONDS,
  MAX_LIVE_CHALLENGES_PER_CLIENT,
  PasskeyService,
} from '../../src/passkey/passkey.service';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

/** The key of the challenge lock of `PasskeyService`. */
const CHALLENGE_LOCK = '481201001';
/** The bound of the wait for the challenge lock, and the margin a test allows on top of it. */
const LOCK_BOUND_MS = 2_000;
const MARGIN_MS = 1_500;
/** Connections of the test's pool: fewer than the begins it starts, as in the pool exhaustion this guards against. */
const POOL_SIZE = 3;

type Outcome = { settled: boolean; status?: number; code?: string; error?: unknown; ms: number };

/**
 * Settles with how `work` ended, or with `settled: false` after `limitMs` while it still waits. The work goes on in
 * the background; the caller releases the lock and awaits it.
 */
async function within(limitMs: number, work: Promise<unknown>): Promise<Outcome> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const ended = work.then(
    () => ({ settled: true, ms: Date.now() - started }),
    (error: { status?: number; response?: { code?: string } }) => ({
      settled: true,
      status: error?.status,
      code: error?.response?.code,
      error,
      ms: Date.now() - started,
    }),
  );
  const waiting = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => resolve({ settled: false, ms: Date.now() - started }), limitMs);
  });
  try {
    return await Promise.race([ended, waiting]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The global challenge lock of the begin routes on Postgres: a held or slow lock must neither keep an over-limit
 * client in its queue nor hold pooled connections without a bound (finding
 * `wallet-api:passkey:per-client-check-after-global-advisory-lock`). Needs SYNC_TEST_DATABASE_URL (`npm run
 * test:sync`), a database the test wipes.
 */
describe('the passkey challenge lock on Postgres', () => {
  let source: DataSource;
  let service: PasskeyService;
  let holder: QueryRunner | undefined;
  const pending: Promise<unknown>[] = [];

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
      extra: { max: POOL_SIZE },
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
    await source.query('DELETE FROM "passkey_challenge"');
    await source.query('DELETE FROM "passkey_ceremony_begin"');
  });

  afterEach(async () => {
    // Another session's transaction ends, and every begin still waiting for it settles.
    if (holder) {
      await holder.rollbackTransaction();
      await holder.release();
      holder = undefined;
    }
    await Promise.allSettled(pending.splice(0));
  });

  /** Another session takes the challenge lock and keeps it until the test ends. */
  async function holdLock(): Promise<void> {
    const other = new DataSource({ type: 'postgres', url: testDatabaseUrl() });
    await other.initialize();
    holder = other.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    await holder.query('SELECT pg_advisory_xact_lock($1::bigint)', [CHALLENGE_LOCK]);
    const release = holder.release.bind(holder);
    holder.release = async () => {
      await release();
      await other.destroy();
    };
  }

  const begin = (purpose: 'register' | 'authenticate', client: string): Promise<unknown> => {
    const work = (service as any).storeChallenge(`${client}-${Math.random()}`, purpose, null, {
      key: `${client}-key`,
      networkKey: `${client}-network`,
    });
    pending.push(work);
    return work;
  };

  /**
   * `count` live authenticate challenges of one client and their begin records (same client key, network key and
   * expiry), as earlier begins left them; the limits count the begin records.
   */
  async function fill(client: string, count: number): Promise<void> {
    await source.query(
      `INSERT INTO "passkey_challenge" ("id", "challenge", "purpose", "expires_at", "client_key", "client_network_key")
       SELECT gen_random_uuid(), $1 || '-' || g, 'authenticate', now() + make_interval(secs => $3), $1 || '-key',
              $1 || '-network'
       FROM generate_series(1, $2) g`,
      [client, count, CHALLENGE_TTL_SECONDS - 10],
    );
    await source.query(
      `INSERT INTO "passkey_ceremony_begin" ("client_key", "client_network_key", "expires_at")
       SELECT $1 || '-key', $1 || '-network', now() + make_interval(secs => $3)
       FROM generate_series(1, $2) g`,
      [client, count, CHALLENGE_TTL_SECONDS - 10],
    );
  }

  /** The begin records of one client of {@link begin}. */
  async function begins(client: string): Promise<number> {
    const [{ n }] = await source.query(
      `SELECT count(*)::int AS "n" FROM "passkey_ceremony_begin" WHERE "client_key" = $1`,
      [`${client}-key`],
    );
    return n;
  }

  it('answers 429 to a client at its limit at once while another session holds the lock', async () => {
    await fill('over', MAX_LIVE_CHALLENGES_PER_CLIENT);
    await holdLock();
    const register = await within(MARGIN_MS, begin('register', 'over'));
    const login = await within(MARGIN_MS, begin('authenticate', 'over'));
    expect({ register, login }).toMatchObject({
      register: { settled: true, status: 429, code: 'ChallengeRateLimited' },
      login: { settled: true, status: 429, code: 'ChallengeRateLimited' },
    });
    expect(register.ms).toBeLessThan(MARGIN_MS);
    expect(login.ms).toBeLessThan(MARGIN_MS);
    // A begin refused before the lock records nothing.
    expect(await begins('over')).toBe(MAX_LIVE_CHALLENGES_PER_CLIENT);
  }, 30_000);

  it('answers 503 ChallengeLockBusy within the lock timeout while another session holds the lock', async () => {
    await holdLock();
    const outcome = await within(LOCK_BOUND_MS + MARGIN_MS, begin('register', 'fresh'));
    expect(outcome).toMatchObject({ settled: true, status: 503, code: 'ChallengeLockBusy' });
    expect(outcome.ms).toBeGreaterThanOrEqual(LOCK_BOUND_MS - 100);
    // Nothing was written, and the timeout ended with the transaction: the connection waits without a bound again.
    expect(await source.query('SELECT count(*)::int AS "n" FROM "passkey_challenge"')).toEqual([{ n: 0 }]);
    // No begin record either, so a timed-out begin does not count against the client and network limits.
    expect(await begins('fresh')).toBe(0);
    expect(await source.query('SHOW lock_timeout')).toEqual([{ lock_timeout: '0' }]);
  }, 30_000);

  it('gives the pooled connections back while the lock is held, so other routes keep being answered', async () => {
    await fill('over', MAX_LIVE_CHALLENGES_PER_CLIENT);
    await holdLock();
    // More begins than the pool has connections, from clients below and at their limit.
    for (let index = 0; index < POOL_SIZE * 2; index += 1) {
      void begin('authenticate', index % 2 === 0 ? `fresh-${index}` : 'over').catch(() => undefined);
    }
    // Until every connection of the pool waits in the lock queue (seen from the other session).
    for (let polls = 0; polls < 50; polls += 1) {
      const [{ n }] = await (holder as QueryRunner).query(
        `SELECT count(*)::int AS "n" FROM pg_locks WHERE "locktype" = 'advisory' AND NOT "granted"`,
      );
      if (n >= POOL_SIZE) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // An unrelated read of another route (for example `authenticate/finish` looking up its challenge).
    const read = await within(
      LOCK_BOUND_MS + MARGIN_MS,
      source.getRepository(PasskeyChallenge).findOneBy({ challenge: 'unknown' }),
    );
    expect(read).toMatchObject({ settled: true });
    expect(read.error).toBeUndefined();
  }, 30_000);

  it('stores a challenge once the lock is free again', async () => {
    await expect(begin('register', 'after')).resolves.toMatchObject({ purpose: 'register', clientKey: 'after-key' });
    expect(await begins('after')).toBe(1);
  });
});
