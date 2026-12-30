import { SPARK_SEND_STATUSES } from '../../src/migrations/1798200000000-SparkWallet';
import {
  OPEN_CRYPTO_PAY_ADVISORY_LOCK,
  lookupPaymentKey,
  sparkSendOutcomeSql,
  sparkSendPays,
} from '../../src/open-crypto-pay/open-crypto-pay-guard';
import { NewSend, SparkDb, SparkStore } from '../../src/spark/spark.store';
import { walletCodeAsync } from '../bitcoin-fixtures';
import { ACCOUNT } from '../bitcoin-service.fixtures';
import { LINK } from '../lnurl/lnurl.fixtures';

// A Lightning payment of an OpenCryptoPay link asks, under the lock its Bitcoin payment takes, whether that one stands.

const SEND = '00000000-0000-4000-8000-00000000d00c';
const OFFER = { kind: 'openCryptoPay', link: LINK, quote: { id: 'plq_1', paymentId: 'plp_1' } } as never;
const PLAIN = { kind: 'lnurlPay', link: LINK } as never;
const REFUSED = { status: 409, code: 'OpenCryptoPayUnresolved' };

function spark(pays: boolean) {
  const calls: { sql: string; params: unknown[]; inTransaction: boolean }[] = [];
  const query =
    (inTransaction: boolean) =>
    async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params, inTransaction });
      return sql.includes('AS "pays"') ? [{ pays }] : sql.includes('UPDATE') ? [{ id: SEND }] : [];
    };
  const db: SparkDb = { query: query(false), transaction: (work) => work({ query: query(true) }) };
  const locks = () => calls.filter(({ params }) => params[0] === OPEN_CRYPTO_PAY_ADVISORY_LOCK);
  const writes = () => calls.filter(({ sql }) => /INSERT INTO|UPDATE "/.test(sql));
  return { store: new SparkStore(db), calls, locks, writes };
}

const send = (offer: never): NewSend => ({
  destination: 'lnbc1',
  amountSats: 1000,
  clientRequestId: null,
  fiat: null,
  lnurl: { lookupId: SEND, offer },
});

describe('the guard of a Lightning payment against its Bitcoin payment', () => {
  it('names a payment by its link and the payment of the provider, else by the quote', () => {
    expect(lookupPaymentKey(OFFER)).toEqual({ link: LINK, paymentId: 'plp_1' });
    expect(lookupPaymentKey({ kind: 'openCryptoPay', link: LINK, quote: { id: 'plq_1' } })).toEqual({
      link: LINK,
      paymentId: 'plq_1',
    });
    expect(lookupPaymentKey(PLAIN)).toBeNull();
    expect(lookupPaymentKey({ kind: 'openCryptoPay', link: LINK })).toBeNull();
  });

  it('refuses to create and to sign a send while the Bitcoin payment stands, and writes nothing', async () => {
    const { store, writes, locks } = spark(true);
    expect(await walletCodeAsync(() => store.createSend(ACCOUNT, send(OFFER), 5))).toEqual(REFUSED);
    expect(await walletCodeAsync(() => store.signSend(ACCOUNT, SEND, {}, false, OFFER))).toEqual(REFUSED);
    expect(writes()).toEqual([]);
    expect(locks()).toHaveLength(2);
  });

  it('stores the signature in the transaction that asked, after the lock', async () => {
    const { store, calls, writes } = spark(false);
    expect(await store.signSend(ACCOUNT, SEND, {}, false, OFFER)).toBe(true);
    expect(calls.every(({ inTransaction }) => inTransaction)).toBe(true);
    expect(calls[0].params).toEqual([OPEN_CRYPTO_PAY_ADVISORY_LOCK, ACCOUNT]);
    expect(calls[calls.length - 1]).toBe(writes()[0]);
  });

  it('reads every status a Spark send can have, a published one from its stored payment', async () => {
    const known = /"outcome" IN \(([^)]*)\)/g;
    let sql = '';
    await sparkSendPays({ query: async (text) => ((sql = text), [{ pays: true }]) }, ACCOUNT, {
      link: LINK,
      paymentId: 'plp_1',
    });
    const named = [...sql.matchAll(known)].flatMap(([, list]) => list.split(', ').map((status) => status.slice(1, -1)));
    // `completed` is the status of a payment, every other one that of a send.
    expect(named.filter((status) => status !== 'completed' && !SPARK_SEND_STATUSES.includes(status as never))).toEqual(
      [],
    );
    expect(SPARK_SEND_STATUSES).not.toContain('completed');
    expect(sparkSendOutcomeSql('s', 'p')).toBe(
      `CASE WHEN s."status" <> 'published' THEN s."status" ` +
        `WHEN p."status" IN ('completed', 'failed') THEN p."status" ELSE 'unknown' END`,
    );
  });

  it('asks nothing for any other send', async () => {
    const { store, calls, locks } = spark(true);
    await store.createSend(ACCOUNT, send(PLAIN), 5);
    await store.createSend(ACCOUNT, { ...send(PLAIN), lnurl: null }, 5);
    expect(await store.signSend(ACCOUNT, SEND, {}, false, PLAIN)).toBe(true);
    expect(await store.signSend(ACCOUNT, SEND, {})).toBe(true);
    expect(locks()).toEqual([]);
    expect(calls.filter(({ sql }) => sql.includes('AS "pays"'))).toEqual([]);
  });
});
