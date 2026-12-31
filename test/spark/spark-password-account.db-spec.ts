import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { LnurlHostList } from '../../src/config/lnurl-hosts';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { LnurlLookupService } from '../../src/lnurl/lnurl-lookup.service';
import { LnurlLookupStore } from '../../src/lnurl/lnurl-lookup.store';
import { SparkService, SparkSendConfirmations } from '../../src/spark/spark.service';
import { SparkStore } from '../../src/spark/spark.store';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { featuresWith } from '../wallet-features.fixtures';

// CONTRIBUTING.md, "Password accounts are equal to PRF accounts", point 5: the routes of Spark sends and receives, of
// the passkey confirmation of a send, of the unfinished sends, of the LNURL lookups and of amounts in fiat need no key
// on the server, so an account with seedProtection `password` gets exactly the answers of one with `prf`. The
// confirmation of a send is a passkey assertion for both (a password account has a passkey without PRF); the check of
// the assertion is DFX's TransactionConfirmations, which never reads the seed protection either. The destination check
// (`POST /v1/wallet/destination`) reads no account at all. Needs SYNC_TEST_DATABASE_URL.

const PRF = '00000000-0000-4000-8000-0000000000d1';
const PASSWORD = '00000000-0000-4000-8000-0000000000d2';
const REQUEST = '00000000-0000-4000-8000-0000000000d9';
const NOW = Date.parse('2026-12-18T12:00:00.000Z');

/** The values that differ only because two accounts made them: ids and times. */
function comparable(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<time>'),
  );
}

async function asRole(role: string): Promise<DataSource> {
  const source = new DataSource({ type: 'postgres', url: testDatabaseUrl(), extra: { max: 1 } });
  await source.initialize();
  await source.query(`SET ROLE "${role}"`);
  return source;
}

