// The figures of the 100 ms rule (docs/100-ms-rule.md, section 3) for `GET /v1/wallet/spark/send/:id` and the
// statements behind it (`SparkStore.send`, `SparkStore.sendVersion`), with `spark_send_request` at a volume like
// production's (300,000 rows over 30,000 accounts; `VOLUME_ROWS` changes it). It prints them and judges no time
// (CONTRIBUTING.md, "Every API call within 100 ms"). Needs SYNC_TEST_DATABASE_URL.
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { performance } from 'node:perf_hooks';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { API_ROLE } from '../../src/database/database-roles';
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

jest.setTimeout(30 * 60 * 1000);

describe('GET /v1/wallet/spark/send/:id at a volume like production (figures only)', () => {
  let owner: DataSource;
  let api: DataSource;
  let app: INestApplication;
  let baseUrl: string;
  /** The measured sends of one account: a package of 256 KiB, half the largest a signature may cover, and of 2 KiB. */
  const sends: Record<'large' | 'small', { id: string; account: string }> = {} as never;

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query(`INSERT INTO wallet_account (id) SELECT md5(i::text)::uuid FROM generate_series(1, $1) AS i`, [
      ACCOUNTS,
    ]);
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
    await owner.query('VACUUM ANALYZE spark_send_request');
    const [{ count }] = await owner.query('SELECT count(*)::int AS count FROM spark_send_request');
    console.log(`spark_send_request rows: ${count}, accounts: ${ACCOUNTS}`);

    api = new DataSource({ type: 'postgres', url: testDatabaseUrl(), extra: { max: 4 } });
    await api.initialize();
    await api.query(`SET ROLE "${API_ROLE}"`);
    const moduleRef = await Test.createTestingModule({
      controllers: [SparkController],
      providers: [
        { provide: WalletNetworks, useValue: allNetworksOn() },
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        { provide: SessionAccountService, useValue: { requireAccountId: async () => sends.large.account } },
        { provide: SparkService, useValue: new SparkService(new SparkStore(api), featuresWith({})) },
        SessionGuard,
        SparkFamilyGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    await api?.destroy();
    await owner?.destroy();
  });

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

  it('prints the figures of the request, without and with the values of the wait', async () => {
    for (const name of ['large', 'small'] as const) {
      for (const query of ['', '?waitSeconds=20&knownStatus=requested', '?waitSeconds=0&knownStatus=prepared']) {
        const url = `${baseUrl}/v1/wallet/spark/send/${sends[name].id}${query}`;
        const times = await timed(REQUEST_RUNS, async () => {
          const response = await fetch(url, { headers: { authorization: 'Bearer token' } });
          expect(response.status).toBe(200);
          await response.arrayBuffer();
        });
        console.log(figures(`GET send/:id${query} (${name})`, times));
      }
    }
  });
});
