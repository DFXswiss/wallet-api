import { SparkSyncStore } from '../../../src/sync/spark/spark-store';
import { RecordingDb } from '../support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';

describe('SparkSyncStore (statements; the grants are checked in spark.db-spec.ts)', () => {
  it('reads live sessions', async () => {
    const db = new RecordingDb(() => [{ wallet_account_id: ACCOUNT, identity_public_key: 'ab' }]);
    await expect(new SparkSyncStore(db).liveSessions(60)).resolves.toEqual([
      { accountId: ACCOUNT, identityPublicKey: 'ab' },
    ]);
    expect(db.calls[0].params).toEqual([60]);
  });

  it('writes the wallet state with and without a balance', async () => {
    const db = new RecordingDb();
    const store = new SparkSyncStore(db);
    await store.setWalletState(ACCOUNT, { status: 'ready', balanceSats: 5 });
    await store.setWalletState(ACCOUNT, { status: 'failed', errorCode: 'unknown' });
    expect(db.calls.map((call) => call.params)).toEqual([
      [ACCOUNT, 'ready', null, 5, true],
      [ACCOUNT, 'failed', 'unknown', null, false],
    ]);
  });

  it('upserts payments one by one', async () => {
    const db = new RecordingDb();
    const paidAt = new Date(0);
    await new SparkSyncStore(db).upsertPayments(ACCOUNT, [
      {
        id: 'p',
        direction: 'send',
        method: 'spark',
        status: 'completed',
        amountSats: 1,
        feeSats: 0,
        paidAt,
        details: { type: 'spark' },
      },
    ]);
    expect(db.calls[0].params).toEqual([ACCOUNT, 'p', 'send', 'spark', 'completed', 1, 0, paidAt, '{"type":"spark"}']);
  });

  it('reads open receives and finishes them', async () => {
    const db = new RecordingDb((sql) =>
      sql.startsWith('SELECT')
        ? [
            { id: 'r1', wallet_account_id: ACCOUNT, method: 'bolt11', amount_sats: '1000', description: 'tea' },
            { id: 'r2', wallet_account_id: ACCOUNT, method: 'sparkAddress', amount_sats: null, description: null },
          ]
        : [],
    );
    const store = new SparkSyncStore(db);
    await expect(store.openReceives([ACCOUNT])).resolves.toEqual([
      { id: 'r1', accountId: ACCOUNT, method: 'bolt11', amountSats: 1000, description: 'tea' },
      { id: 'r2', accountId: ACCOUNT, method: 'sparkAddress', amountSats: null, description: null },
    ]);
    await store.finishReceive('r1', { paymentRequest: 'lnbc1' });
    await store.finishReceive('r2', { errorCode: 'unknown' });
    expect(db.calls.slice(1).map((call) => call.params)).toEqual([
      ['r1', 'ready', 'lnbc1', null],
      ['r2', 'failed', null, 'unknown'],
    ]);
  });

  it('reads open sends and writes their outcome', async () => {
    const db = new RecordingDb((sql) =>
      sql.startsWith('SELECT')
        ? [
            {
              id: 's1',
              wallet_account_id: ACCOUNT,
              destination: 'x',
              amount_sats: undefined,
              status: 'signed',
              package: { type: 'transfer' },
              signature: { type: 'transfer' },
            },
          ]
        : [],
    );
    const store = new SparkSyncStore(db);
    await expect(store.openSends([ACCOUNT])).resolves.toEqual([
      {
        id: 's1',
        accountId: ACCOUNT,
        destination: 'x',
        amountSats: null,
        status: 'signed',
        package: { type: 'transfer' },
        signature: { type: 'transfer' },
      },
    ]);
    expect(db.calls[0].params).toEqual([[ACCOUNT]]);
    const expiresAt = new Date(0);
    await store.prepareSend('s1', {
      package: { a: 1 },
      amountSat: 10,
      feeSat: 1,
      target: undefined,
      paymentId: 't1',
      expiresAt,
    });
    await store.publishedSend('s1', 'p1');
    await store.failSend('s1', 'expired');
    await store.unknownSend('s1', 'unknown');
    await store.interruptedPublishes(ACCOUNT);
    await store.settleSends(ACCOUNT);
    await store.expireRequests(600_000);
    expect(db.calls.slice(1).map((call) => call.params)).toEqual([
      ['s1', '{"a":1}', 10, 1, 'null', 't1', expiresAt],
      ['s1', 'p1'],
      ['s1', 'expired'],
      ['s1', 'unknown'],
      [ACCOUNT],
      [ACCOUNT],
      [ACCOUNT],
      [],
      [600],
      [600],
    ]);
  });

  it('answers which packages may still be signed or published', async () => {
    const db = new RecordingDb(() => [{ id: 's1' }]);
    await expect(new SparkSyncStore(db).pendingPackages(['s1', 's2'])).resolves.toEqual(new Set(['s1']));
    expect(db.calls[0]).toEqual({
      sql: expect.stringContaining(`"status" IN ('prepared', 'signed') AND "expires_at" > now()`),
      params: [['s1', 's2']],
    });
  });

  it('claims a signed send for its publish only once', async () => {
    let claimed = false;
    const db = new RecordingDb(() => {
      const rows = claimed ? [] : [{ id: 's1' }];
      claimed = true;
      return rows;
    });
    const store = new SparkSyncStore(db);
    await expect(store.claimPublish('s1')).resolves.toBe(true);
    await expect(store.claimPublish('s1')).resolves.toBe(false);
    expect(db.calls[0].sql).toContain(`"status" = 'signed' AND "expires_at" > now()`);
  });

  it('answers the ids already stored with a final status, and those stored as pending', async () => {
    const db = new RecordingDb(() => [{ id: 'p1' }]);
    const store = new SparkSyncStore(db);
    await expect(store.finalPaymentIds(ACCOUNT, ['p1', 'p2'])).resolves.toEqual(new Set(['p1']));
    expect(db.calls[0].params).toEqual([ACCOUNT, ['p1', 'p2']]);
    await expect(store.pendingPaymentIds(ACCOUNT)).resolves.toEqual(new Set(['p1']));
    expect(db.calls[1]).toEqual({ sql: expect.stringContaining(`"status" = 'pending'`), params: [ACCOUNT] });
  });
});
