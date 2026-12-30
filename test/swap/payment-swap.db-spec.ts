import { DataSource } from 'typeorm';
import { outgoingView } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore, NewPrepared } from '../../src/bitcoin/bitcoin-send.store';
import { API_ROLE } from '../../src/database/database-roles';
import { SparkStore } from '../../src/spark/spark.store';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

// README.md "Swap": the swap a payment pays, stored with a prepared Bitcoin payment, copied to its outbox row (and to a
// speed-up of it, not to a cancellation) or stored with a Spark send, and read back, as the role of wallet-api.

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const OTHER = '00000000-0000-4000-8000-0000000000e2';
const REGTEST = 'BitcoinRegtest';
const SWAP = { orderUid: 'Q0000000000000201', targetAssetId: 'Ethereum:ETH', targetAmount: '0.0123' };
const txid = (byte: string) => byte.repeat(64);

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe('the swap of a payment (Postgres, role wallet_api)', () => {
  let owner: DataSource;
  let api: DataSource;
  let store: BitcoinSendStore;
  let spark: SparkStore;

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    store = new BitcoinSendStore(api);
    spark = new SparkStore(api);
  });

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'spark_send_request',
      'btc_outgoing_transaction',
      'bitcoin_prepared_payment',
      'wallet_account',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    // CONTRIBUTING.md "Password accounts are equal to PRF accounts": the swap needs no key, so both get it alike.
    await owner.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'prf'), ($2, 'password')`, [
      ACCOUNT,
      OTHER,
    ]);
  });

  const ACCOUNTS = [
    ['prf', ACCOUNT],
    ['password', OTHER],
  ] as const;

  /** Prepares and queues a payment of `account` under the spend lock, as prepare and submit do. */
  async function pay(byte: string, extra: Partial<NewPrepared> = {}, account: string = ACCOUNT): Promise<void> {
    await store.underSpendLock(REGTEST, account, async (tx) => {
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
    });
  }

  it.each(ACCOUNTS)('keeps the swap with a Bitcoin payment and answers it (%s account)', async (_label, account) => {
    await pay('a', { swap: SWAP }, account);
    await pay('b', {}, account);
    const rows = await store.outgoingOfAccount(account, REGTEST, 7 * 24 * 3_600_000, 50, null);
    const views = new Map(rows.map((row) => [row.txid, outgoingView(row, false, false, true)]));
    expect(views.get(txid('a'))?.swap).toEqual(SWAP);
    expect(views.get(txid('b'))?.swap).toBeNull();
    expect(outgoingView(rows[0])).not.toHaveProperty('swap');
    expect(await store.swapsOfAccount(account, REGTEST, 10)).toEqual(new Map([[txid('a'), SWAP]]));
    expect(await store.salesOfAccount(account, REGTEST, 10)).toEqual(new Map());
  });

  it.each(ACCOUNTS)('gives a speed-up of a swap its swap, a cancellation none (%s account)', async (_label, account) => {
    await pay('a', { swap: SWAP }, account);
    await pay('1', { replacesTxid: txid('a'), replacementKind: 'speedUp' }, account);
    await pay('2', { replacesTxid: txid('a') }, account);
    await pay('b', {}, account);
    await pay('3', { replacesTxid: txid('b'), replacementKind: 'speedUp' }, account);
    expect(await store.swapsOfAccount(account, REGTEST, 10)).toEqual(
      new Map([
        [txid('1'), SWAP],
        [txid('a'), SWAP],
      ]),
    );
  });

  it("answers only the account's own swaps, the newest first up to the limit, and none that is stored broken", async () => {
    await pay('a', { swap: SWAP });
    await pay('b', { swap: { ...SWAP, orderUid: 'Q2' } });
    await pay('c', { swap: SWAP }, OTHER);
    await owner.query(
      `UPDATE "btc_outgoing_transaction" SET "created_at" = now() - interval '1 minute' WHERE "txid" = $1`,
      [txid('a')],
    );
    expect([...(await store.swapsOfAccount(ACCOUNT, REGTEST, 1)).keys()]).toEqual([txid('b')]);
    expect([...(await store.swapsOfAccount(OTHER, REGTEST, 10)).keys()]).toEqual([txid('c')]);
    expect(await store.swapsOfAccount(ACCOUNT, 'Bitcoin', 10)).toEqual(new Map());
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "swap" = '{"orderUid":"Q2"}' WHERE "txid" = $1`, [
      txid('b'),
    ]);
    expect([...(await store.swapsOfAccount(ACCOUNT, REGTEST, 10)).keys()]).toEqual([txid('a')]);
  });

  it.each(ACCOUNTS)('keeps the swap with a Spark send and through its renewal (%s account)', async (_label, account) => {
    const send = { destination: 'spark1x', amountSats: 5, clientRequestId: null, fiat: null };
    const created = await spark.createSend(account, { ...send, dfxSwap: SWAP }, 10);
    expect(created?.row.dfxSwap).toEqual(SWAP);
    const plain = await spark.createSend(account, send, 10);
    expect(plain?.row.dfxSwap).toBeNull();
    const id = created!.row.id;
    await owner.query(
      `UPDATE "spark_send_request" SET "status" = 'prepared', "package" = '{}', "prepared_at" = now(),
         "expires_at" = now() + interval '5 minutes' WHERE "id" = $1`,
      [id],
    );
    expect(await spark.renewSend(account, id, 10)).toBe(true);
    expect(await spark.send(account, id)).toMatchObject({ status: 'requested', dfxSwap: SWAP });
  });

  it('knows the assets of the registry only', async () => {
    const [{ id }] = await owner.query(`SELECT "id" FROM "wallet_asset" ORDER BY "id" LIMIT 1`);
    for (const each of [store, spark]) {
      expect(await each.isAsset(id)).toBe(true);
      expect(await each.isAsset('Ethereum:NONE')).toBe(false);
    }
  });
});
