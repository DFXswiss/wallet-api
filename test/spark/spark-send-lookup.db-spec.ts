import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { LnurlLookupStore } from '../../src/lnurl/lnurl-lookup.store';
import {
  SPARK_SEND_LOOKUP_CHECK,
  SPARK_SEND_LOOKUP_COLUMNS,
  SparkSendLookup1799410000000,
} from '../../src/migrations/1799410000000-SparkSendLookup';
import { SparkStore } from '../../src/spark/spark.store';
import { LINK, dfxInvoice } from '../lnurl/lnurl.fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const OFFER = { kind: 'openCryptoPay', link: LINK, metadata: '[["text/plain","Shop - CHF 1"]]' };

async function asRoleSource(role: string): Promise<DataSource> {
  const source = new DataSource({ type: 'postgres', url: testDatabaseUrl(), extra: { max: 1 } });
  await source.initialize();
  await source.query(`SET ROLE "${role}"`);
  return source;
}

async function tryAs(source: DataSource, role: string | null, sql: string): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.startTransaction();
  try {
    if (role) {
      await runner.query(`SET LOCAL ROLE "${role}"`);
    }
    await runner.query(sql);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

describe('the lookup of a Spark send (migration SparkSendLookup)', () => {
  let owner: DataSource;
  let api: DataSource;
  let store: SparkStore;

  beforeAll(async () => {
    owner = await freshSchema();
    for (const account of [ACCOUNT, OTHER]) {
      await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
    }
    api = await asRoleSource(API_ROLE);
    store = new SparkStore(api);
  });

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query('DELETE FROM spark_send_request');
    await owner.query('DELETE FROM lnurl_lookup');
  });

  it('lets the endpoints insert the lookup and its offer once, and nobody change them', async () => {
    const [{ id }] = await owner.query(
      `INSERT INTO spark_send_request (wallet_account_id, destination, lnurl_lookup_id, lnurl_offer)
       VALUES ($1, 'lnbc1x', gen_random_uuid(), '{}') RETURNING id`,
      [ACCOUNT],
    );
    const checks: [string | null, string, string][] = [
      [
        API_ROLE,
        `INSERT INTO spark_send_request (wallet_account_id, destination, ${SPARK_SEND_LOOKUP_COLUMNS.join(', ')}) VALUES ('${ACCOUNT}', 'lnbc1y', gen_random_uuid(), '{}')`,
        'ok',
      ],
      [API_ROLE, `UPDATE spark_send_request SET lnurl_offer = '{"evil":1}' WHERE id = '${id}'`, 'permission denied'],
      [
        API_ROLE,
        `UPDATE spark_send_request SET lnurl_lookup_id = gen_random_uuid() WHERE id = '${id}'`,
        'permission denied',
      ],
      [SYNC_ROLE, `UPDATE spark_send_request SET lnurl_offer = '{"evil":1}' WHERE id = '${id}'`, 'permission denied'],
      [
        SYNC_ROLE,
        `UPDATE spark_send_request SET lnurl_lookup_id = gen_random_uuid() WHERE id = '${id}'`,
        'permission denied',
      ],
      [
        null,
        `INSERT INTO spark_send_request (wallet_account_id, destination, lnurl_lookup_id) VALUES ('${ACCOUNT}', 'lnbc1z', gen_random_uuid())`,
        SPARK_SEND_LOOKUP_CHECK,
      ],
      [
        null,
        `INSERT INTO spark_send_request (wallet_account_id, destination, lnurl_offer) VALUES ('${ACCOUNT}', 'lnbc1z', '{}')`,
        SPARK_SEND_LOOKUP_CHECK,
      ],
    ];
    for (const [role, sql, expected] of checks) {
      expect({ sql, result: await tryAs(owner, role, sql) }).toEqual({
        sql,
        result: expected === 'ok' ? 'ok' : expect.stringContaining(expected),
      });
    }
  });

  it('stores a send with its lookup and offer, answers them, and keeps them through a renewal', async () => {
    const lookupId = '00000000-0000-4000-8000-0000000000c9';
    const destination = dfxInvoice();
    const created = await store.createSend(
      ACCOUNT,
      { destination, amountSats: null, clientRequestId: null, fiat: null, lnurl: { lookupId, offer: OFFER as never } },
      10,
    );
    expect(created?.row.lnurl).toEqual({ lookupId, offer: OFFER });
    const plain = await store.createSend(
      ACCOUNT,
      { destination: 'spark1plain', amountSats: 5, clientRequestId: null, fiat: null },
      10,
    );
    expect(plain?.row.lnurl).toBeNull();
    const id = created!.row.id;
    await owner.query(
      `UPDATE spark_send_request SET status = 'prepared', package = '{}', prepared_at = now(),
         expires_at = now() + interval '5 minutes' WHERE id = $1`,
      [id],
    );
    expect(await store.renewSend(ACCOUNT, id, 10)).toBe(true);
    expect(await store.send(ACCOUNT, id)).toMatchObject({
      status: 'requested',
      package: null,
      lnurl: { lookupId, offer: OFFER },
    });
  });

  it('stores a send with the swap through DFX it pays (README.md, "Swap"), and knows the assets of the registry only', async () => {
    const dfxSwap = { orderUid: 'Q0000000000000201', targetAssetId: 'Bitcoin:BTC', targetAmount: '0.0001' };
    const send = { destination: 'spark1plain', amountSats: 5, clientRequestId: null, fiat: null };
    const paid = await store.createSend(ACCOUNT, { ...send, dfxSwap }, 10);
    expect((await store.send(ACCOUNT, paid!.row.id))?.dfxSwap).toEqual(dfxSwap);
    expect((await store.createSend(ACCOUNT, send, 10))?.row.dfxSwap).toBeNull();
    expect(await store.isAsset('Bitcoin:BTC')).toBe(true);
    expect(await store.isAsset('Bitcoin:NONE')).toBe(false);
  });

  it('reads the LNURL lookup of the account only', async () => {
    const lookups = new LnurlLookupStore(api);
    const lookup = await lookups.create(
      ACCOUNT,
      { kind: 'lnurlPay', target: LINK, address: null, amountSats: null, seenAmountSats: null },
      5,
    );
    expect(await store.lnurlLookup(ACCOUNT, lookup!.id)).toMatchObject({
      id: lookup!.id,
      status: 'pending',
      target: LINK,
    });
    expect(await store.lnurlLookup(OTHER, lookup!.id)).toBeUndefined();
  });

  it('migrates down and up again', async () => {
    const runner = owner.createQueryRunner();
    const columns = async () =>
      (
        await owner.query(
          `SELECT column_name FROM information_schema.columns
           WHERE table_name = 'spark_send_request' AND column_name LIKE 'lnurl%' ORDER BY column_name`,
        )
      ).map((row: { column_name: string }) => row.column_name);
    try {
      await new SparkSendLookup1799410000000().down(runner);
      expect(await columns()).toEqual([]);
      await new SparkSendLookup1799410000000().up(runner);
      expect(await columns()).toEqual(['lnurl_lookup_id', 'lnurl_offer']);
    } finally {
      await runner.release();
    }
  });
});
