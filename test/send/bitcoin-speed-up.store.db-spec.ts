import { DataSource } from 'typeorm';
import { MAX_PAYMENT_VERSIONS } from '../../src/bitcoin/bitcoin-limits';
import { outgoingView } from '../../src/bitcoin/bitcoin-send.service';
import {
  BitcoinSendStore,
  CancelCandidate,
  NewOutgoing,
  OutgoingRow,
  OutgoingStatus,
  SpendTransaction,
} from '../../src/bitcoin/bitcoin-send.store';
import { errorCode, speedUpRefusal } from '../../src/bitcoin/bitcoin-speed-up';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../../src/bitcoin/psbt-builder';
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
      preparedDescendant: false,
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
    // The speed-up refused: the payment is its own live version again.
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected' WHERE "txid" = $1`, [txid('1')]);
    expect((await rowsOf()).get(txid('a'))).toMatchObject({ currentTxid: txid('a') });
  });

  it('reads the payment of a version for the early count of a cancellation', async () => {
    await row('a', { status: 'broadcast', created_at: ago(300) });
    await row('1', {
      status: 'broadcast',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: ago(200),
    });
    await row('c', { status: 'rejected', replaces_txid: txid('a'), created_at: ago(100) });
    const of = (byte: string, account = ACCOUNT, blockchain = REGTEST) =>
      store.paymentOfVersion(blockchain, txid(byte), account);
    // A speed-up names its payment; the payment, a cancellation and an unknown txid name themselves.
    expect(await of('1')).toBe(txid('a'));
    expect(await of('a')).toBe(txid('a'));
    expect(await of('c')).toBe(txid('c'));
    expect(await of('9')).toBe(txid('9'));
    // Only the account's own row of the blockchain, never a DFX Ultra row.
    expect(await of('1', OTHER)).toBe(txid('1'));
    expect(await of('1', ACCOUNT, 'BitcoinTestnet4')).toBe(txid('1'));
    await owner.query(
      `UPDATE "btc_outgoing_transaction" SET "multisig_descriptor_id" = gen_random_uuid() WHERE "txid" = $1`,
      [txid('1')],
    );
    expect(await of('1')).toBe(txid('1'));
  });

  it('reads the speed-ups of a payment that were versions of it, oldest first', async () => {
    await row('a', { status: 'broadcast', created_at: ago(300) });
    await row('1', { status: 'replaced', replaces_txid: txid('a'), replacement_kind: 'speedUp', created_at: ago(250) });
    await row('2', { status: 'rejected', replaces_txid: txid('a'), replacement_kind: 'speedUp', created_at: ago(200) });
    await row('3', { status: 'failed', replaces_txid: txid('a'), replacement_kind: 'speedUp', created_at: ago(150) });
    await row('4', {
      status: 'broadcast',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: ago(100),
    });
    await row('c', { status: 'broadcast', replaces_txid: txid('a'), created_at: ago(90) });
    await row('5', { status: 'confirmed', replaces_txid: txid('a'), replacement_kind: 'speedUp', created_at: ago(80) });
    await row('6', { status: 'queued', replaces_txid: txid('a'), replacement_kind: 'speedUp', created_at: ago(70) });
    // Another account's speed-up of the same txid, and a speed-up of another payment.
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "status", "replaces_txid", "replacement_kind", "created_at")
       VALUES ($1, $2, $3, '77', '[]', 1, 1, 'bcrt1qdestination', 'broadcast', $4, 'speedUp', $5),
         ($1, $6, $7, '88', '[]', 1, 1, 'bcrt1qdestination', 'broadcast', $8, 'speedUp', $5)`,
      [REGTEST, txid('7'), OTHER, txid('a'), ago(60), txid('8'), ACCOUNT, txid('b')],
    );
    const read = (account: string, limit = 25, blockchain = REGTEST) =>
      store.underSpendLock(blockchain, account, (tx) => tx.paymentSpeedUps(txid('a'), account, limit));
    expect(await read(ACCOUNT)).toEqual([
      { txid: txid('1'), rawHex: '11' },
      { txid: txid('4'), rawHex: '44' },
      { txid: txid('5'), rawHex: '55' },
      { txid: txid('6'), rawHex: '66' },
    ]);
    expect(await read(ACCOUNT, 2)).toEqual([
      { txid: txid('1'), rawHex: '11' },
      { txid: txid('4'), rawHex: '44' },
    ]);
    expect(await read(OTHER)).toEqual([{ txid: txid('7'), rawHex: '77' }]);
    expect(await read(ACCOUNT, 25, 'BitcoinTestnet4')).toEqual([]);
    // The account view counts the same versions: the payment and its four speed-ups.
    const count = async () => (await rowsOf()).get(txid('a'))?.versionCount;
    expect(await count()).toBe(5);
    expect((await rowsOf()).get(txid('4'))?.versionCount).toBeNull();

    // The first speed-up stored again later (the same transaction queued again): one version, at its first place, with
    // the newest row's transaction; the limit counts versions.
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "status", "replaces_txid", "replacement_kind", "created_at")
       VALUES ($1, $2, $3, '1111', '[]', 1, 1, 'bcrt1qdestination', 'broadcast', $4, 'speedUp', $5)`,
      [REGTEST, txid('1'), ACCOUNT, txid('a'), ago(10)],
    );
    expect(await read(ACCOUNT, 2)).toEqual([
      { txid: txid('1'), rawHex: '1111' },
      { txid: txid('4'), rawHex: '44' },
    ]);
    expect(await count()).toBe(5);

    // Up to the limit: MAX_PAYMENT_VERSIONS versions, then one more, which the route would refuse to build on.
    for (let index = 0; index < MAX_PAYMENT_VERSIONS - 5; index++) {
      await owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
           "fee", "destination", "status", "replaces_txid", "replacement_kind", "created_at")
         VALUES ($1, $2, $3, '00', '[]', 1, 1, 'bcrt1qdestination', 'replaced', $4, 'speedUp', $5)`,
        [REGTEST, index.toString(16).padStart(64, 'e'), ACCOUNT, txid('a'), ago(5)],
      );
    }
    expect(await count()).toBe(MAX_PAYMENT_VERSIONS);
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "status", "replaces_txid", "replacement_kind", "created_at")
       VALUES ($1, $2, $3, '00', '[]', 1, 1, 'bcrt1qdestination', 'replaced', $4, 'speedUp', $5)`,
      [REGTEST, 'd'.repeat(63) + 'e', ACCOUNT, txid('a'), ago(4)],
    );
    expect(await count()).toBe(MAX_PAYMENT_VERSIONS + 1);
    expect(await read(ACCOUNT, MAX_PAYMENT_VERSIONS)).toHaveLength(MAX_PAYMENT_VERSIONS);
  });

  /** A prepared payment of `account` (as the owner) that spends `inputs`; live unless `expires` says otherwise. */
  async function prepareOn(
    inputs: { txid: string; vout: number }[],
    { account = ACCOUNT, expires = `now() + interval '1 minute'`, submitted = 'NULL', byte = 'f' } = {},
  ) {
    await owner.query(
      `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
         "amount", "fee", "fee_rate", "expires_at", "submitted_at")
       VALUES ($1, $2, $3, 'p', $4, '[]', 1, 1, 1, ${expires}, ${submitted})`,
      [
        account,
        REGTEST,
        txid(byte),
        JSON.stringify(inputs.map((each) => ({ ...each, value: 1_000, address: ADDRESS }))),
      ],
    );
  }

  it('counts a live prepared payment of the account on an output of a version of the payment as its descendant', async () => {
    await row('a', { status: 'broadcast', created_at: ago(300) });
    await row('1', {
      status: 'broadcast',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: ago(200),
    });
    await row('2', { status: 'rejected', replaces_txid: txid('a'), replacement_kind: 'speedUp', created_at: ago(100) });
    const descendant = async () => ({
      locked: (await lock('a'))?.preparedDescendant,
      view: (await rowsOf()).get(txid('a'))?.preparedDescendant,
    });
    expect(await descendant()).toEqual({ locked: false, view: false });

    // Expired, submitted, of another account, or on the payment's input (as a replacement spends it): no descendant.
    await prepareOn([{ txid: txid('a'), vout: 1 }], { expires: `now() - interval '1 second'` });
    await prepareOn([{ txid: txid('a'), vout: 1 }], { submitted: 'now()', byte: 'e' });
    await prepareOn([{ txid: txid('a'), vout: 1 }], { account: OTHER, byte: 'd' });
    await prepareOn([input('0')], { byte: 'c' });
    expect(await descendant()).toEqual({ locked: false, view: false });

    // On the change of the payment, of its live speed-up, or of a version the node refused: a descendant.
    for (const version of ['a', '1', '2']) {
      await owner.query(`DELETE FROM "bitcoin_prepared_payment" WHERE "txid" = $1`, [txid('b')]);
      await prepareOn([{ txid: txid(version), vout: 1 }], { byte: 'b' });
      expect(await descendant()).toEqual({ locked: true, view: true });
    }
    // The view reads it for a broadcast payment only; the route reads it for every row.
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'queued' WHERE "txid" = $1`, [txid('a')]);
    expect(await descendant()).toEqual({ locked: true, view: false });
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast' WHERE "txid" = $1`, [txid('a')]);
    expect((await rowsOf()).get(txid('1'))?.preparedDescendant).toBe(false);
  });

  it('leaves out the outputs of an out-of-date version of a payment, and never those of the live version', async () => {
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status") VALUES ($1, $2, 'synced')`,
      [REGTEST, ADDRESS],
    );
    const utxo = (byte: string, blockHeight: number | null = null) =>
      owner.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
         VALUES ($1, $2, 1, $3, 5000, '0014', $4, now())`,
        [REGTEST, txid(byte), ADDRESS, blockHeight],
      );
    const read = async () => {
      const spendable = await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.spendableOutputs([ADDRESS], true, 50));
      const stale = await store.underSpendLock(REGTEST, ACCOUNT, (tx) =>
        tx.staleInputs(['a', 'b', '1', '2', '3', 'c', 'e', '7'].map(txid)),
      );
      return {
        spendable: spendable.map((output) => output.txid[0]).sort(),
        stale: stale.map((each) => each[0]),
      };
    };
    // The payment a, its speed-ups 1 (out) and 2 (newer, refused); the payment b with a queued cancellation c; e
    // replaced; 7 an incoming transaction.
    await row('a', { status: 'broadcast', created_at: ago(300) });
    await row('1', {
      status: 'broadcast',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: ago(200),
    });
    await row('2', { status: 'rejected', replaces_txid: txid('a'), replacement_kind: 'speedUp', created_at: ago(100) });
    await row('b', { status: 'broadcast', created_at: ago(300) });
    await row('c', { status: 'queued', replaces_txid: txid('b'), created_at: ago(50) });
    await row('e', { status: 'replaced', created_at: ago(300) });
    for (const byte of ['a', '1', '2', 'b', 'c', 'e', '7']) {
      await utxo(byte);
    }
    expect(await read()).toEqual({ spendable: ['1', '2', '7', 'c'], stale: ['a', 'b', 'e'] });

    // A newer speed-up 3 is out: 1 and the refused 2 are out of date as well; the older a stays so.
    await row('3', { status: 'broadcast', replaces_txid: txid('a'), replacement_kind: 'speedUp', created_at: ago(20) });
    await utxo('3');
    expect(await read()).toEqual({ spendable: ['3', '7', 'c'], stale: ['1', '2', 'a', 'b', 'e'] });

    // A row of another account is no version of the account's payment.
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "wallet_account_id" = $1 WHERE "txid" = $2`, [
      OTHER,
      txid('c'),
    ]);
    expect((await read()).stale).toEqual(['1', '2', 'a', 'e']);

    // A version in a block is never out of date: its outbox row confirmed, or its stored transaction in a block; an
    // output in a block stays spendable whatever its transaction. The newer speed-up 3 conflicts with the older one in
    // the block: out of date although it is still `broadcast`.
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'confirmed' WHERE "txid" = $1`, [txid('1')]);
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "synced_at", "block_height")
       VALUES ($1, $2, '00', 141, 'confirmed', now(), 100)`,
      [REGTEST, txid('e')],
    );
    await owner.query(`UPDATE "btc_utxo" SET "block_height" = 100 WHERE "txid" = $1`, [txid('a')]);
    expect(await read()).toEqual({ spendable: ['1', '7', 'a', 'b', 'c', 'e'], stale: ['2', '3', 'a'] });
  });

  // A version of a payment in a block decides, whichever version is newer and still out.
  describe('a version of the payment in a block', () => {
    const speedUp = (status: string, seconds: number) => ({
      status,
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: ago(seconds),
    });
    /** The payment `a` as `lockOutgoing`, the account view's row, the route's refusal, and the out-of-date versions. */
    const state = async () => {
      const locked = (await lock('a')) as CancelCandidate;
      const rows = await rowsOf();
      const viewRow = rows.get(txid('a')) as OutgoingRow;
      const view = outgoingView(viewRow, true, true);
      const refusal = speedUpRefusal({
        status: locked.status,
        replacesTxid: locked.replacesTxid,
        cancelStatus: locked.cancelStatus,
        currentStatus: locked.currentStatus as OutgoingStatus,
        hasDescendant: locked.hasDescendant,
        signals: true,
      });
      const stale = await store.underSpendLock(REGTEST, ACCOUNT, (tx) =>
        tx.staleInputs(['a', '1', '2', '3', 'c'].map(txid)),
      );
      return {
        locked: [locked.currentTxid?.[0], locked.currentStatus, locked.rawHex, locked.fee],
        view: [viewRow.currentTxid?.[0], viewRow.currentStatus, viewRow.replacedByTxid?.[0] ?? null],
        speedUp: view.speedUp,
        cancellation: view.cancellation?.state ?? null,
        cancellable: view.cancellable,
        route: refusal === null ? null : errorCode(refusal),
        stale: stale.map((each) => each[0]),
      };
    };

    it('reads the older speed-up in a block as the live version while a newer one is still out', async () => {
      // P replaced, S1 in a block, S2 broadcast until the sync service ends it (the reviewer's state).
      await row('a', { status: 'replaced', created_at: ago(300) });
      await row('1', { ...speedUp('confirmed', 200), fee: 900 });
      await row('2', { ...speedUp('broadcast', 100), fee: 1_500 });
      expect(await state()).toEqual({
        locked: ['1', 'confirmed', '11', '900'],
        view: ['1', 'confirmed', '1'],
        speedUp: { possible: false, reason: 'PaymentAlreadyConfirmed' },
        cancellation: null,
        cancellable: false,
        route: 'PaymentAlreadyConfirmed',
        stale: ['2', 'a'],
      });
      // The same once the sync service ended S2 (`rejected`).
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected' WHERE "txid" = $1`, [txid('2')]);
      expect(await state()).toMatchObject({ locked: ['1', 'confirmed', '11', '900'], stale: ['2', 'a'] });
    });

    it('reads the middle one of three speed-ups in a block as the live version', async () => {
      await row('a', { status: 'replaced', created_at: ago(400) });
      await row('1', speedUp('replaced', 300));
      await row('2', { ...speedUp('confirmed', 200), fee: 700 });
      await row('3', speedUp('queued', 100));
      expect(await state()).toMatchObject({
        locked: ['2', 'confirmed', '22', '700'],
        view: ['2', 'confirmed', '2'],
        speedUp: { possible: false, reason: 'PaymentAlreadyConfirmed' },
        route: 'PaymentAlreadyConfirmed',
        stale: ['1', '3', 'a'],
      });
    });

    it('reads the payment itself in a block as the live version while its speed-ups are out', async () => {
      await row('a', { status: 'confirmed', created_at: ago(300) });
      await row('1', speedUp('broadcast', 200));
      await row('2', speedUp('queued', 100));
      expect(await state()).toEqual({
        locked: ['a', 'confirmed', 'aa', '282'],
        view: ['a', 'confirmed', null],
        speedUp: { possible: false, reason: 'PaymentAlreadyConfirmed' },
        cancellation: null,
        cancellable: false,
        route: 'PaymentAlreadyConfirmed',
        stale: ['1', '2'],
      });
    });

    it('reads an older speed-up in a block over a newer cancellation that is still out', async () => {
      await row('a', { status: 'replaced', created_at: ago(300) });
      await row('1', speedUp('confirmed', 200));
      await row('c', { status: 'broadcast', replaces_txid: txid('a'), created_at: ago(100) });
      expect(await state()).toEqual({
        locked: ['1', 'confirmed', '11', '282'],
        view: ['1', 'confirmed', '1'],
        speedUp: { possible: false, reason: 'PaymentAlreadyConfirmed' },
        // The payment reached its destination before the cancellation.
        cancellation: 'confirmedFirst',
        cancellable: false,
        route: 'PaymentAlreadyConfirmed',
        stale: ['a', 'c'],
      });
    });

    it('reads a cancellation in a block as cancelled, whatever speed-up of the payment is still out', async () => {
      // Not reachable through the routes (no speed-up after a pending cancellation), but read consistently.
      await row('a', { status: 'replaced', created_at: ago(300) });
      await row('c', { status: 'confirmed', replaces_txid: txid('a'), created_at: ago(200) });
      await row('1', speedUp('broadcast', 100));
      expect(await state()).toEqual({
        locked: ['a', 'replaced', 'aa', '282'],
        view: ['a', 'replaced', 'c'],
        speedUp: { possible: false, reason: 'PaymentCancelled' },
        cancellation: 'cancelled',
        cancellable: false,
        route: 'PaymentCancelled',
        stale: ['1', 'a'],
      });
    });

    it('keeps the newest speed-up out as the live version while no version is in a block', async () => {
      await row('a', { status: 'broadcast', created_at: ago(300) });
      await row('1', speedUp('replaced', 200));
      await row('2', speedUp('broadcast', 100));
      // Another account's confirmed speed-up of the same txid decides nothing for this account.
      await owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
           "fee", "destination", "status", "replaces_txid", "replacement_kind", "created_at")
         VALUES ($1, $2, $3, '33', '[]', 1, 1, 'bcrt1qdestination', 'confirmed', $4, 'speedUp', $5)`,
        [REGTEST, txid('3'), OTHER, txid('a'), ago(50)],
      );
      expect(await state()).toMatchObject({
        locked: ['2', 'broadcast', '22', '282'],
        view: ['2', 'broadcast', null],
        // The stored `aa` is no transaction the view can read as signalling; the route's facts here say it signals.
        speedUp: { possible: false, reason: 'PaymentNotReplaceable' },
        route: null,
      });
    });
  });

  it('reads the unconfirmed outputs that live prepared payments reserve', async () => {
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status") VALUES ($1, $2, 'synced')`,
      [REGTEST, ADDRESS],
    );
    const utxo = (byte: string, vout: number, blockHeight: number | null) =>
      owner.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
         VALUES ($1, $2, $3, $4, 5000, '0014', $5, now())`,
        [REGTEST, txid(byte), vout, ADDRESS, blockHeight],
      );
    await utxo('b', 0, null);
    await utxo('b', 1, null);
    await utxo('b', 2, null);
    await utxo('a', 0, 100);
    await prepareOn(
      [
        { txid: txid('b'), vout: 1 },
        { txid: txid('a'), vout: 0 },
      ],
      { account: OTHER, byte: '1' },
    );
    await prepareOn([{ txid: txid('b'), vout: 0 }], { byte: '2' });
    await prepareOn([{ txid: txid('b'), vout: 2 }], { byte: '3', expires: `now() - interval '1 second'` });
    await prepareOn([{ txid: txid('b'), vout: 2 }], { byte: '4', submitted: 'now()' });
    expect(await store.reservedUnconfirmedOutpoints(REGTEST, ACCOUNT)).toEqual([`${txid('b')}:0`, `${txid('b')}:1`]);
    expect(await store.reservedUnconfirmedOutpoints('BitcoinTestnet4', ACCOUNT)).toEqual([]);
    // A child of the account reserves nothing of its parent for the account (a new child would end it); for any
    // other account it does, and so does a child whose parent is another transaction.
    await utxo('c', 0, null);
    await utxo('c', 1, null);
    await owner.query(
      `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
         "amount", "fee", "fee_rate", "expires_at", "parent_txid")
       VALUES ($1, $2, $3, 'p', $4, '[]', 1, 1, 1, now() + interval '1 minute', $5),
         ($1, $2, $6, 'p', $7, '[]', 1, 1, 1, now() + interval '1 minute', $8)`,
      [
        ACCOUNT,
        REGTEST,
        txid('5'),
        JSON.stringify([{ txid: txid('c'), vout: 0, value: 1_000, address: ADDRESS }]),
        txid('c'),
        txid('6'),
        JSON.stringify([{ txid: txid('c'), vout: 1, value: 1_000, address: ADDRESS }]),
        txid('9'),
      ],
    );
    expect(await store.reservedUnconfirmedOutpoints(REGTEST, ACCOUNT)).toEqual([
      `${txid('b')}:0`,
      `${txid('b')}:1`,
      `${txid('c')}:1`,
    ]);
    expect(await store.reservedUnconfirmedOutpoints(REGTEST, OTHER)).toEqual([
      `${txid('b')}:0`,
      `${txid('b')}:1`,
      `${txid('c')}:0`,
      `${txid('c')}:1`,
    ]);
  });

  /** A prepared replacement or child of `account` (as wallet-api stores it) spending `inputs`; answers its id. */
  async function prepared(
    byte: string,
    inputs: { txid: string; vout: number }[],
    extra: { replacesTxid?: string; replacementKind?: 'speedUp'; parentTxid?: string },
    account = ACCOUNT,
  ): Promise<string> {
    const record = await store.underSpendLock(REGTEST, account, (tx) =>
      tx.insertPrepared({
        walletAccountId: account,
        blockchain: REGTEST,
        txid: txid(byte),
        psbt: 'p',
        inputs: inputs.map((each) => ({ ...each, value: 5_000, address: ADDRESS })),
        outputs: [{ address: ADDRESS, value: 600, kind: 'destination' }],
        amount: 600,
        fee: 400,
        feeRate: 4,
        ttlMs: 60_000,
        ...extra,
      }),
    );
    return record.id;
  }

  it('frees what an ended replacement or child reserved within the same transaction', async () => {
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status") VALUES ($1, $2, 'synced')`,
      [REGTEST, ADDRESS],
    );
    // A confirmed coin X the first speed-up added, and the unconfirmed output of a parent a child spends.
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
       VALUES ($1, $2, 0, $4, 5000, '0014', 100, now()), ($1, $3, 0, $4, 5000, '0014', NULL, now())`,
      [REGTEST, txid('7'), txid('c'), ADDRESS],
    );
    const speedUp = await prepared('1', [input('0'), { txid: txid('7'), vout: 0 }], {
      replacesTxid: txid('a'),
      replacementKind: 'speedUp',
    });
    const child = await prepared('2', [{ txid: txid('c'), vout: 0 }], { parentTxid: txid('c') });
    // Another account's child of the same parent, and a child of the account of another parent, stay.
    const otherChild = await prepared('3', [{ txid: txid('c'), vout: 1 }], { parentTxid: txid('c') }, OTHER);
    const otherParent = await prepared('4', [{ txid: txid('d'), vout: 0 }], { parentTxid: txid('d') });
    expect(await store.countLive(ACCOUNT)).toBe(3);
    // The early count leaves out exactly what the prepare ends.
    expect(await store.countLive(ACCOUNT, { blockchain: REGTEST, replacesTxid: txid('a') })).toBe(2);
    expect(await store.countLive(ACCOUNT, { blockchain: REGTEST, parentTxid: txid('c') })).toBe(2);
    expect(await store.countLive(ACCOUNT, { blockchain: 'BitcoinTestnet4', parentTxid: txid('c') })).toBe(3);
    expect(await store.countLive(ACCOUNT, { blockchain: REGTEST, replacesTxid: txid('e') })).toBe(3);

    const read = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      const before = {
        spendable: (await tx.spendableOutputs([ADDRESS], false, 50)).map((output) => output.txid),
        parent: (await tx.parentOutputs(txid('c'), [ADDRESS])).map((output) => output.taken),
        live: await tx.countLive(ACCOUNT),
      };
      const ended = [
        await tx.endPreparedReplacements(txid('a'), ACCOUNT),
        await tx.endPreparedChildren(txid('c'), ACCOUNT),
        await tx.endPreparedReplacements(txid('a'), ACCOUNT),
        await tx.endPreparedChildren(txid('c'), ACCOUNT),
      ];
      // The reads of the same transaction agree with the end: X can be added again, the parent's output is free, and
      // neither counts as live.
      const after = {
        spendable: (await tx.spendableOutputs([ADDRESS], false, 50)).map((output) => output.txid),
        parent: (await tx.parentOutputs(txid('c'), [ADDRESS])).map((output) => output.taken),
        live: await tx.countLive(ACCOUNT),
        locked: [(await tx.lockPrepared(speedUp, ACCOUNT))?.live, (await tx.lockPrepared(child, ACCOUNT))?.live],
      };
      return { before, ended, after };
    });
    expect(read).toEqual({
      before: { spendable: [], parent: [true], live: 3 },
      ended: [1, 1, 0, 0],
      after: { spendable: [txid('7')], parent: [false], live: 1, locked: [false, false] },
    });
    // Committed: a submit of either answers 410 (`live` false under the locks); the others stay live.
    const live = (id: string, account = ACCOUNT) =>
      store.underSpendLock(REGTEST, account, async (tx) => (await tx.lockPrepared(id, account))?.live);
    expect([await live(speedUp), await live(child), await live(otherChild, OTHER), await live(otherParent)]).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(await store.countLive(ACCOUNT)).toBe(1);
    expect(await store.countLive(OTHER)).toBe(1);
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

  /** An output of the transaction `byte` at ADDRESS, unconfirmed, spent in the mempool by `spentBy` or unspent. */
  const storedOutput = (byte: string, vout: number, spentBy: string | null, blockchain = REGTEST) =>
    owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height",
         "spent_by_txid", "synced_at") VALUES ($1, $2, $3, $4, 1000, '0014', NULL, $5, now())`,
      [blockchain, txid(byte), vout, ADDRESS, spentBy],
    );

  it('reads a stored mempool spend of an output of the live version, for the speed-up only', async () => {
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status")
       VALUES ($1, $2, 'synced'), ('BitcoinTestnet4', $2, 'synced')`,
      [REGTEST, ADDRESS],
    );
    await row('a', { status: 'broadcast', created_at: ago(300) });
    await row('1', {
      status: 'broadcast',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: ago(200),
    });
    // Read for a speed-up (`lockOutgoing` with `speedUp`) and while the switch is on (`outgoingOfAccount` with it).
    const lockForSpeedUp = (byte: string) =>
      store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.lockOutgoing(txid(byte), ACCOUNT, null, true));
    const rowsWithSpeedUp = async () =>
      new Map(
        (await store.outgoingOfAccount(ACCOUNT, REGTEST, 7 * 24 * 3_600_000, 50, null, undefined, true)).map(
          (entry) => [entry.txid, entry],
        ),
      );
    const spent = async () => ({
      locked: (await lockForSpeedUp('a'))?.spentOnward,
      view: (await rowsWithSpeedUp()).get(txid('a'))?.spentOnward,
    });
    // The live version's change unspent; an output of the replaced payment spent (it left the mempool with it), and an
    // output with the live txid on another blockchain spent: neither is the live version's.
    await storedOutput('1', 1, null);
    await storedOutput('a', 1, txid('f'));
    await storedOutput('1', 2, txid('f'), 'BitcoinTestnet4');
    expect(await spent()).toEqual({ locked: false, view: false });
    // Spent by a transaction sent outside this service: a speed-up would evict it.
    await owner.query(`UPDATE "btc_utxo" SET "spent_by_txid" = $1 WHERE "txid" = $2 AND "blockchain" = $3`, [
      txid('f'),
      txid('1'),
      REGTEST,
    ]);
    expect(await spent()).toEqual({ locked: true, view: true });
    const viewRow = (await rowsWithSpeedUp()).get(txid('a')) as OutgoingRow;
    expect(outgoingView(viewRow, true, true).speedUp).toEqual({ possible: false, reason: 'PaymentSpentOnward' });
    // The cancellation keeps its own rule: no outbox payment spends an output of it, and its lock reads no spend.
    expect(await lock('a')).toMatchObject({ hasDescendant: false });
    expect(await lock('a')).not.toHaveProperty('spentOnward');
    expect(outgoingView(viewRow, true, true).cancellable).toBe(true);
    // The view reads it for a broadcast payment only (not for the speed-up's own row); the route for every row.
    expect((await rowsWithSpeedUp()).get(txid('1'))?.spentOnward).toBe(false);
    // While the switch is off the account answer reads no spend.
    expect((await rowsOf()).get(txid('a'))).not.toHaveProperty('spentOnward');
    // Without a live speed-up the payment is its own live version: its spent output counts.
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected' WHERE "txid" = $1`, [txid('1')]);
    expect(await spent()).toEqual({ locked: true, view: true });
    await owner.query(`UPDATE "btc_utxo" SET "spent_by_txid" = NULL WHERE "txid" = $1`, [txid('a')]);
    expect(await spent()).toEqual({ locked: false, view: false });
    // The view reads it for a broadcast payment only: a payment in a block whose output a mempool transaction spends
    // reads false there (its row offers no speed-up), while the route's lock reads every payment.
    await owner.query(`UPDATE "btc_utxo" SET "spent_by_txid" = $1 WHERE "txid" = $2 AND "blockchain" = $3`, [
      txid('f'),
      txid('a'),
      REGTEST,
    ]);
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'confirmed' WHERE "txid" = $1`, [txid('a')]);
    expect(await spent()).toEqual({ locked: true, view: false });
  });

  it('reads no stored spend for the account answer and the cancel lock while the switch is off', async () => {
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status") VALUES ($1, $2, 'synced')`,
      [REGTEST, ADDRESS],
    );
    await row('a', { status: 'broadcast', created_at: ago(300) });
    await storedOutput('a', 1, txid('f'));
    const statements: string[] = [];
    const recording = {
      query: (sql: string, parameters?: unknown[]) => {
        statements.push(sql);
        return api.query(sql, parameters);
      },
    };
    const week = 7 * 24 * 3_600_000;
    const [offRow] = await store.outgoingOfAccount(ACCOUNT, REGTEST, week, 50, null, recording);
    const offLock = await new SpendTransaction(recording, REGTEST).lockOutgoing(txid('a'), ACCOUNT);
    const [onRow] = await store.outgoingOfAccount(ACCOUNT, REGTEST, week, 50, null, recording, true);
    const onLock = await new SpendTransaction(recording, REGTEST).lockOutgoing(txid('a'), ACCOUNT, null, true);
    const [offView, offCancel, onView, onCancel] = statements;
    // Off: no subquery on the stored outputs, and no such column.
    for (const sql of [offView, offCancel]) {
      expect(sql).not.toContain('spent_by_txid');
      expect(sql).not.toContain('btc_utxo');
    }
    expect(offRow).not.toHaveProperty('spentOnward');
    expect(offLock).not.toHaveProperty('spentOnward');
    // On: the same statement with exactly one column more.
    const without = (sql: string, after: string) =>
      sql.slice(0, sql.indexOf(after) + after.length) +
      sql.slice(sql.indexOf(' AS "spentOnward"') + ' AS "spentOnward"'.length);
    expect(without(onView, 'o."sale"')).toBe(offView);
    expect(without(onCancel, 'AS "changeAddress"')).toBe(offCancel);
    expect(onRow).toMatchObject({ spentOnward: true });
    expect(onLock).toMatchObject({ spentOnward: true });
    // Every other column reads the same.
    expect({ ...onRow, spentOnward: undefined }).toEqual(offRow);
    expect({ ...onLock, spentOnward: undefined }).toEqual(offLock);
  });

  it('reads the out-of-date versions and the unconfirmed ancestors of the parents of the history', async () => {
    const script = Buffer.from(`0014${'11'.repeat(20)}`, 'hex');
    /** A stored mempool transaction spending `spends`, with its fee (null: not stored); answers its txid. */
    const stored = async (spends: string, fee: number | null): Promise<string> => {
      const raw = serializeWithoutWitness([{ txid: spends, vout: 0 }], [{ value: 1_000, script }], FINAL_SEQUENCE);
      const id = txidFromSerialization(raw);
      await owner.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "fee", "status", "synced_at",
           "unconfirmed_parents") VALUES ($1, $2, $3, 100, $4, 'mempool', now(), false)`,
        [REGTEST, id, raw.toString('hex'), fee],
      );
      return id;
    };
    const confirmed = 'c'.repeat(64);
    const known = await stored(confirmed, 100);
    const unknownFee = await stored(confirmed.replace(/c$/, 'd'), null);
    const onUnknown = await stored(unknownFee, 200);
    // The payment a of the account with a speed-up out: a is out of date.
    await row('a', { status: 'broadcast', created_at: ago(300) });
    await row('1', {
      status: 'broadcast',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: ago(200),
    });
    // One walk per distinct txid (known is named twice), in txid order, and one read of the out-of-date versions.
    const walks = jest.spyOn(SpendTransaction.prototype, 'mempoolAncestors');
    const staleReads = jest.spyOn(SpendTransaction.prototype, 'staleInputs');
    let read: Awaited<ReturnType<typeof store.speedUpParents>>;
    try {
      read = await store.speedUpParents(REGTEST, [known, onUnknown, unknownFee, txid('a'), known], 25);
      expect(walks.mock.calls).toEqual([known, onUnknown, unknownFee, txid('a')].sort().map((id) => [[id], 25]));
      expect(staleReads.mock.calls).toEqual([[[known, onUnknown, unknownFee, txid('a')].sort()]]);
    } finally {
      walks.mockRestore();
      staleReads.mockRestore();
    }
    // Without a txid nothing is read at all.
    const statements: string[] = [];
    const recording = {
      query: (sql: string, parameters?: unknown[]) => {
        statements.push(sql);
        return api.query(sql, parameters);
      },
    };
    expect(await store.speedUpParents(REGTEST, [], 25, recording)).toEqual({ stale: [], ancestors: new Map() });
    expect(statements).toEqual([]);
    expect(read.stale).toEqual([txid('a')]);
    expect([...read.ancestors.keys()]).toEqual([known, onUnknown, unknownFee, txid('a')].sort());
    expect(read.ancestors.get(known)).toEqual(
      new Map([[known, { txid: known, fee: 100, vsize: 100, parents: [], unknownParents: false }]]),
    );
    expect([...(read.ancestors.get(onUnknown) as Map<string, unknown>).values()]).toEqual([
      { txid: onUnknown, fee: 200, vsize: 100, parents: [unknownFee], unknownParents: false },
      { txid: unknownFee, fee: null, vsize: 100, parents: [], unknownParents: false },
    ]);
    // Not stored in btc_transaction: no ancestors.
    expect(read.ancestors.get(txid('a'))).toEqual(new Map());
    expect(await store.speedUpParents(REGTEST, [], 25)).toEqual({ stale: [], ancestors: new Map() });
  });
});
