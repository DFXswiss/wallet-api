import { DataSource } from 'typeorm';
import {
  BITCOIN_METHOD_ID,
  LIGHTNING_METHOD_ID,
  OPEN_CRYPTO_PAY_METHODS,
} from '../../../src/open-crypto-pay/open-crypto-pay';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { OutgoingStore } from '../../../src/sync/bitcoin/outgoing-store';
import { SyncDatabase } from '../../../src/sync/database';
import { LnurlRequestError } from '../../../src/sync/lnurl/lnurl-client';
import { handOver } from '../../../src/sync/open-crypto-pay/open-crypto-pay-resolver';
import { DueHandover, OpenCryptoPaySyncStore } from '../../../src/sync/open-crypto-pay/open-crypto-pay-store';
import { txid } from '../../bitcoin-fixtures';
import { LINK } from '../../lnurl/lnurl.fixtures';
import { activation, offer } from '../../open-crypto-pay/open-crypto-pay.fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

// The sync side of OpenCryptoPay on a real Postgres database, as the role of the sync service: each result is written
// once, and a transaction the provider broadcasts is taken only for its hand-over. Needs SYNC_TEST_DATABASE_URL.

const ACCOUNT = '00000000-0000-4000-8000-0000000000e5';
const BLOCKCHAIN = 'Bitcoin';
const MINUTE = 60_000;
const BITCOIN = [BITCOIN_METHOD_ID];

