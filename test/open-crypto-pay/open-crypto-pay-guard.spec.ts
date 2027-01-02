import { SPARK_SEND_STATUSES } from '../../src/migrations/1798200000000-SparkWallet';
import {
  OPEN_CRYPTO_PAY_ADVISORY_LOCK,
  handoverPays,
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

/** The store over a database where a Bitcoin payment (`pays`) or another Spark send (`sent`) of the payment stands. */
function spark(pays: boolean, sent = false) {
  const calls: { sql: string; params: unknown[]; inTransaction: boolean }[] = [];
  const query =
    (inTransaction: boolean) =>
    async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params, inTransaction });
      if (sql.includes('AS "pays"')) {
        return [{ pays: sql.includes('"spark_send_request"') ? sent : pays }];
      }
      return sql.includes('UPDATE') || (sent && sql.includes('INSERT INTO')) ? [{ id: SEND }] : [];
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

  // Two lookups of one payment can hold two invoices: the device could pay both.
  it('signs no second send of the same payment, and does not count the send itself', async () => {
    const { store, calls, writes, locks } = spark(false, true);
    expect(await walletCodeAsync(() => store.signSend(ACCOUNT, SEND, {}, false, OFFER))).toEqual(REFUSED);
    expect(writes()).toEqual([]);
    expect(locks()).toHaveLength(1);
    const asked = calls[calls.length - 1];
    expect(asked.params).toEqual([ACCOUNT, LINK, 'plp_1', SEND]);
    expect(asked.sql).toContain('s."id" IS DISTINCT FROM $4::uuid');
    expect(asked.inTransaction).toBe(true);
  });

  it('creates no second send of the same payment: the insert is taken back', async () => {
    const { store, calls } = spark(false, true);
    expect(await walletCodeAsync(() => store.createSend(ACCOUNT, send(OFFER), 5))).toEqual(REFUSED);
    expect(calls.every(({ inTransaction }) => inTransaction)).toBe(true);
    expect(calls[calls.length - 1].params).toEqual([ACCOUNT, LINK, 'plp_1', SEND]);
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

  // The provider may offer a paid payment again for as long as the merchant's completion status is not reached.
  it('counts a payment that went through without a time limit, whichever way it was paid', async () => {
    for (const [asks, paid] of [
      [handoverPays, 'confirmed'],
      [sparkSendPays, 'completed'],
    ] as const) {
      let sql = '';
      const db = { query: async (text: string) => ((sql = text), [{ pays: true }]) };
      expect(await asks(db, ACCOUNT, { link: LINK, paymentId: 'plp_1' })).toBe(true);
      expect(sql).toContain(`'${paid}'`);
      expect(sql).not.toMatch(/interval|now\(\)|_at"/);
    }
  });

  // A link is paid once, on whatever network: the transaction a provider got on an EVM network stands as Bitcoin's does.
  it('counts a transaction handed to the provider on Bitcoin and on an EVM network by the same rule', async () => {
    const asked: { sql: string; params?: unknown[] }[] = [];
    const db = {
      query: async (sql: string, params?: unknown[]) => {
        asked.push({ sql: sql.replace(/\s+/g, ' '), params });
        return [{ pays: false }];
      },
    };
    expect(await handoverPays(db, ACCOUNT, { link: LINK, paymentId: 'plp_1' })).toBe(false);
    expect(asked).toHaveLength(1);
    expect(asked[0].params).toEqual([ACCOUNT, LINK, 'plp_1']);
    const rule = (outbox: string) =>
      `SELECT 1 FROM "${outbox}" o JOIN "open_crypto_pay_payment" p ON p."id" = o."open_crypto_pay_id" ` +
      `WHERE o."wallet_account_id" = $1::uuid AND o."handover_until" IS NOT NULL ` +
      `AND ((o."status" = 'queued' AND p."link" = $2) ` +
      `OR (o."status" IN ('queued', 'broadcast', 'confirmed') AND p."offer"->>'paymentId' = $3))`;
    expect(asked[0].sql).toContain(rule('btc_outgoing_transaction'));
    expect(asked[0].sql).toContain(rule('evm_outgoing_transaction'));
    // Refused, taken back or reverted: it paid nothing, so it does not stand.
    expect(asked[0].sql).not.toMatch(/'rejected'|'replaced'|'reverted'/);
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
