import { DataSource } from 'typeorm';
import { BitcoinSendStore, NewOutgoing, SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { API_ROLE } from '../../src/database/database-roles';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

// The SQL of the feature `bitcoinSpeedUp` in BitcoinSendStore, as the role of wallet-api: the live version of a
// payment, the version that replaced it, the parent of a child and its outputs.

const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const OTHER = '00000000-0000-4000-8000-0000000000d2';
const REGTEST = 'BitcoinRegtest';
const ADDRESS = 'bcrt1qaddress0';
const txid = (byte: string) => byte.repeat(64);
const input = (byte: string, vout = 0) => ({ txid: txid(byte), vout, value: 1_000, address: ADDRESS });

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe('BitcoinSendStore and the speed-up (Postgres, role wallet_api)', () => {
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
    for (const table of [
      'btc_outgoing_transaction',
      'bitcoin_prepared_payment',
      'btc_utxo',
      'btc_transaction',
      'btc_watched_address',
      'wallet_account',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query('INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)', [ACCOUNT, OTHER]);
  });

  /** A prepared payment (as the owner) with or without a change output; answers its id. */
  async function preparedRow(byte: string, change: boolean): Promise<string> {
    const outputs = [{ address: 'bcrt1qdestination', value: 40_000, kind: 'destination' }];
    if (change) {
      outputs.push({ address: `bcrt1qchange${byte}`, value: 59_000, kind: 'change' });
    }
    const [row] = await owner.query(
      `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
         "amount", "fee", "fee_rate", "expires_at", "submitted_at")
       VALUES ($1, $2, $3, 'p', '[]', $4, 40000, 282, 2, now(), now()) RETURNING "id"`,
      [ACCOUNT, REGTEST, txid(byte), JSON.stringify(outputs)],
    );
    return row.id;
  }

  /** An outbox row (as the owner); `createdAt` orders the versions of a payment. */
  async function row(byte: string, { fee = 282, ...columns }: Record<string, unknown>, inputs = [input('0')]) {
    const names = Object.keys(columns);
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination"${names.map((name) => `, "${name}"`).join('')})
       VALUES ($1, $2, $3, $4, $5, 40000, $6, 'bcrt1qdestination'${names.map((_, index) => `, $${index + 7}`).join('')})`,
      [REGTEST, txid(byte), ACCOUNT, `${byte}${byte}`, JSON.stringify(inputs), fee, ...Object.values(columns)],
    );
  }

  const ago = (seconds: number) => new Date(Date.now() - seconds * 1_000);
  const lock = (byte: string) => store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.lockOutgoing(txid(byte), ACCOUNT));
  const rowsOf = async () =>
    new Map(
      (await store.outgoingOfAccount(ACCOUNT, REGTEST, 7 * 24 * 3_600_000, 50, null)).map((entry) => [
        entry.txid,
        entry,
      ]),
    );

  it('reads a payment with its live speed-up, the version that replaced it, and a speed-up as such', async () => {
    const paymentPrepare = await preparedRow('a', false);
    const speedUpPrepare = await preparedRow('1', true);
    await row('a', { status: 'broadcast', prepare_id: paymentPrepare, created_at: ago(300) });
    // The live speed-up spends the payment's input and one more coin; a newer one the node refused is not live.
    await row(
      '1',
      {
        status: 'broadcast',
        prepare_id: speedUpPrepare,
        replaces_txid: txid('a'),
        replacement_kind: 'speedUp',
        fee: 900,
        created_at: ago(200),
      },
      [input('0'), input('5')],
    );
    await row('2', { status: 'rejected', replaces_txid: txid('a'), replacement_kind: 'speedUp', created_at: ago(100) });

    expect(await lock('a')).toMatchObject({
      txid: txid('a'),
      status: 'broadcast',
      rawHex: '11',
      inputs: [input('0'), input('5')],
      fee: '900',
      replacesTxid: null,
      replacementKind: null,
      prepareId: paymentPrepare,
      paymentRawHex: 'aa',
      currentTxid: txid('1'),
      currentStatus: 'broadcast',
      // A speed-up is no cancellation, and its change address is the live version's.
      cancelStatus: null,
      changeAddress: 'bcrt1qchange1',
      hasDescendant: false,
    });
    expect(await lock('1')).toMatchObject({ replacesTxid: txid('a'), replacementKind: 'speedUp' });

    let rows = await rowsOf();
    expect(rows.get(txid('a'))).toMatchObject({
      replacementKind: null,
      currentTxid: txid('1'),
      currentStatus: 'broadcast',
      currentHasChange: true,
      replacedByTxid: null,
      replacedByKind: null,
      // Only a broadcast payment carries its signed transaction, to read whether it signals BIP 125.
      signalHex: 'aa',
      parentTxid: null,
    });
    expect(rows.get(txid('1'))).toMatchObject({ replacementKind: 'speedUp', signalHex: null, currentTxid: txid('1') });

    // A payment that spends an output of the live speed-up is a descendant of the payment.
    await row('d', { status: 'queued', created_at: ago(50) }, [input('1', 1)]);
    expect(await lock('a')).toMatchObject({ hasDescendant: true });
    await owner.query(`DELETE FROM "btc_outgoing_transaction" WHERE "txid" = $1`, [txid('d')]);

    // The speed-up is in a block: the payment was replaced by it.
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'confirmed' WHERE "txid" = $1`, [txid('1')]);
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'replaced' WHERE "txid" = $1`, [txid('a')]);
    rows = await rowsOf();
    expect(rows.get(txid('a'))).toMatchObject({
      currentStatus: 'confirmed',
      replacedByTxid: txid('1'),
      replacedByKind: 'speedUp',
      signalHex: null,
    });
    // A version is replaced only by a newer one: the refused newer speed-up names nothing older.
    expect(rows.get(txid('2'))).toMatchObject({ replacedByTxid: null });

    // A cancellation queued after the speed-up and in a block replaces the speed-up as well.
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast' WHERE "txid" = $1`, [txid('1')]);
    await row('c', { status: 'confirmed', replaces_txid: txid('a'), created_at: ago(10) });
    rows = await rowsOf();
    expect(rows.get(txid('1'))).toMatchObject({ replacedByTxid: txid('c'), replacedByKind: 'cancel' });
    // A replacement written without a kind (an earlier image) reads as a cancellation.
    expect(rows.get(txid('c'))).toMatchObject({ replacementKind: 'cancel' });
    expect(rows.get(txid('a'))).toMatchObject({ cancelTxid: txid('c'), cancelStatus: 'confirmed' });
    // Without change in the live version.
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected' WHERE "txid" = $1`, [txid('1')]);
    expect((await rowsOf()).get(txid('a'))).toMatchObject({ currentTxid: txid('a'), currentHasChange: false });
  });

  it('keeps the kind and the parent of a prepared payment and copies them into the outbox', async () => {
    const queued = async (byte: string, extra: Record<string, string>) =>
      store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
        const record = await tx.insertPrepared({
          walletAccountId: ACCOUNT,
          blockchain: REGTEST,
          txid: txid(byte),
          psbt: 'p',
          inputs: [input(byte)],
          outputs: [{ address: ADDRESS, value: 600, kind: 'destination' }],
          amount: 600,
          fee: 400,
          feeRate: 4,
          ttlMs: 60_000,
          ...extra,
        });
        const locked = await tx.lockPrepared(record.id, ACCOUNT);
        const outgoing: NewOutgoing = {
          blockchain: REGTEST,
          txid: txid(byte),
          prepareId: record.id,
          walletAccountId: ACCOUNT,
          rawHex: '0200',
          inputs: [input(byte)],
          amount: 600,
          fee: 400,
          destination: ADDRESS,
        };
        await tx.queue(outgoing);
        return locked;
      });
    expect(await queued('e', { replacesTxid: txid('a'), replacementKind: 'speedUp' })).toMatchObject({
      replacesTxid: txid('a'),
      replacementKind: 'speedUp',
      parentTxid: null,
    });
    expect(await queued('f', { replacesTxid: txid('a') })).toMatchObject({ replacementKind: 'cancel' });
    expect(await queued('7', { parentTxid: txid('9') })).toMatchObject({
      replacementKind: null,
      parentTxid: txid('9'),
    });
    expect(
      await owner.query(
        `SELECT "txid", "replacement_kind", "parent_txid" FROM "btc_outgoing_transaction" ORDER BY "txid"`,
      ),
    ).toEqual([
      { txid: txid('7'), replacement_kind: null, parent_txid: txid('9') },
      { txid: txid('e'), replacement_kind: 'speedUp', parent_txid: null },
      { txid: txid('f'), replacement_kind: null, parent_txid: null },
    ]);
    expect((await rowsOf()).get(txid('7'))).toMatchObject({ parentTxid: txid('9') });
  });

  it('reads the parent of a child, whether it is a payment of the account, and its outputs at the addresses', async () => {
    const under = <T>(work: (tx: SpendTransaction) => Promise<T>) => store.underSpendLock(REGTEST, ACCOUNT, work);
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "synced_at", "block_height")
       VALUES ($1, $2, 'beef', 141, 'mempool', now(), NULL), ($1, $3, 'cafe', 141, 'confirmed', now(), 100),
         ('BitcoinTestnet4', $4, 'dead', 141, 'mempool', now(), NULL)`,
      [REGTEST, txid('b'), txid('c'), txid('e')],
    );
    expect(await under((tx) => tx.parentTransaction(txid('b')))).toEqual({
      status: 'mempool',
      blockHeight: null,
      rawHex: 'beef',
    });
    expect(await under((tx) => tx.parentTransaction(txid('c')))).toEqual({
      status: 'confirmed',
      blockHeight: 100,
      rawHex: 'cafe',
    });
    expect(await under((tx) => tx.parentTransaction(txid('e')))).toBeUndefined();

    await row('a', { status: 'broadcast' });
    expect(await under((tx) => tx.isOutgoingOf(txid('a'), ACCOUNT))).toBe(true);
    expect(await under((tx) => tx.isOutgoingOf(txid('a'), OTHER))).toBe(false);
    expect(await under((tx) => tx.isOutgoingOf(txid('b'), ACCOUNT))).toBe(false);

    // Outputs 0..5 of the parent at the address, one at another address, one of another blockchain.
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status")
       VALUES ($1, $2, 'synced'), ($1, 'bcrt1qother', 'synced'), ('BitcoinTestnet4', $2, 'synced')`,
      [REGTEST, ADDRESS],
    );
    for (const vout of [0, 1, 2, 3, 4, 5]) {
      await owner.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height",
           "spent_by_txid", "synced_at") VALUES ($1, $2, $3, $4, $5, '0014', NULL, $6, now())`,
        [REGTEST, txid('b'), vout, ADDRESS, 1_000 + vout, vout === 1 ? txid('f') : null],
      );
    }
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height",
         "synced_at") VALUES ($1, $2, 6, 'bcrt1qother', 1, '0014', NULL, now()), ('BitcoinTestnet4', $2, 7, $3, 1,
         '0014', NULL, now())`,
      [REGTEST, txid('b'), ADDRESS],
    );
    const reserve = (expires: string, submitted: string | null, vout: number) =>
      owner.query(
        `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
           "amount", "fee", "fee_rate", "expires_at", "submitted_at")
         VALUES ($1, $2, $3, 'p', $4, '[]', 1, 1, 1, ${expires}, ${submitted})`,
        [OTHER, REGTEST, `${vout}`.repeat(64), JSON.stringify([{ txid: txid('b'), vout, value: 1, address: ADDRESS }])],
      );
    await reserve(`now() + interval '1 minute'`, null, 2); // live: taken
    await reserve(`now() - interval '1 minute'`, null, 3); // expired: free
    await row('8', { status: 'queued' }, [{ txid: txid('b'), vout: 4, value: 1, address: ADDRESS }]); // taken
    await row('6', { status: 'rejected' }, [{ txid: txid('b'), vout: 5, value: 1, address: ADDRESS }]); // free

    expect(await under((tx) => tx.parentOutputs(txid('b'), [ADDRESS]))).toEqual([
      { txid: txid('b'), vout: 0, value: 1_000, address: ADDRESS, taken: false },
      { txid: txid('b'), vout: 1, value: 1_001, address: ADDRESS, taken: true },
      { txid: txid('b'), vout: 2, value: 1_002, address: ADDRESS, taken: true },
      { txid: txid('b'), vout: 3, value: 1_003, address: ADDRESS, taken: false },
      { txid: txid('b'), vout: 4, value: 1_004, address: ADDRESS, taken: true },
      { txid: txid('b'), vout: 5, value: 1_005, address: ADDRESS, taken: false },
    ]);
    expect(await under((tx) => tx.parentOutputs(txid('b'), ['bcrt1qnone']))).toEqual([]);
  });
});
