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
      [ACCOUNT, 'ready', null, 5, true, true, null, null],
      [ACCOUNT, 'failed', 'unknown', null, false, true, null, null],
    ]);
  });

  it('keeps the stored transfers that wait only for an open wallet whose state names neither them nor a balance', async () => {
    const db = new RecordingDb();
    const store = new SparkSyncStore(db);
    await store.setWalletState(ACCOUNT, { status: 'connecting' });
    await store.setWalletState(ACCOUNT, { status: 'ready', errorCode: 'claim-leaf-limit' });
    await store.setWalletState(ACCOUNT, { status: 'ready', incoming: null });
    await store.setWalletState(ACCOUNT, { status: 'ready', balanceSats: 5, incoming: { count: 2, sats: 30 } });
    await store.setWalletState(ACCOUNT, { status: 'closed' });
    expect(db.calls.map((call) => call.params?.slice(5))).toEqual([
      [false, null, null],
      [false, null, null],
      [true, null, null],
      [true, 2, 30],
      [true, null, null],
    ]);
  });

  // What the statements do, and which of them notify, is checked in test/spark/spark-live-events.db-spec.ts.
  it('writes what an event says: the transfers that wait, the balance, both after a claim, and a payment', async () => {
    const db = new RecordingDb();
    const store = new SparkSyncStore(db);
    await store.setIncoming(ACCOUNT, { count: 2, sats: 30 });
    await store.setIncoming(ACCOUNT, null);
    await store.setBalance(ACCOUNT, 5);
    await store.setClaimed(ACCOUNT, { count: 1, sats: 10 }, 25);
    await store.setClaimed(ACCOUNT, null, 35);
    const paidAt = new Date(0);
    await store.announcePayment(ACCOUNT, { id: 'p', method: 'spark', status: 'pending', totalSats: 7, paidAt });
    expect(db.calls.map((call) => call.params)).toEqual([
      [ACCOUNT, 2, 30],
      [ACCOUNT, null, null],
      [ACCOUNT, 5],
      [ACCOUNT, 1, 10, 25],
      [ACCOUNT, null, null, 35],
      [ACCOUNT, 'p', 'spark', 'pending', 7, paidAt],
    ]);
  });

  it('reads the running refreshes and ends them', async () => {
    const db = new RecordingDb((sql) => (sql.startsWith('SELECT') ? [{ id: 'f1', wallet_account_id: ACCOUNT }] : []));
    const store = new SparkSyncStore(db);
    await expect(store.runningRefreshes([ACCOUNT])).resolves.toEqual([{ id: 'f1', accountId: ACCOUNT }]);
    await store.endRefresh('f1', null);
    await store.endRefresh('f1', 'unknown');
    await store.failRefresh(ACCOUNT, 'identity-in-use');
    expect(db.calls.slice(1).map((call) => call.params?.slice(0, 2))).toEqual([
      ['f1', null],
      ['f1', 'unknown'],
      [ACCOUNT, 'identity-in-use'],
    ]);
  });

  it('answers whether a balance was raised, and when the time of the next running refresh is over', async () => {
    const raised = [[{ raised: 1 }], []];
    const ends = [[{ in_ms: '1500' }], [{ in_ms: null }], []];
    const db = new RecordingDb(
      (sql) => (sql.includes('AS "raised"') ? raised : sql.includes('AS "in_ms"') ? ends : []).shift() ?? [],
    );
    const store = new SparkSyncStore(db);
    await expect(store.raiseBalance(ACCOUNT, 9)).resolves.toBe(true);
    await expect(store.raiseBalance(ACCOUNT, 9)).resolves.toBe(false);
    expect(db.calls[0]).toEqual({ sql: expect.stringContaining('"balance_sats" < $2'), params: [ACCOUNT, 9] });
    await expect(store.expireRefreshes(60)).resolves.toBe(1500);
    expect(db.calls.slice(2).map((call) => call.params)).toEqual([[90, 'timeout'], [60], [90]]);
    await expect(store.expireRefreshes(60)).resolves.toBeNull();
    await expect(store.expireRefreshes(60)).resolves.toBeNull();
  });

  it('raises a balance and stores what waits beside it in one statement, and answers whether it did', async () => {
    const raised = [[{ raised: 1 }], []];
    const db = new RecordingDb(() => raised.shift() ?? []);
    const store = new SparkSyncStore(db);
    await expect(store.raiseClaimed(ACCOUNT, { count: 1, sats: 40 }, 9)).resolves.toBe(true);
    await expect(store.raiseClaimed(ACCOUNT, null, 9)).resolves.toBe(false);
    expect(db.calls).toEqual([
      { sql: expect.stringContaining('"balance_sats" < $4'), params: [ACCOUNT, 1, 40, 9] },
      { sql: expect.stringContaining('"incoming_count" = $2'), params: [ACCOUNT, null, null, 9] },
    ]);
  });

  it('reads the last sync, none before the first one, and which payments are stored', async () => {
    const rows = [[{ balance_sats: '2500', synced_ms: '1800000000000.5' }], [], [{ id: 'p1', status: 'pending' }]];
    const db = new RecordingDb(() => rows.shift() ?? []);
    const store = new SparkSyncStore(db);
    await expect(store.lastSync(ACCOUNT)).resolves.toEqual({ balanceSats: 2500, syncedAt: 1_800_000_000_000.5 });
    await expect(store.lastSync(ACCOUNT)).resolves.toBeNull();
    await expect(store.paymentStatuses(ACCOUNT, ['p1', 'p2'])).resolves.toEqual(new Map([['p1', 'pending']]));
    expect(db.calls.at(-1)?.params).toEqual([ACCOUNT, ['p1', 'p2']]);
  });

  // What the statement writes and answers is checked in test/spark/spark-live-events.db-spec.ts.
  it('stores payments in one statement, each id once as it was listed last, and answers what changed', async () => {
    const db = new RecordingDb(() => [
      { id: 'p1', moved: true },
      { id: 'p2', moved: false },
    ]);
    const payment = {
      direction: 'send',
      method: 'spark',
      status: 'completed',
      amountSats: 1,
      feeSats: 0,
      paidAt: new Date(0),
      details: { type: 'spark' },
    } as const;
    const store = new SparkSyncStore(db);
    await expect(
      store.upsertPayments(ACCOUNT, [
        { ...payment, id: 'p1', status: 'pending' },
        { ...payment, id: 'p2' },
        { ...payment, id: 'p1' },
      ]),
    ).resolves.toEqual(
      new Map([
        ['p1', true],
        ['p2', false],
      ]),
    );
    expect(db.calls).toHaveLength(1);
    const [account, listed] = db.calls[0].params as [string, string];
    expect(account).toBe(ACCOUNT);
    const row = { ...payment, paidAt: '1970-01-01T00:00:00.000Z' };
    expect(JSON.parse(listed)).toEqual([
      { ...row, id: 'p1' },
      { ...row, id: 'p2' },
    ]);
    await expect(store.upsertPayments(ACCOUNT, [])).resolves.toEqual(new Map());
    expect(db.calls).toHaveLength(1);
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
      signContext: { purpose: 'send', leaves: [] },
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
      ['s1', '{"a":1}', 10, 1, 'null', 't1', expiresAt, '{"purpose":"send","leaves":[]}'],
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

  it('reads a confirmed send that waits for its swap as the work to do, and only while its confirmation is not taken', async () => {
    const db = new RecordingDb(() => [
      { id: 's1', wallet_account_id: ACCOUNT, destination: 'x', amount_sats: '7', status: 'confirmed' },
    ]);
    const [send] = await new SparkSyncStore(db).openSends([ACCOUNT]);
    expect(send).toMatchObject({ id: 's1', status: 'confirmed', amountSats: 7 });
    expect(db.calls[0].sql).toContain(`CASE WHEN "status" = 'prepared' THEN 'confirmed' ELSE "status" END`);
    expect(db.calls[0].sql).toContain(
      `("status" = 'prepared' AND "package" IS NULL AND "confirmed_at" IS NOT NULL
               AND "swap_started_at" IS NULL AND "expires_at" > now())`,
    );
  });

  it('reads how long ago each open send became due for its next step, by the time of its status, for the step log', async () => {
    const db = new RecordingDb(() => [
      { id: 's1', wallet_account_id: ACCOUNT, destination: 'x', status: 'signed', ready_ago_ms: '4400' },
      { id: 's2', wallet_account_id: ACCOUNT, destination: 'x', status: 'requested', ready_ago_ms: null },
    ]);
    const sends = await new SparkSyncStore(db).openSends([ACCOUNT]);
    expect(sends.map((send) => [send.id, send.readyAgoMs])).toEqual([
      ['s1', 4400],
      ['s2', undefined],
    ]);
    expect(sends[1]).not.toHaveProperty('readyAgoMs');
    expect(db.calls[0].sql).toContain(
      `CASE "status" WHEN 'requested' THEN "requested_at"
             WHEN 'signed' THEN "signed_at" ELSE "confirmed_at" END`,
    );
  });

  it('writes a send that waits for its swap, takes its confirmation once, and stores the package after the swap', async () => {
    const taken = [{ amount_sat: '1000', fee_sat: '3', swap_sats: '1100', swap_package: { type: 'swap' } }];
    const db = new RecordingDb((sql) => (sql.includes('"swap_started_at" = now()') ? taken.splice(0) : []));
    const store = new SparkSyncStore(db);
    const expiresAt = new Date(0);
    await store.prepareSwap('s1', {
      amountSat: 1000,
      feeSat: 3,
      swapSats: 1100,
      swapPackage: { type: 'swap' },
      expiresAt,
    });
    // The swap kept from the prepare comes back with what the user confirmed.
    await expect(store.claimSwap('s1')).resolves.toEqual({
      amountSat: 1000,
      feeSat: 3,
      swapSats: 1100,
      swapPackage: { type: 'swap' },
    });
    await expect(store.claimSwap('s1')).resolves.toBeUndefined();
    await store.storeSwappedPackage('s1', {
      package: { a: 1 },
      signContext: { purpose: 'send', leaves: [] },
      target: undefined,
      paymentId: null,
      expiresAt,
    });
    await store.storeSwappedPackage('s1', {
      package: {},
      signContext: {},
      target: { b: 2 },
      paymentId: 't1',
      expiresAt,
    });
    await store.interruptedSwaps(ACCOUNT);
    expect(db.calls.map((call) => call.params)).toEqual([
      ['s1', 1000, 3, 1100, expiresAt, '{"type":"swap"}'],
      ['s1'],
      ['s1'],
      ['s1', '{"a":1}', '{"purpose":"send","leaves":[]}', 'null', null, expiresAt],
      ['s1', '{}', '{}', '{"b":2}', 't1', expiresAt],
      [ACCOUNT],
    ]);
    // A send is prepared for its swap only from `requested`, and nothing else of it is written then.
    expect(db.calls[0].sql).toContain(`WHERE "id" = $1 AND "status" = 'requested'`);
    expect(db.calls[0].sql).not.toContain('"package"');
    expect(db.calls[0].sql).toContain('"swap_package" = $6');
    // The confirmation is taken only once, only when the device stored it, and only while the send waits for it.
    expect(db.calls[1].sql).toContain(
      `WHERE "id" = $1 AND "status" = 'prepared' AND "package" IS NULL AND "confirmed_at" IS NOT NULL
         AND "swap_started_at" IS NULL AND "expires_at" > now()`,
    );
    // The package is stored only for a send whose swap was taken and that is still prepared without one.
    expect(db.calls[3].sql).toContain(
      `WHERE "id" = $1 AND "status" = 'prepared' AND "package" IS NULL AND "swap_started_at" IS NOT NULL`,
    );
    // A swap that was taken and left no package fails its send; it is not taken again.
    expect(db.calls[5].sql).toContain(`"status" = 'failed', "error_code" = 'swap-interrupted'`);
    expect(db.calls[5].sql).toContain(
      `WHERE "wallet_account_id" = $1 AND "status" = 'prepared' AND "package" IS NULL
         AND "swap_started_at" IS NOT NULL`,
    );
  });

  it('answers a confirmation taken from a send prepared before the swap was kept without a swap package', async () => {
    const db = new RecordingDb(() => [{ amount_sat: '1000', fee_sat: '3', swap_sats: '1100', swap_package: null }]);
    await expect(new SparkSyncStore(db).claimSwap('s1')).resolves.toEqual({
      amountSat: 1000,
      feeSat: 3,
      swapSats: 1100,
      swapPackage: null,
    });
    expect(db.calls[0].sql).toContain('RETURNING "amount_sat", "fee_sat", "swap_sats", "swap_package"');
  });

  it('offers a confirmed swap anew by renewing the send, only while its swap was taken and nothing was stored', async () => {
    const answers = [[{ id: 's1' }], []];
    const db = new RecordingDb(() => answers.shift() ?? []);
    const store = new SparkSyncStore(db);
    await expect(store.reofferSwap('s1')).resolves.toBe(true);
    await expect(store.reofferSwap('s1')).resolves.toBe(false);
    expect(db.calls.map((call) => call.params)).toEqual([['s1'], ['s1']]);
    // `requested` again: the renewal trigger clears package, swap, kept swap and confirmation.
    expect(db.calls[0].sql).toContain(`SET "status" = 'requested', "updated_at" = now()`);
    expect(db.calls[0].sql).toContain(
      `WHERE "id" = $1 AND "status" = 'prepared' AND "package" IS NULL AND "swap_started_at" IS NOT NULL`,
    );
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
    const paidAt = new Date(1_700_000_000_000);
    const db = new RecordingDb(() => [{ id: 'p1', paid_at: paidAt, announced: true }]);
    const store = new SparkSyncStore(db);
    await expect(store.finalPaymentIds(ACCOUNT, ['p1', 'p2'])).resolves.toEqual(new Set(['p1']));
    expect(db.calls[0].params).toEqual([ACCOUNT, ['p1', 'p2']]);
    await expect(store.pendingPayments(ACCOUNT)).resolves.toEqual(
      new Map([['p1', { paidAt: paidAt.getTime(), announced: true }]]),
    );
    expect(db.calls[1]).toEqual({ sql: expect.stringContaining(`"status" = 'pending'`), params: [ACCOUNT] });
  });

  it('ends a pending payment, and says whether it still was one', async () => {
    const db = new RecordingDb(() => [{ id: 'p1' }]);
    await expect(new SparkSyncStore(db).endPayment(ACCOUNT, 'p1', 'failed')).resolves.toBe(true);
    expect(db.calls).toEqual([
      { sql: expect.stringContaining(`"status" = 'pending' RETURNING`), params: [ACCOUNT, 'p1', 'failed'] },
    ]);
    await expect(new SparkSyncStore(new RecordingDb(() => [])).endPayment(ACCOUNT, 'p1', 'completed')).resolves.toBe(
      false,
    );
  });

  it('answers whether a payment is pending or a send has no certain outcome', async () => {
    const db = new RecordingDb(() => [{ open: 1 }]);
    await expect(new SparkSyncStore(db).unsettled(ACCOUNT)).resolves.toBe(true);
    expect(db.calls).toEqual([
      { sql: expect.stringContaining(`"status" IN ('publishing', 'unknown')`), params: [ACCOUNT] },
    ]);
    await expect(new SparkSyncStore(new RecordingDb(() => [])).unsettled(ACCOUNT)).resolves.toBe(false);
  });
});