describe('the OpenCryptoPay store of the sync service (Postgres)', () => {
  let owner: DataSource;
  let sync: SyncDatabase;
  let store: OpenCryptoPaySyncStore;
  let outbox: OutgoingStore;

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [ACCOUNT]);
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${SYNC_ROLE}`);
    sync = SyncDatabase.connect(url.toString(), new MemoryLogger());
    store = new OpenCryptoPaySyncStore(sync);
    outbox = new OutgoingStore(sync, BLOCKCHAIN);
  }, 60_000);

  afterAll(async () => {
    await sync?.close();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of ['btc_outgoing_transaction', 'btc_transaction', 'open_crypto_pay_payment']) {
      await owner.query(`DELETE FROM "${table}"`);
    }
  });

  async function payment(ageMinutes = 0): Promise<string> {
    const [{ id }] = await owner.query(
      `INSERT INTO open_crypto_pay_payment (wallet_account_id, link, created_at)
       VALUES ($1, $2, now() - make_interval(mins => $3)) RETURNING id`,
      [ACCOUNT, LINK, ageMinutes],
    );
    return id;
  }

  async function selected(methodId = BITCOIN_METHOD_ID, ageMinutes = 0): Promise<string> {
    const id = await payment();
    await store.offered(id, offer());
    await owner.query(
      `UPDATE open_crypto_pay_payment SET selected_method = $2, selected_at = now() - make_interval(mins => $3)
       WHERE id = $1`,
      [id, methodId, ageMinutes],
    );
    return id;
  }

  /** A signed transaction in the outbox; `until` is the end of its hand-over, null for an ordinary payment. */
  async function outgoing(byte: string, until: string | null = `now() + interval '5 minutes'`): Promise<string> {
    const id = until === null ? null : await selected();
    await owner.query(
      `INSERT INTO btc_outgoing_transaction (blockchain, txid, wallet_account_id, raw_hex, inputs, amount, fee,
         destination, open_crypto_pay_id, handover_until)
       VALUES ($1, $2, $3, 'aabb', '[]', 1000, 200, 'x', $4, ${until ?? 'NULL'})`,
      [BLOCKCHAIN, txid(byte), ACCOUNT, id],
    );
    return txid(byte);
  }

  const paymentRow = async (id: string) =>
    (
      await owner.query(
        `SELECT offer_status AS "offerStatus", offer_error AS "offerError", activation_method AS "method", activation,
           activation_error AS "activationError" FROM open_crypto_pay_payment WHERE id = $1`,
        [id],
      )
    )[0];

  const outgoingRow = async (id: string) =>
    (
      await owner.query(
        `SELECT status, attempts, last_error AS "error", handover_sent_at AS "sentAt" FROM btc_outgoing_transaction
         WHERE txid = $1`,
        [id],
      )
    )[0];

  const due = () => owner.query('UPDATE btc_outgoing_transaction SET next_attempt_at = now()');

  it('reads the oldest links first and writes each result once', async () => {
    const [young, old] = [await payment(), await payment(1)];
    expect((await store.pending(10)).map(({ id }) => id)).toEqual([old, young]);
    expect(await store.pending(1)).toEqual([{ id: old, link: LINK }]);
    await store.offered(old, offer());
    await store.notOffered(old, 'refused');
    expect(await paymentRow(old)).toMatchObject({ offerStatus: 'offered', offerError: null });
    await store.notOffered(young, 'alreadyPaid');
    await store.offered(young, offer());
    expect(await paymentRow(young)).toMatchObject({ offerStatus: 'failed', offerError: 'alreadyPaid' });
    expect(await store.pending(10)).toEqual([]);
  });

  it('activates only the ways the provider activates, and only the one still chosen', async () => {
    const bitcoin = await selected();
    await selected(LIGHTNING_METHOD_ID);
    const chosen = await store.selected(BITCOIN, 10);
    expect(chosen).toEqual([{ id: bitcoin, methodId: BITCOIN_METHOD_ID, offer: offer() }]);

    // The user chose another way while the provider was asked.
    await owner.query('UPDATE open_crypto_pay_payment SET selected_method = $2 WHERE id = $1', [
      bitcoin,
      LIGHTNING_METHOD_ID,
    ]);
    await store.activated(chosen[0], { activation: activation() });
    expect(await paymentRow(bitcoin)).toMatchObject({ method: null, activation: null });

    await owner.query('UPDATE open_crypto_pay_payment SET selected_method = $2 WHERE id = $1', [
      bitcoin,
      BITCOIN_METHOD_ID,
    ]);
    await store.activated(chosen[0], { activation: activation() });
    await store.activated(chosen[0], { error: 'refused' });
    expect(await paymentRow(bitcoin)).toMatchObject({
      method: BITCOIN_METHOD_ID,
      activation: activation(),
      activationError: null,
    });
    expect(await store.selected(BITCOIN, 10)).toEqual([]);
  });

  it('ends what the provider did not answer in time, and nothing else', async () => {
    const [pending, overdue] = [await payment(), await payment(2)];
    const [asked, unanswered] = [await selected(), await selected(BITCOIN_METHOD_ID, 2)];
    const lightning = await selected(LIGHTNING_METHOD_ID, 2);
    await store.expire(BITCOIN, MINUTE);
    expect(await paymentRow(pending)).toMatchObject({ offerStatus: 'pending' });
    expect(await paymentRow(overdue)).toMatchObject({ offerStatus: 'failed', offerError: 'unreachable' });
    expect(await paymentRow(asked)).toMatchObject({ method: null });
    expect(await paymentRow(unanswered)).toMatchObject({
      method: BITCOIN_METHOD_ID,
      activationError: 'unreachable',
    });
    expect(await paymentRow(lightning)).toMatchObject({ method: null });
  });

  it('removes old payments but those with a transaction', async () => {
    const [young, old] = [await payment(), await payment(25 * 60)];
    await outgoing('a');
    await owner.query(
      `UPDATE open_crypto_pay_payment SET created_at = now() - interval '25 hours' WHERE selected_method IS NOT NULL`,
    );
    await store.purge(24 * 60 * MINUTE);
    const left = (await owner.query('SELECT id FROM open_crypto_pay_payment')).map(({ id }: { id: string }) => id);
    expect(left).toHaveLength(2);
    expect(left).toContain(young);
    expect(left).not.toContain(old);
  });

  it('records a hand-over as it takes the transaction, and takes it once', async () => {
    const id = await outgoing('a');
    const [first, second] = await Promise.all([store.takeHandover(MINUTE), store.takeHandover(MINUTE)]);
    const taken = (first ?? second) as DueHandover;
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(taken).toMatchObject({ txid: id, rawHex: 'aabb', attempts: 1, previousSentAt: null, offer: offer() });
    // Also when this process ended now: the provider may have it.
    expect(await outgoingRow(id)).toMatchObject({ status: 'queued', attempts: 1, sentAt: expect.any(Date) });
    await due();
    expect(await store.takeHandover(MINUTE)).toMatchObject({ attempts: 2, previousSentAt: expect.any(Date) });
  });

  it('takes only what the provider broadcasts, before its quote ran out and while no block or mempool has it', async () => {
    await outgoing('a', null);
    await outgoing('b', `now() - interval '1 second'`);
    const seen = await outgoing('c');
    await owner.query(
      `INSERT INTO btc_transaction (blockchain, txid, raw_hex, vsize, status, synced_at)
       VALUES ($1, $2, 'aabb', 100, 'mempool', now())`,
      [BLOCKCHAIN, seen],
    );
    expect(await store.takeHandover(MINUTE)).toBeUndefined();
    // Nor does it count as a first attempt of the broadcaster that the chain ended.
    const first: string[] = [];
    await outbox.followChain(MINUTE, (ids) => first.push(...ids));
    expect((await outgoingRow(seen)).status).toBe('broadcast');
    expect(first).toEqual([]);
  });

  it('is never sent by the broadcaster, whatever its status, nor counted in its lag', async () => {
    const handedOver = await outgoing('a');
    const ordinary = await outgoing('b', null);
    const sent: string[] = [];
    const send = async (row: { txid: string }) => {
      sent.push(row.txid);
      return { kind: 'broadcast' as const, nextAttemptMs: 0 };
    };
    expect(await outbox.counts()).toMatchObject({ queued: 1, broadcast: 0 });
    const [{ id }] = await owner.query('SELECT id FROM btc_outgoing_transaction WHERE txid = $1', [ordinary]);
    expect(await outbox.firstAttempts()).toEqual([id]);
    for (const status of ['queued', 'broadcast']) {
      await owner.query('UPDATE btc_outgoing_transaction SET status = $2 WHERE txid = $1', [handedOver, status]);
      await due();
      await outbox.sendNext(send);
      await outbox.sendNext(send);
    }
    expect(new Set(sent)).toEqual(new Set([ordinary]));
    expect(await outbox.counts()).toMatchObject({ queued: 0, broadcast: 1 });
  });

  it('writes each outcome of a hand-over, and none over what the chain sync found', async () => {
    const take = async (byte: string) => {
      const id = await outgoing(byte);
      return { id, row: (await store.takeHandover(MINUTE)) as DueHandover };
    };
    const accepted = await take('a');
    await store.handedOver(accepted.row, { kind: 'accepted' }, MINUTE);
    expect(await outgoingRow(accepted.id)).toMatchObject({ status: 'broadcast', error: null });

    const rejected = await take('b');
    await store.handedOver(rejected.row, { kind: 'rejected', error: 'Invalid transaction hex' }, MINUTE);
    expect(await outgoingRow(rejected.id)).toMatchObject({ status: 'rejected', error: 'Invalid transaction hex' });

    const unknown = await take('c');
    await store.handedOver(unknown.row, { kind: 'unknown', error: 'timeout' }, MINUTE);
    expect(await outgoingRow(unknown.id)).toMatchObject({
      status: 'queued',
      error: 'timeout',
      sentAt: expect.any(Date),
    });
    expect(await store.takeHandover(MINUTE)).toBeUndefined();

    const notSent = await take('d');
    await store.handedOver(notSent.row, { kind: 'notSent', error: 'unreachable' }, MINUTE);
    expect(await outgoingRow(notSent.id)).toMatchObject({ status: 'queued', sentAt: null });

    const found = await take('e');
    await owner.query(`UPDATE btc_outgoing_transaction SET status = 'confirmed' WHERE txid = $1`, [found.id]);
    await store.handedOver(found.row, { kind: 'rejected', error: 'late' }, MINUTE);
    await store.handedOver(found.row, { kind: 'accepted' }, MINUTE);
    expect(await outgoingRow(found.id)).toMatchObject({ status: 'confirmed', error: null });
  });

  // The first lease expired before its answer was written, and the second hand-over may have been broadcast.
  it('lets no late outcome of an earlier hand-over free the coins, but a late acceptance counts', async () => {
    for (const [byte, late] of [
      ['a', { kind: 'rejected', error: 'late' }],
      ['b', { kind: 'notSent', error: 'late' }],
    ] as const) {
      const id = await outgoing(byte);
      const first = (await store.takeHandover(0)) as DueHandover;
      const second = (await store.takeHandover(MINUTE)) as DueHandover;
      expect([first.txid, first.attempts, second.txid, second.attempts]).toEqual([id, 1, id, 2]);
      await store.handedOver(second, { kind: 'unknown', error: 'timeout' }, MINUTE);
      const before = await outgoingRow(id);
      await store.handedOver(first, late, 0);
      expect(await outgoingRow(id)).toEqual(before);
      expect(before).toMatchObject({ status: 'queued', error: 'timeout', sentAt: expect.any(Date) });

      // The same while the answer to the second one is still awaited.
      await due();
      const third = (await store.takeHandover(MINUTE)) as DueHandover;
      await store.handedOver(second, late, 0);
      expect(await outgoingRow(id)).toMatchObject({ status: 'queued', attempts: 3, sentAt: expect.any(Date) });
      await store.handedOver(third, { kind: 'unknown', error: 'timeout' }, MINUTE);
      await store.handedOver(first, { kind: 'accepted' }, MINUTE);
      expect(await outgoingRow(id)).toMatchObject({ status: 'broadcast' });
    }
  });

  // The 429 may have met the repeat of a request whose first delivery was broadcast.
  it('keeps the coins of a transaction reserved after a 429, also when its quote ran out', async () => {
    const id = await outgoing('a');
    const row = (await store.takeHandover(MINUTE)) as DueHandover;
    const outcome = await handOver(
      () => Promise.reject(new LnurlRequestError('status', 429)),
      row.offer,
      OPEN_CRYPTO_PAY_METHODS.find((method) => method.id === BITCOIN_METHOD_ID),
      row,
      row.previousSentAt === null,
    );
    await store.handedOver(row, outcome, MINUTE);
    expect(await outgoingRow(id)).toMatchObject({ status: 'queued', sentAt: expect.any(Date) });
    // Handed over again, and no refusal then proves anything.
    await due();
    expect(await store.takeHandover(MINUTE)).toMatchObject({ attempts: 2, previousSentAt: expect.any(Date) });
    await owner.query(`UPDATE btc_outgoing_transaction SET handover_until = now() - interval '1 second'`);
    await outbox.followChain(MINUTE);
    expect(await outgoingRow(id)).toMatchObject({ status: 'queued', sentAt: expect.any(Date) });
  });

  it('ends a transaction the provider never had once its quote ran out, and leaves one it may have', async () => {
    const never = await outgoing('a', `now() - interval '1 second'`);
    const maybe = await outgoing('b', `now() - interval '1 second'`);
    const running = await outgoing('c');
    await owner.query('UPDATE btc_outgoing_transaction SET handover_sent_at = now() WHERE txid = $1', [maybe]);
    await outbox.followChain(MINUTE);
    expect((await outgoingRow(never)).status).toBe('rejected');
    expect((await outgoingRow(maybe)).status).toBe('queued');
    expect((await outgoingRow(running)).status).toBe('queued');
  });
});
