// The figures of the 100 ms rule (docs/100-ms-rule.md, section 3) for `GET /v1/wallet/spark/send/:id` and the
// statements behind it (`SparkStore.send`, `SparkStore.sendVersion`, and the two statements of the watch of all waits,
// `SparkStore.sendVersions` and `SessionAccountService.liveSessionIds`), with `spark_send_request` at a volume like
// production's (300,000 rows over 30,000 accounts, one live session each and one more for the measured account;
// `VOLUME_ROWS` changes it); `liveSessionIds` also with all its sessions idle, holding a reload secret to erase. The
// requests run through the app with the real session check (`SessionAccountService` on `wallet_session`) and are timed in the app as section 2 measures: from the HTTP server's `request` event to the
// response's `finish` event. An answer that follows a wait (after a change of the send, after `waitSeconds`) is also
// timed from the start of the request's version read after the wait to `finish`. For every wait it prints the time the
// request-time line logs: request to `finish` without the time the route emitted as waited (the time from the hand-over
// to the watch to the end the watch named), so the request's own work before and after the wait. It prints the figures
// and judges no time (CONTRIBUTING.md, "Every API call within 100 ms"). Needs SYNC_TEST_DATABASE_URL.
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { IncomingMessage, Server, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { SessionService } from '../../src/auth/session.service';
import { REQUEST_WAITED } from '../../src/common/request-time';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { API_ROLE } from '../../src/database/database-roles';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { SparkFamilyGuard } from '../../src/spark/spark-family.guard';
import { SparkController } from '../../src/spark/spark.controller';
import { SparkService } from '../../src/spark/spark.service';
import { SparkStore } from '../../src/spark/spark.store';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { allNetworksOn } from '../wallet-networks.fixtures';

const ROWS = Number(process.env.VOLUME_ROWS ?? 300_000);
const ACCOUNTS = Math.max(1, Math.floor(ROWS / 10));
const STATEMENT_RUNS = 500;
const REQUEST_RUNS = 200;
const WAIT_RUNS = 30;
/** Waits that run their whole 20 s without a change, per send (each up to 80 polls of the watch); few, to keep the heavy job short. */
const FULL_WAIT_RUNS = 2;
/** How many waits one poll of the watch serves in the figures of its two statements. */
const WATCHED = [1, 100, 1000];
const SECRET = 'spark-send-volume-db-spec-secret-32-chars';

function figures(label: string, times: number[]): string {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))].toFixed(2);
  return `${label}: n=${sorted.length} p50=${at(0.5)} p95=${at(0.95)} p99=${at(0.99)} max=${at(1)} ms`;
}

async function timed(runs: number, call: () => Promise<unknown>): Promise<number[]> {
  for (let i = 0; i < 20; i++) {
    await call();
  }
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    await call();
    times.push(performance.now() - start);
  }
  return times;
}

/** {@link timed} with `prepare` before every call, outside the time. */
async function timedAfter(
  runs: number,
  prepare: () => Promise<unknown>,
  call: () => Promise<unknown>,
): Promise<number[]> {
  for (let i = 0; i < 20; i++) {
    await prepare();
    await call();
  }
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    await prepare();
    const start = performance.now();
    await call();
    times.push(performance.now() - start);
  }
  return times;
}

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

jest.setTimeout(30 * 60 * 1000);