describe('a password account gets every new Spark route exactly as a prf account (Postgres)', () => {
  let owner: DataSource;
  let api: DataSource;
  let sync: DataSource;
  const begun: unknown[][] = [];
  const checked: unknown[][] = [];
  // The confirmation of the application, as SparkService sees it: what it is asked for, per account.
  const confirmations: SparkSendConfirmations = {
    begin: async (...args: unknown[]) => {
      begun.push(args);
      return { kind: 'passkey', options: { challenge: 'challenge' }, challengeId: 'challenge-id' } as never;
    },
    // A checked confirmation whose use changes nothing here (no credential is stored for either account); the real
    // check and use of both kinds: test/spark/spark-confirmation.http.db-spec.ts. Never null: with the feature on, a
    // check that answers null confirms nothing (403 TransactionConfirmationRequired).
    check: async (...args: unknown[]) => {
      checked.push(args);
      return { kind: 'password', walletAccountId: args[0] as string, use: async () => undefined } as never;
    },
  };

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query(`INSERT INTO wallet_account (id, seed_protection) VALUES ($1, 'prf'), ($2, 'password')`, [
      PRF,
      PASSWORD,
    ]);
    api = await asRole(API_ROLE);
    sync = await asRole(SYNC_ROLE);
    await sync.query(
      `INSERT INTO price_quote (asset, currency, price, source_time, synced_at) VALUES ('btc', 'chf', 72514.31, $1, $1)`,
      [new Date(NOW - 5_000)],
    );
  });

  afterAll(async () => {
    await api?.destroy();
    await sync?.destroy();
    await owner?.destroy();
  });

  it('keeps the two accounts apart only by their seed protection', async () => {
    expect(
      await owner.query(`SELECT id, seed_protection FROM wallet_account WHERE id = ANY($1) ORDER BY id`, [
        [PRF, PASSWORD],
      ]),
    ).toEqual([
      { id: PRF, seed_protection: 'prf' },
      { id: PASSWORD, seed_protection: 'password' },
    ]);
  });

  it('answers sends in fiat, the unfinished sends, the wait for a change, the confirmation, the renewal and receives in fiat alike', async () => {
    const service = new SparkService(
      new SparkStore(api),
      featuresWith({ transactionPasskeyConfirmation: true }),
      () => NOW,
      async () => undefined,
      confirmations,
    );
    const answers: Record<string, unknown[]> = {};
    for (const account of [PRF, PASSWORD]) {
      const steps: unknown[] = [];
      const send = await service.createSend(account, {
        destination: VALID_SPARK_ADDRESS,
        amountFiat: { amount: '10.5', currency: 'chf' },
        clientRequestId: REQUEST,
      } as never);
      steps.push(send, await service.sends(account), await service.sends(account, true));
      // The sync service builds the package; the device asks for the confirmation and confirms it.
      await sync.query(
        `UPDATE spark_send_request SET status = 'prepared', package = '{"type":"transfer"}', amount_sat = 14480,
           fee_sat = 3, target = '{"type":"spark"}', payment_id = 'transfer-1', prepared_at = now(),
           expires_at = now() + interval '1 hour', updated_at = now() WHERE id = $1`,
        [(send as { id: string }).id],
      );
      // The long poll of `GET send/:id`: at once for a status the device no longer has, and after a wait of 0.
      const wait = {
        session: '00000000-0000-4000-8000-0000000000e1',
        expiresAt: Date.now() + 60_000,
        signal: new AbortController().signal,
        checkSwitches: () => undefined,
        recheck: async () => undefined,
        checkSend: () => undefined,
        waiting: () => undefined,
        waited: () => undefined,
      };
      steps.push(
        await service.awaitSend(account, (send as { id: string }).id, 'requested', 20, wait),
        await service.awaitSend(account, (send as { id: string }).id, 'prepared', 0, wait),
      );
      steps.push(await service.beginConfirmation(account, 'session', null, (send as { id: string }).id));
      steps.push(await service.confirmSend(account, (send as { id: string }).id, 'session', { challengeId: 'c' }));
      steps.push(await service.renewSend(account, (send as { id: string }).id));
      steps.push(
        await service.createReceive(account, { method: 'bolt11', amountFiat: { amount: '5', currency: 'chf' } }),
      );
      answers[account] = steps;
    }
    expect(comparable(answers[PASSWORD])).toEqual(comparable(answers[PRF]));
    // The confirmation was asked for the account itself, with the same target, for both.
    expect(begun.map(([account]) => account)).toEqual([PRF, PASSWORD]);
    expect(comparable(begun[1].slice(1))).toEqual(comparable(begun[0].slice(1)));
    expect(checked.map(([account]) => account)).toEqual([PRF, PASSWORD]);
  });

  it('answers the LNURL lookups alike', async () => {
    // An OpenCryptoPay link by its own switch alone (feature openCryptoPay; the lookup lnurl off).
    const lookups = new LnurlLookupService(new LnurlLookupStore(api), LnurlHostList.forEnvironment('prd', undefined), {
      lnurl: false,
      openCryptoPay: true,
    });
    const answers: Record<string, unknown[]> = {};
    for (const account of [PRF, PASSWORD]) {
      const created = (await lookups.create(account, {
        input: 'https://api.dfx.swiss/v1/lnurlp/pl_1',
        amountSats: 1000,
      })) as {
        id: string;
      };
      answers[account] = [created, await lookups.lookup(account, created.id), await lookups.renew(account, created.id)];
    }
    expect(comparable(answers[PASSWORD])).toEqual(comparable(answers[PRF]));
  });

  it('has no code of these routes that reads the seed protection', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
      });
    const root = join(__dirname, '../../src');
    for (const dir of ['spark', 'lnurl', 'open-crypto-pay', 'destination', 'bitcoin/transaction-confirmations.ts']) {
      const path = join(root, dir);
      for (const file of statSync(path).isDirectory() ? files(path) : [path]) {
        expect([file, /seed_?[pP]rotection/.test(readFileSync(file, 'utf8'))]).toEqual([file, false]);
      }
    }
  });
});
