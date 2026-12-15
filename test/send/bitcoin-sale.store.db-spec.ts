import { DataSource } from 'typeorm';
import { outgoingView } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore, NewPrepared } from '../../src/bitcoin/bitcoin-send.store';
import { API_ROLE } from '../../src/database/database-roles';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

// README.md "Sales": the sale a payment pays, stored with its prepared payment, copied to its outbox row (and to a
// speed-up of it, not to a cancellation), and read back for the account answer, as the role of wallet-api.

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const OTHER = '00000000-0000-4000-8000-0000000000e2';
const REGTEST = 'BitcoinRegtest';
const SALE = { currency: 'EUR', amount: '10.53', payoutAccount: 'CH…2957' };
const txid = (byte: string) => byte.repeat(64);

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe('BitcoinSendStore and the sale of a payment (Postgres, role wallet_api)', () => {
  let owner: DataSource;
  let api: DataSource;
  let store: BitcoinSendStore;

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    store = new BitcoinSendStore(api);
  });

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of ['btc_outgoing_transaction', 'bitcoin_prepared_payment', 'wallet_account']) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    // CONTRIBUTING.md "Password accounts are equal to PRF accounts": the sale needs no key, so a PRF account and a
    // password account get it alike; ACCOUNT is the one, OTHER the other, and the tests below run for both.
    await owner.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'prf'), ($2, 'password')`, [
      ACCOUNT,
      OTHER,
    ]);
  });

  const ACCOUNTS = [
    ['prf', ACCOUNT],
    ['password', OTHER],
  ] as const;

  /** Prepares and queues a payment of `account` under the spend lock, as prepare and submit do; answers its prepare. */
  async function pay(byte: string, extra: Partial<NewPrepared> = {}, account = ACCOUNT): Promise<string> {
    return store.underSpendLock(REGTEST, account, async (tx) => {
      const record = await tx.insertPrepared({
        walletAccountId: account,
        blockchain: REGTEST,
        txid: txid(byte),
        psbt: 'p',
        inputs: [],
        outputs: [{ address: 'bcrt1qdfxdeposit', value: 26_000, kind: 'destination' }],
        amount: 26_000,
        fee: 43,
        feeRate: 1,
        ttlMs: 60_000,
        ...extra,
      });
      await tx.queue({
        blockchain: REGTEST,
        txid: txid(byte),
        prepareId: record.id,
        walletAccountId: account,
        rawHex: `${byte}${byte}`,
        inputs: [],
        amount: 26_000,
        fee: 43,
        destination: 'bcrt1qdfxdeposit',
      });
      return record.id;
    });
  }

  const storedSales = async () =>
    owner.query(
      `SELECT p."txid", p."sale" AS "prepared", o."sale" AS "outgoing" FROM "bitcoin_prepared_payment" p
       JOIN "btc_outgoing_transaction" o ON o."prepare_id" = p."id" ORDER BY p."created_at", p."txid"`,
    );

  it.each(ACCOUNTS)(
    'keeps the sale with the payment and answers it (%s account); an ordinary payment has none',
    async (_, account) => {
      await pay('a', { sale: SALE }, account);
      await pay('b', {}, account);
      expect(await storedSales()).toEqual([
        { txid: txid('a'), prepared: SALE, outgoing: SALE },
        { txid: txid('b'), prepared: null, outgoing: null },
      ]);
      const rows = await store.outgoingOfAccount(account, REGTEST, 7 * 24 * 3_600_000, 50, null);
      const views = new Map(rows.map((row) => [row.txid, outgoingView(row)]));
      expect(views.get(txid('a'))?.sale).toEqual(SALE);
      expect(views.get(txid('b'))?.sale).toBeNull();
      expect(await store.salesOfAccount(account, REGTEST, 10)).toEqual(new Map([[txid('a'), SALE]]));
    },
  );

  it.each(ACCOUNTS)('gives a speed-up of a sale its sale, a cancellation none (%s account)', async (_, account) => {
    await pay('a', { sale: SALE }, account);
    await pay('1', { replacesTxid: txid('a'), replacementKind: 'speedUp' }, account);
    await pay('2', { replacesTxid: txid('a') }, account);
    // A speed-up of an ordinary payment stays ordinary.
    await pay('b', {}, account);
    await pay('3', { replacesTxid: txid('b'), replacementKind: 'speedUp' }, account);
    const sales = new Map(
      (await storedSales()).map((row: { txid: string; outgoing: unknown }) => [row.txid, row.outgoing]),
    );
    expect(sales.get(txid('1'))).toEqual(SALE);
    expect(sales.get(txid('2'))).toBeNull();
    expect(sales.get(txid('3'))).toBeNull();
  });

  it("answers the sale on the account's outgoing rows and by txid, only the account's own", async () => {
    await pay('a', { sale: SALE });
    await pay('b');
    await pay('c', { sale: { ...SALE, payoutAccount: null } }, OTHER);
    const rows = await store.outgoingOfAccount(ACCOUNT, REGTEST, 7 * 24 * 3_600_000, 50, null);
    const views = new Map(rows.map((row) => [row.txid, outgoingView(row)]));
    expect(views.get(txid('a'))?.sale).toEqual(SALE);
    expect(views.get(txid('b'))?.sale).toBeNull();
    expect(await store.salesOfAccount(ACCOUNT, REGTEST, 10)).toEqual(new Map([[txid('a'), SALE]]));
    expect(await store.salesOfAccount(OTHER, REGTEST, 10)).toEqual(
      new Map([[txid('c'), { ...SALE, payoutAccount: null }]]),
    );
    expect(await store.salesOfAccount(ACCOUNT, 'Bitcoin', 10)).toEqual(new Map());
  });

  it('reads the newest sales up to the limit and leaves out a sale stored broken', async () => {
    await pay('a', { sale: SALE });
    await pay('b', { sale: { ...SALE, amount: '20' } });
    await owner.query(
      `UPDATE "btc_outgoing_transaction" SET "created_at" = now() - interval '1 minute' WHERE "txid" = $1`,
      [txid('a')],
    );
    expect([...(await store.salesOfAccount(ACCOUNT, REGTEST, 1)).keys()]).toEqual([txid('b')]);
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "sale" = '{"currency":"EUR"}' WHERE "txid" = $1`, [
      txid('b'),
    ]);
    expect(await store.salesOfAccount(ACCOUNT, REGTEST, 10)).toEqual(new Map([[txid('a'), SALE]]));
  });
});