describe('GET /v1/wallet/spark/send/:id at a volume like production (figures only)', () => {
  let owner: DataSource;
  let api: DataSource;
  let app: INestApplication;
  let baseUrl: string;
  let token: string;
  /** The measured sends of one account: a package of 256 KiB, half the largest a signature may cover, and of 2 KiB. */
  const sends: Record<'large' | 'small', { id: string; account: string }> = {} as never;
  /**
   * Every answered request, timed in the app from `request` to `finish`, with the pauses it emitted as waited
   * (`REQUEST_WAITED`): the logged time of the request (`src/common/request-time.ts`) is `end - start - waited`.
   */
  const served: { start: number; end: number; waited: number }[] = [];
  /** When the last `SparkStore.sendVersion` of the app started. */
  let lastVersionRead = 0;
  /** How many `SparkStore.sendVersion` of the app have answered. */
  let versionReads = 0;
  /** How many polls of the watch (`SparkStore.sendVersions`) have answered. */
  let polls = 0;
  let accounts: SessionAccountService;

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query(`INSERT INTO wallet_account (id) SELECT md5(i::text)::uuid FROM generate_series(1, $1) AS i`, [
      ACCOUNTS,
    ]);
    await owner.query(
      `INSERT INTO wallet_session (wallet_account_id, expires_at)
       SELECT md5(i::text)::uuid, now() + interval '1 day' FROM generate_series(1, $1) AS i`,
      [ACCOUNTS],
    );
    await owner.query(
      `INSERT INTO spark_send_request (wallet_account_id, destination, amount_sats, status, package, amount_sat,
         fee_sat, created_at, updated_at)
       SELECT md5((1 + g % $3)::text)::uuid, $2, 1000,
              (ARRAY['published', 'failed', 'refused', 'expired', 'published', 'published'])[1 + (g % 6)],
              jsonb_build_object('type', 'transfer', 'pad', repeat(md5(g::text), 64)), 1000, 3,
              now() - make_interval(secs => g), now() - make_interval(secs => g)
       FROM generate_series(1, $1) AS g`,
      [ROWS, VALID_SPARK_ADDRESS, ACCOUNTS],
    );
    for (const [name, bytes] of [
      ['large', 262_144],
      ['small', 2048],
    ] as const) {
      const [row] = await owner.query(
        `INSERT INTO spark_send_request (wallet_account_id, destination, amount_sats, status, package, amount_sat,
           fee_sat, prepared_at, expires_at)
         VALUES (md5('1')::uuid, $1, 1000, 'prepared', jsonb_build_object('type', 'transfer', 'pad', repeat('a', $2)),
           1000, 3, now(), now() + interval '1 hour')
         RETURNING id, wallet_account_id`,
        [VALID_SPARK_ADDRESS, bytes],
      );
      sends[name] = { id: row.id, account: row.wallet_account_id };
    }
    const sessions = new SessionService(new JwtService(), new ConfigService({ WALLET_SESSION_SECRET: SECRET }));
    token = await sessions.issue(sends.large.account, owner.manager);
    await owner.query('VACUUM ANALYZE spark_send_request, wallet_session, wallet_account');
    const [{ count }] = await owner.query('SELECT count(*)::int AS count FROM spark_send_request');
    console.log(`spark_send_request rows: ${count}, accounts: ${ACCOUNTS}, live sessions: ${ACCOUNTS + 1}`);

    api = new DataSource({
      type: 'postgres',
      url: roleUrl(API_ROLE),
      entities: [
        WalletAccount,
        PasskeyCredential,
        PasskeyChallenge,
        PasskeyAddress,
        PasskeyDiagnostic,
        BitcoinPreparedPayment,
      ],
    });
    await api.initialize();
    const store = new SparkStore(api);
    const sendVersion = store.sendVersion.bind(store);
    store.sendVersion = async (accountId: string, id: string) => {
      lastVersionRead = performance.now();
      const version = await sendVersion(accountId, id);
      versionReads++;
      return version;
    };
    const sendVersions = store.sendVersions.bind(store);
    store.sendVersions = async (watched) => {
      const versions = await sendVersions(watched);
      polls++;
      return versions;
    };
    accounts = new SessionAccountService(sessions, api.getRepository(WalletAccount), api);
    const service = new SparkService(store, featuresWith({}), undefined, undefined, undefined, (list) =>
      accounts.liveSessionIds(list),
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [SparkController],
      providers: [
        { provide: WalletNetworks, useValue: allNetworksOn() },
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        { provide: SessionAccountService, useValue: accounts },
        { provide: SparkService, useValue: service },
        SessionGuard,
        SparkFamilyGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new WalletExceptionFilter());
    // The first listener of `request` takes the start, the `finish` listener the end (docs/100-ms-rule.md, section 2).
    (app.getHttpServer() as Server).prependListener(
      'request',
      (_request: IncomingMessage, response: ServerResponse) => {
        const start = performance.now();
        let waited = 0;
        response.on(REQUEST_WAITED, (ms: number) => {
          waited += ms;
        });
        response.on('finish', () => served.push({ start, end: performance.now(), waited }));
      },
    );
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    await api?.destroy();
    await owner?.destroy();
  });

  async function get(
    name: 'large' | 'small',
    query: string,
  ): Promise<{ start: number; end: number; waited: number; body: { feeSat: number } }> {
    const before = served.length;
    const response = await fetch(`${baseUrl}/v1/wallet/spark/send/${sends[name].id}${query}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { feeSat: number };
    while (served.length === before) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { ...served[served.length - 1], body };
  }

  it('prints the figures of the statements', async () => {
    const store = new SparkStore(api);
    for (const name of ['large', 'small'] as const) {
      const { id, account } = sends[name];
      expect(await store.sendVersion(account, id)).toMatchObject({ status: 'prepared' });
      console.log(
        figures(`SparkStore.sendVersion (${name})`, await timed(STATEMENT_RUNS, () => store.sendVersion(account, id))),
      );
      console.log(figures(`SparkStore.send (${name})`, await timed(STATEMENT_RUNS, () => store.send(account, id))));
    }
    const plan = await owner.query(
      `EXPLAIN (ANALYZE, BUFFERS) SELECT "status", (extract(epoch FROM "updated_at") * 1000000)::bigint::text
       FROM "spark_send_request" WHERE "id" = $1 AND "wallet_account_id" = $2`,
      [sends.large.id, sends.large.account],
    );
    console.log(plan.map((line: Record<string, string>) => Object.values(line)[0]).join('\n'));
  });

  it('prints the figures of the two statements of one poll of the watch, for 1, 100 and 1000 waits', async () => {
    const store = new SparkStore(api);
    for (const count of WATCHED) {
      // Sends of different accounts and the live session of each account, as that many waiting requests name them.
      const watched = (await owner.query(
        `SELECT DISTINCT ON (r.wallet_account_id) r.id, r.wallet_account_id AS "accountId", s.id AS "sessionId"
         FROM spark_send_request r JOIN wallet_session s ON s.wallet_account_id = r.wallet_account_id
         ORDER BY r.wallet_account_id, r.id LIMIT $1`,
        [count],
      )) as { id: string; accountId: string; sessionId: string }[];
      expect((await store.sendVersions(watched)).size).toBe(count);
      expect((await accounts.liveSessionIds(watched)).size).toBe(count);
      console.log(
        figures(
          `SparkStore.sendVersions (${count} waits)`,
          await timed(STATEMENT_RUNS, () => store.sendVersions(watched)),
        ),
      );
      console.log(
        figures(
          `SessionAccountService.liveSessionIds (${count} waits)`,
          await timed(STATEMENT_RUNS, () => accounts.liveSessionIds(watched)),
        ),
      );
      // The same sessions idle, each with a reload secret to erase and a reload to mark ended: the statement's update
      // (with its row locks) runs for every one of them in every call. The state is set again before each call.
      const sessionIds = watched.map((wait) => wait.sessionId);
      const idle = () =>
        owner.query(
          `UPDATE wallet_session SET last_used_at = now() - interval '1 hour', signalled_at = now(),
             reload_secret = decode(repeat('00', 32), 'hex'), reload_ended_at = NULL
           WHERE id = ANY($1::uuid[])`,
          [sessionIds],
        );
      await idle();
      expect((await accounts.liveSessionIds(watched)).size).toBe(count);
      const [{ erased }] = await owner.query(
        `SELECT count(*)::int AS erased FROM wallet_session
         WHERE id = ANY($1::uuid[]) AND reload_secret IS NULL AND reload_ended_at IS NOT NULL`,
        [sessionIds],
      );
      expect(erased).toBe(count);
      console.log(
        figures(
          `SessionAccountService.liveSessionIds (${count} waits, all idle with a reload secret)`,
          await timedAfter(STATEMENT_RUNS, idle, () => accounts.liveSessionIds(watched)),
        ),
      );
    }
  });

  it('prints the figures of the request that answers at once, without and with the values of the wait', async () => {
    for (const name of ['large', 'small'] as const) {
      for (const query of ['', '?waitSeconds=20&knownStatus=requested', '?waitSeconds=0&knownStatus=prepared']) {
        const times: number[] = [];
        for (let i = 0; i < 20 + REQUEST_RUNS; i++) {
          const { start, end } = await get(name, query);
          if (i >= 20) times.push(end - start);
        }
        console.log(figures(`GET send/:id${query} (${name}), request to finish`, times));
      }
    }
  });

  it('prints the figures of the answer after waitSeconds', async () => {
    for (const name of ['large', 'small'] as const) {
      const answers: number[] = [];
      const logged: number[] = [];
      for (let i = 0; i < 2 + WAIT_RUNS; i++) {
        const { start, end, waited } = await get(name, '?waitSeconds=1&knownStatus=prepared');
        if (i >= 2) {
          answers.push(end - lastVersionRead);
          logged.push(end - start - waited);
        }
      }
      console.log(figures(`GET send/:id?waitSeconds=1 (${name}), last version read to finish`, answers));
      console.log(figures(`GET send/:id?waitSeconds=1 (${name}), logged (request to finish - waited)`, logged));
    }
  });

  it('prints the figures of the answer after a change under the same status', async () => {
    for (const name of ['large', 'small'] as const) {
      const answers: number[] = [];
      const logged: number[] = [];
      for (let i = 0; i < 2 + WAIT_RUNS; i++) {
        const readsBefore = versionReads;
        const answer = get(name, '?waitSeconds=20&knownStatus=prepared');
        // The update starts only once the first version read of the wait has answered, so the wait compares with the
        // version before it.
        while (versionReads === readsBefore) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        await new Promise((resolve) => setTimeout(resolve, (i % 5) * 37));
        // A change the answer shows, under the same status.
        // TypeORM answers an UPDATE as [rows, affected].
        const [[{ fee }]] = await owner.query(
          `UPDATE spark_send_request SET fee_sat = fee_sat + 1, updated_at = now() WHERE id = $1 RETURNING fee_sat AS fee`,
          [sends[name].id],
        );
        const { start, end, waited, body } = await answer;
        // The answer is the changed send: the wait ended on the change.
        expect(body.feeSat).toBe(Number(fee));
        if (i >= 2) {
          answers.push(end - lastVersionRead);
          logged.push(end - start - waited);
        }
      }
      console.log(figures(`GET send/:id?waitSeconds=20 changed (${name}), version read to finish`, answers));
      console.log(
        figures(`GET send/:id?waitSeconds=20 changed (${name}), logged (request to finish - waited)`, logged),
      );
    }
  });

  // The time the request-time line logs for a whole wait: the request's work before the wait and after it, and the delay
  // of the deadline's timer; the polls of the watch serve all waits at once.
  it('prints the logged time of a wait that runs its whole 20 s', async () => {
    for (const name of ['large', 'small'] as const) {
      const logged: number[] = [];
      const counts: string[] = [];
      for (let i = 0; i < FULL_WAIT_RUNS; i++) {
        const readsBefore = versionReads;
        const pollsBefore = polls;
        const { start, end, waited } = await get(name, '?waitSeconds=20&knownStatus=prepared');
        logged.push(end - start - waited);
        counts.push(`${versionReads - readsBefore} reads of the request, ${polls - pollsBefore} polls of the watch`);
      }
      console.log(
        figures(`GET send/:id?waitSeconds=20 unchanged (${name}), logged (request to finish - waited)`, logged),
      );
      console.log(`GET send/:id?waitSeconds=20 unchanged (${name}), per wait: ${counts.join('; ')}`);
    }
  });
});
