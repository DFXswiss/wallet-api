// The figures of the 100 ms rule (docs/100-ms-rule.md, section 3) for `GET /v1/wallet/spark/send/:id` and the
// statements behind it (`SparkStore.send`, `SparkStore.sendVersion`), with `spark_send_request` at a volume like
// production's (300,000 rows over 30,000 accounts, one live session each; `VOLUME_ROWS` changes it). The requests run
// through the app with the real session check (`SessionAccountService` on `wallet_session`) and are timed in the app as
// section 2 measures: from the HTTP server's `request` event to the response's `finish` event. An answer that follows a
// wait (after a change of the send, after `waitSeconds`) is timed from the start of the version read that ended the
// wait to `finish`: that read, the session check, the read of the send after a change, and the answer, which stay under
// the rule; the time the route waited on purpose is the owner's exemption in section 3. For a wait that ends on a change
// and one that runs its whole 20 s it also prints the time the request-time line logs: request to `finish` without the
// rounds of the wait the route emitted as waited, so the work before and after the wait; and the time of each poll
// of a whole wait. It prints the figures and judges
// no time (CONTRIBUTING.md, "Every API call within 100 ms"). Needs SYNC_TEST_DATABASE_URL.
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
/** Waits that run their whole 20 s without a change, per send (each up to 81 polls); few, to keep the heavy job short. */
const FULL_WAIT_RUNS = 2;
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
   * Every answered request, timed in the app from `request` to `finish`, with the rounds of its wait it emitted as
   * waited (`REQUEST_WAITED`) and the poll of each: the logged time of the request (`src/common/request-time.ts`) is
   * `end - start - waited`.
   */
  const served: { start: number; end: number; waited: number; polls: number[] }[] = [];
  /** When the last `SparkStore.sendVersion` of the app started. */
  let lastVersionRead = 0;
  /** How many `SparkStore.sendVersion` of the app have answered. */
  let versionReads = 0;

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
    const moduleRef = await Test.createTestingModule({
      controllers: [SparkController],
      providers: [
        { provide: WalletNetworks, useValue: allNetworksOn() },
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        {
          provide: SessionAccountService,
          useValue: new SessionAccountService(sessions, api.getRepository(WalletAccount), api),
        },
        { provide: SparkService, useValue: new SparkService(store, featuresWith({})) },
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
        const polls: number[] = [];
        response.on(REQUEST_WAITED, (ms: number, poll: number) => {
          waited += ms;
          polls.push(poll);
        });
        response.on('finish', () => served.push({ start, end: performance.now(), waited, polls }));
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
  ): Promise<{ start: number; end: number; waited: number; polls: number[]; body: { feeSat: number } }> {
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
      const totals: number[] = [];
      for (let i = 0; i < 2 + WAIT_RUNS; i++) {
        const { start, end } = await get(name, '?waitSeconds=1&knownStatus=prepared');
        if (i >= 2) {
          answers.push(end - lastVersionRead);
          totals.push(end - start);
        }
      }
      console.log(figures(`GET send/:id?waitSeconds=1 (${name}), last version read to finish`, answers));
      console.log(figures(`GET send/:id?waitSeconds=1 (${name}), request to finish`, totals));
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

  // The time the request-time line logs for a whole wait, without its rounds, and the time of each poll of the wait (a
  // version read, the switch and session checks, and the lateness of its timer).
  it('prints the logged time and the polls of a wait that runs its whole 20 s', async () => {
    for (const name of ['large', 'small'] as const) {
      const logged: number[] = [];
      const pollTimes: number[] = [];
      const reads: number[] = [];
      for (let i = 0; i < FULL_WAIT_RUNS; i++) {
        const readsBefore = versionReads;
        const { start, end, waited, polls } = await get(name, '?waitSeconds=20&knownStatus=prepared');
        logged.push(end - start - waited);
        pollTimes.push(...polls);
        reads.push(versionReads - readsBefore);
      }
      console.log(
        figures(`GET send/:id?waitSeconds=20 unchanged (${name}), logged (request to finish - waited)`, logged),
      );
      console.log(figures(`GET send/:id?waitSeconds=20 unchanged (${name}), each poll`, pollTimes));
      console.log(`GET send/:id?waitSeconds=20 unchanged (${name}), version reads per wait: ${reads.join(', ')}`);
    }
  });
});
