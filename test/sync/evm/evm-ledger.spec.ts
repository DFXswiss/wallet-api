import type { Hex } from '../../../src/evm/evm-hex';
import { MAX_EVM_VERSIONS } from '../../../src/evm/evm-payment-states';
import { EvmPayments1799580060000 } from '../../../src/migrations/1799580060000-EvmPayments';
import { EvmAccountStore, EvmSnapshot } from '../../../src/sync/evm/evm-account-store';
import {
  ADJUST_AFTER_MS,
  EvmMovement,
  EvmStoredTransaction,
  feeMovement,
  indexedMovement,
  nativeMovement,
  replaceAdjustments,
  settle,
  tokenMovement,
  withReceipts,
} from '../../../src/sync/evm/evm-ledger';
import { STATES_ABOVE_PAGE, rollBackAccounts, saveMovements } from '../../../src/sync/evm/evm-ledger-store';
import { EvmPaymentSyncStore } from '../../../src/sync/evm/evm-payment-store';
import {
  PAYMENT_BLOCK_COLUMNS,
  ROLL_BACK_PAYMENTS,
  changeVersions,
  markRollBack,
  readVersions,
  takeBackPart,
} from '../../../src/sync/evm/evm-payment-versions';
import type { EvmIndexedTransfer } from '../../../src/sync/evm/evm-provider';
import { RecordingDb } from '../support/fakes';
import { simulatedRegistry } from './support/accounts.fixtures';

const REGISTRY = simulatedRegistry('Ethereum');
const [TOKEN] = [...REGISTRY.tokens.keys()];
const ME: Hex = `0x${'a1'.repeat(20)}`;
const OTHER: Hex = `0x${'b0'.repeat(20)}`;
const HASH: Hex = `0x${'cd'.repeat(32)}`;
const TIME = new Date('2026-12-30T10:00:00Z');

const event = (fields: object) => ({
  contract: TOKEN,
  from: OTHER,
  to: ME,
  value: 7n,
  hash: HASH,
  logIndex: 3,
  height: 9,
  ...fields,
});

const transaction = (fields: Partial<EvmStoredTransaction> = {}): EvmStoredTransaction => ({
  hash: HASH,
  height: 9,
  time: TIME,
  from: ME,
  to: OTHER,
  success: true,
  fee: 11n,
  l1Fee: 1n,
  feeKnown: true,
  ...fields,
});

describe('the ledger of an EVM address', () => {
  it('reads a Transfer event from the side of the address', () => {
    const id = `${HASH}:log:3`;
    const base = { id, hash: HASH, assetId: REGISTRY.tokens.get(TOKEN), kind: 'token', height: 9, time: TIME };
    expect(tokenMovement(ME, event({}), TIME, REGISTRY)).toEqual({ ...base, amount: 7n, counterparty: OTHER });
    expect(tokenMovement(OTHER, event({}), TIME, REGISTRY)).toEqual({ ...base, amount: -7n, counterparty: ME });
    // To itself: nothing moves, and it stays visible.
    expect(tokenMovement(ME, event({ from: ME }), TIME, REGISTRY)).toEqual({ ...base, amount: 0n, counterparty: ME });
  });

  it('knows no token but those of the registry, and no transfer of nothing', () => {
    expect(tokenMovement(ME, event({ contract: OTHER }), TIME, REGISTRY)).toBeNull();
    expect(tokenMovement(ME, event({ value: 0n }), TIME, REGISTRY)).toBeNull();
  });

  it('takes an entry of the index for the same transfer as its event', () => {
    const entry = { ...event({}), id: 'index-id', kind: 'token', time: TIME } as unknown as EvmIndexedTransfer;
    expect(indexedMovement(ME, entry, REGISTRY)).toEqual(tokenMovement(ME, event({}), TIME, REGISTRY));
    const native = { ...entry, kind: 'internal', contract: null, logIndex: null } as unknown as EvmIndexedTransfer;
    expect(indexedMovement(ME, native, REGISTRY)).toMatchObject({
      id: 'index-id',
      kind: 'internal',
      assetId: 'Ethereum:ETH',
      amount: 7n,
    });
    expect(indexedMovement(ME, { ...native, value: 0n }, REGISTRY)).toBeNull();
  });

  it('takes an entry of the index for the same native transfer as the transaction in its block', () => {
    const sent = { hash: HASH, from: OTHER, to: ME, value: 7n, height: 9, time: TIME };
    const movement = nativeMovement(ME, sent, REGISTRY);
    expect(movement).toMatchObject({ id: `${HASH}:external`, kind: 'native', amount: 7n, counterparty: OTHER });
    const entry = { ...sent, id: 'another-id', kind: 'native' as const, contract: null as Hex | null };
    expect(indexedMovement(ME, { ...entry, logIndex: null }, REGISTRY)).toEqual(movement);
    expect(nativeMovement(ME, { ...sent, value: 0n }, REGISTRY)).toBeNull();
  });

  it('charges a fee to the one who sent, and drops what a reverted transaction announced', () => {
    expect(feeMovement(OTHER, transaction(), REGISTRY)).toBeNull();
    const fee = { id: `${HASH}:fee`, kind: 'fee', amount: -11n, counterparty: null as Hex | null };
    const moved = tokenMovement(ME, event({ from: ME, to: OTHER }), TIME, REGISTRY);
    expect(withReceipts(ME, [moved], [transaction()], REGISTRY)).toEqual([moved, expect.objectContaining(fee)]);
    expect(withReceipts(ME, [moved], [transaction({ success: false })], REGISTRY)).toEqual([
      expect.objectContaining(fee),
    ]);
  });

  describe('a difference between balance and ledger', () => {
    const at = (ms: number, height = 100 + ms) => ({ height, hash: HASH, time: new Date(TIME.getTime() + ms) });
    const known = { amount: 5n, height: 100, since: TIME };

    it('is remembered, and an adjustment once it stayed the same for ten minutes', () => {
      expect(settle('x', 0n, known, at(1), true)).toEqual({ open: null, adjustment: null });
      expect(settle('x', 5n, null, at(0), true)).toEqual({ open: known, adjustment: null });
      expect(settle('x', 5n, known, at(ADJUST_AFTER_MS - 1), true)).toEqual({ open: known, adjustment: null });
      // The index was not asked: it may still name the transfer.
      expect(settle('x', 5n, known, at(ADJUST_AFTER_MS), false)).toEqual({ open: known, adjustment: null });
      expect(settle('x', 5n, known, at(ADJUST_AFTER_MS), true)).toEqual({
        open: null,
        adjustment: {
          id: 'adjustment:x:100',
          hash: null,
          assetId: 'x',
          kind: 'adjustment',
          amount: 5n,
          counterparty: null,
          height: 100,
          time: TIME,
        },
      });
    });

    it('starts again when it changes, or when the chain went back below it', () => {
      const later = at(ADJUST_AFTER_MS);
      const again = { height: later.height, since: later.time };
      expect(settle('x', 6n, known, later, true)).toEqual({ open: { ...again, amount: 6n }, adjustment: null });
      const back = at(ADJUST_AFTER_MS, 99);
      expect(settle('x', 5n, known, back, true).open).toEqual({ amount: 5n, height: 99, since: back.time });
    });
  });

  it('takes a transfer found later out of the first adjustment at or above its block', () => {
    const adjustments = [
      { id: 'b', assetId: 'x', amount: 10n, height: 200 },
      { id: 'a', assetId: 'x', amount: 5n, height: 100 },
      { id: 'c', assetId: 'y', amount: 1n, height: 300 },
    ];
    const found = (assetId: string, amount: bigint, height: number) => ({ assetId, amount, height }) as EvmMovement;
    expect(replaceAdjustments(adjustments, [])).toEqual([]);
    const changed = replaceAdjustments(adjustments, [
      found('x', 5n, 100),
      found('x', 3n, 101),
      found('x', 1n, 200),
      // Above every adjustment of its asset: it stands on its own.
      found('x', 9n, 201),
    ]);
    expect(changed).toEqual([
      { id: 'a', assetId: 'x', amount: 0n, height: 100 },
      { id: 'b', assetId: 'x', amount: 6n, height: 200 },
    ]);
    expect(adjustments[0].amount).toBe(10n);
  });
});

/** The statements on a recorded database; what they do is tested in evm-accounts.db-spec.ts. */
describe('the statements of the account data', () => {
  const head = { height: 9, hash: HASH, time: TIME };

  function storeOn(answer: (sql: string) => unknown[] = () => []) {
    const db = new RecordingDb(answer);
    const transaction = (work: (tx: RecordingDb) => Promise<unknown>) => work(db);
    return { db, store: new EvmAccountStore(Object.assign(db, { transaction }) as never) };
  }

  it('store nothing when the block a run read at is not stored anymore', async () => {
    const { db, store } = storeOn();
    expect(await store.saveSnapshots('Ethereum', head, REGISTRY, [])).toBe(false);
    expect(await store.saveChecked('Ethereum', head, { changed: [ME], unchanged: [], sent: [] })).toBe(false);
    expect(await store.saveHistory('Ethereum', ME, head, { transactions: [], movements: [] })).toBe(false);
    expect(db.calls).toHaveLength(3);
    for (const { sql, params } of db.calls) {
      expect(sql).toContain('FOR SHARE');
      expect(params).toEqual(['Ethereum', 9, HASH]);
    }
  });

  it('need the native coin in the registry', async () => {
    const { store } = storeOn((sql) => (sql.includes('wallet_asset') ? [{ id: 'x', contract: TOKEN }] : []));
    await expect(store.registry('Base')).rejects.toThrow('Base: the registry has no native coin');
  });

  it('say null where nothing is stored', async () => {
    const { store } = storeOn();
    expect(await store.head('Base')).toBeNull();
    expect(await store.nextHistory('Base', '', 'old')).toBeNull();
    expect(await store.ledger('Base', ME)).toEqual(new Map());
  });

  it('keep amounts of any size as whole numbers', async () => {
    const db = new RecordingDb();
    const amount = 10n ** 60n + 1n;
    await saveMovements(
      db,
      'Ethereum',
      ME,
      [transaction({ fee: amount })],
      [{ ...tokenMovement(ME, event({}), TIME, REGISTRY), amount }],
    );
    expect(db.calls).toHaveLength(2);
    for (const { params } of db.calls) {
      expect(params.at(-1)).toContain(`"${amount}"`);
    }
  });

  it('take a reorg back in parts, until a part is not full', async () => {
    const counts = [2_000, 3, 0, 2_000, 2_000, 1];
    const db = new RecordingDb((sql) => (sql.startsWith('WITH') ? [{ count: counts.shift() }] : []));
    await rollBackAccounts(db, 'Base', 50);
    expect(db.calls.map(({ sql }) => /(DELETE FROM|UPDATE|FROM) "(\w+)"/.exec(sql)[2])).toEqual([
      // One statement marks the payments, by the nonces of the addresses too, which go last.
      'evm_outgoing_transaction',
      'evm_transfer',
      'evm_transfer',
      'evm_transaction',
      'evm_address',
      'evm_address',
      'evm_address',
    ]);
    expect(db.calls.every(({ params }) => params[1] === 50)).toBe(true);
    // The head writes no version, however many there are.
    expect(db.calls.filter(({ sql }) => sql.includes('UPDATE "evm_outgoing_transaction"'))).toEqual([]);
  });

  it('lock the addresses in one order, whoever writes several of them', async () => {
    const { db, store } = storeOn((sql) => (sql.includes('FOR SHARE') ? [{}] : []));
    await rollBackAccounts(db, 'Base', 50);
    await store.takeRequests('Base');
    await store.makeDue('Base', [ME, OTHER]);
    await store.markSent('Base', new Map([[ME, 9]]));
    await store.reopenHistories('Base', 5);
    await store.saveChecked('Base', head, { changed: [OTHER], unchanged: [ME], sent: [] });
    const writes = db.calls.filter(({ sql }) => /UPDATE "evm_address"/.test(sql));
    const isOrdered = ({ sql }: { sql: string }) => /ORDER BY (e\.)?"address"[^)]*FOR UPDATE/.test(sql);
    // The last two come behind a statement that locks the addresses of both.
    expect(writes.map(isOrdered)).toEqual([true, true, true, true, true, false, false]);
    const at = db.calls.indexOf(writes[5]);
    expect([isOrdered(db.calls[at - 1]), db.calls[at - 1].params]).toEqual([true, ['Base', [OTHER, ME]]]);
    // A roll-back finds an address by either height in the same statement.
    expect(writes[0].sql).toContain('("synced_height" > $2 OR "chain_nonce_height" > $2)');
  });

  it('store the snapshots of several addresses in the order of the addresses', async () => {
    const { db, store } = storeOn((sql) => (sql.includes('FOR SHARE') ? [{}] : []));
    const snapshots = [OTHER, ME].map((address) => ({ address }) as EvmSnapshot);
    await store.saveSnapshots('Base', head, REGISTRY, snapshots);
    expect(db.calls.slice(1).map(({ params }) => params[1])).toEqual([ME, OTHER]);
  });

  it('know every column of a payment a block can set', async () => {
    const created: string[] = [];
    await new EvmPayments1799580060000().up({ query: async (sql: string) => void created.push(sql) } as never);
    const table = created.find((sql) => sql.startsWith('CREATE TABLE "evm_outgoing_transaction"'));
    const columns = [...table.matchAll(/"(\w*height)" bigint/g)].map(([, column]) => column);
    expect(Object.values(PAYMENT_BLOCK_COLUMNS).flat().sort()).toEqual(columns.sort());
  });

  /** A database with these payments marked, each with its versions. */
  function marked(payments: Record<string, object[]>, forkHeight = 50) {
    const waiting = new Set(Object.keys(payments));
    const db = new RecordingDb((sql, params) => {
      const asked = () => (JSON.parse(`${params[1]}`) as { nonce: string }[]).map(({ nonce }) => nonce);
      if (sql.includes('AS "forkHeight"')) {
        const of = sql.includes('LIMIT') ? [...waiting].slice(0, ROLL_BACK_PAYMENTS) : asked();
        return of.filter((nonce) => waiting.has(nonce)).map((nonce) => ({ from: ME, nonce, forkHeight }));
      }
      if (sql.startsWith('DELETE')) {
        asked().forEach((nonce) => waiting.delete(nonce));
        return [];
      }
      return sql.includes('AS "endedHeight"') ? asked().flatMap((nonce) => payments[nonce]) : [];
    });
    const written = () =>
      db.calls
        .filter(({ sql }) => sql.startsWith('UPDATE "evm_outgoing_transaction"'))
        .map(({ params }) => JSON.parse(`${params[0]}`));
    return { db, waiting, written };
  }
  const version = (nonce: number, at: number, rest: object) => ({
    id: `${nonce * 100 + at}`,
    from: ME,
    nonce: `${nonce}`,
    version: at,
    sent: true,
    height: null as string | null,
    endedHeight: '60',
    ...rest,
  });

  // What the statements do is tested in evm-payments.db-spec.ts, for each column too.
  it.each(Object.values(PAYMENT_BLOCK_COLUMNS).flat())('find a payment by its %s above the block', async (column) => {
    const db = new RecordingDb();
    await markRollBack(db, 'Base', 50);
    expect(db.calls).toHaveLength(1);
    const [decided, noted] = db.calls[0].sql.split('UNION');
    const isNoted = PAYMENT_BLOCK_COLUMNS.noted.some((each) => each === column);
    expect([decided, noted].map((sql) => sql.includes(`o."${column}" > $2::bigint`))).toEqual([!isNoted, isNoted]);
    const { db: back } = marked({ 1: [version(1, 0, { status: 'broadcast', height: '60' })] });
    await takeBackPart(back, 'Base');
    const write = back.calls.find(({ sql }) => sql.startsWith('UPDATE'));
    expect(write.sql.includes(`"${column}" = CASE WHEN o."${column}" > v."forkHeight" THEN NULL`)).toBe(isNoted);
  });

  it('are taken up for a look only while the head of the run is on the chain', async () => {
    const head = { height: 60, hash: HASH, time: TIME };
    for (const isThere of [false, true]) {
      const db = new RecordingDb((sql) => (sql.includes('FROM "evm_block"') && isThere ? [{}] : []));
      const transaction = <T>(work: (tx: RecordingDb) => Promise<T>) => work(db);
      const store = new EvmPaymentSyncStore({ query: db.query.bind(db), transaction } as never);
      expect(await store.takeDue('Base', head, 50, 5_000, 10)).toEqual([]);
      expect(db.calls[0].params).toEqual(['Base', 60, HASH]);
      expect(db.calls.slice(1).map(({ sql }) => sql.startsWith('WITH due'))).toEqual(isThere ? [true] : []);
      // True: nothing was followed, and the run has to begin again with the head there is then.
      db.calls.splice(0);
      expect(await store.followBlocks('Base', head, 50)).toBe(!isThere);
      expect(db.calls).toHaveLength(isThere ? 3 : 1);
      // Neither waits for a reorg that is taking the head.
      expect(db.calls[0].sql).toContain('FOR SHARE SKIP LOCKED');
    }
  });

  it('takes back as many payments at once as a part has, with no more versions than these can have', async () => {
    const full = (nonce: number, count: number) =>
      Array.from({ length: count }, (_, at) => version(nonce, at, { status: 'replaced' }));
    const payments = Object.fromEntries(
      Array.from({ length: ROLL_BACK_PAYMENTS + 1 }, (_, nonce) => [nonce, full(nonce, MAX_EVM_VERSIONS - 1)]),
    );
    const { db, waiting, written } = marked(payments);
    // Another version is queued once the payments of the part are chosen: it is written too, and the bound still holds.
    const query = db.query.bind(db);
    jest.spyOn(db, 'query').mockImplementation(async (sql, params) => {
      const rows = await query(sql, params);
      if (sql.includes('SKIP LOCKED')) {
        payments[0].push(...full(0, MAX_EVM_VERSIONS).slice(payments[0].length));
      }
      return rows as never;
    });
    expect(await takeBackPart(db, 'Base')).toBe(ROLL_BACK_PAYMENTS);
    expect(waiting.size).toBe(1);
    expect(await takeBackPart(db, 'Base')).toBe(1);
    expect(await takeBackPart(db, 'Base')).toBe(0);
    const counts = written().map(({ length }) => length);
    expect(counts).toEqual([ROLL_BACK_PAYMENTS * (MAX_EVM_VERSIONS - 1) + 1, MAX_EVM_VERSIONS - 1]);
    expect(counts.every((count) => count <= ROLL_BACK_PAYMENTS * MAX_EVM_VERSIONS)).toBe(true);
  });

  it('takes a payment back before anything else is stored of it, and a mark goes with what it stands for', async () => {
    const { db, waiting, written } = marked({ 1: [version(1, 0, { status: 'confirmed', height: '60' })] });
    await changeVersions(db, 'Base', [{ from: ME, nonce: '1' }], (versions) => ({ versions, due: () => undefined }));
    expect(written()).toMatchObject([[{ status: 'broadcast', height: null, endedHeight: null, forkHeight: 50 }]]);
    expect(waiting.size).toBe(0);
    // The mark is locked before the versions, and the versions are read again once they are taken back.
    const steps = db.calls.map(({ sql }) => /^(SELECT r|SELECT o|UPDATE|DELETE)/.exec(sql)[1]);
    expect(steps).toEqual(['SELECT r', 'SELECT o', 'UPDATE', 'DELETE', 'SELECT o']);
  });

  it('starts no send of a payment that waits for its roll-back, and only follows it', async () => {
    for (const isMarked of [true, false]) {
      const own = version(1, 0, { status: 'queued', sent: false, endedHeight: null, sends: 0, sendingMs: 0 });
      const db = new RecordingDb((sql) =>
        sql.includes('AS "endedHeight"') ? [own] : sql.includes('"evm_payment_roll_back"') && isMarked ? [{}] : [],
      );
      const transaction = <T>(work: (tx: RecordingDb) => Promise<T>) => work(db);
      const store = new EvmPaymentSyncStore({ query: db.query.bind(db), transaction } as never);
      const payment = own as never;
      expect(await store.nextStep('Base', payment)).toBe(isMarked ? 'follow' : 'send');
      expect(await store.startSend('Base', payment)).toEqual(isMarked ? null : { number: 1, isAlone: true });
      expect(db.calls.some(({ sql }) => sql.includes('"sending_until" ='))).toBe(!isMarked);
    }
  });

  it('does not wait for a reorg with the lock of an address', async () => {
    const db = new RecordingDb();
    const transaction = <T>(work: (tx: RecordingDb) => Promise<T>) => work(db);
    const store = new EvmPaymentSyncStore({ query: db.query.bind(db), transaction } as never);
    const block = { height: 9, hash: HASH, provenBelow: HASH };
    expect(await store.replace('Base', head, { from: ME, nonce: '1' }, { hash: HASH, block })).toBe(false);
    expect(db.calls[1].sql).toContain('FOR SHARE SKIP LOCKED');
  });

  it('asks for no other estimate of a payment nobody waits for anymore, also when its funds have changed', async () => {
    const db = new RecordingDb();
    const transaction = <T>(work: (tx: RecordingDb) => Promise<T>) => work(db);
    const store = new EvmPaymentSyncStore({ query: db.query.bind(db), transaction } as never);
    expect(await store.saveEstimate('Base', { id: 'a', from: ME, nonce: '1' }, {} as never, {} as never)).toBe('ended');
    // The lock, and the look at the payment itself: the funds are not read.
    expect(db.calls).toHaveLength(2);
    expect(db.calls[1].sql).toMatch(/"state" = 'estimating' AND "expires_at" > clock_timestamp\(\)/);
  });

  it('locks the versions of a payment in the order of their ids as numbers', async () => {
    const db = new RecordingDb();
    await readVersions(db, 'Base', [{ from: ME, nonce: '1' }], true);
    expect(db.calls[0].sql).toMatch(/ORDER BY o\."id" FOR UPDATE$/);
  });

  it('take a payment back with every version the block had decided', async () => {
    const { db, written } = marked({
      1: [
        version(1, 0, { status: 'replaced' }),
        version(1, 1, { status: 'confirmed', height: '60' }),
        version(1, 2, { status: 'replaced', sent: false }),
      ],
      // Nothing of it was decided: only its notes go.
      2: [version(2, 0, { status: 'broadcast', height: '40', endedHeight: null })],
      // Ended by a block that is still there.
      3: [version(3, 0, { status: 'confirmed', height: '50', endedHeight: '50' })],
    });
    expect(await takeBackPart(db, 'Base')).toBe(3);
    // What a node has is looked for at once, and what never was sent is sent at once: each is due for its own job.
    const open = { height: null as null, endedHeight: null as null, isChanged: true, forkHeight: 50 };
    expect(written()).toEqual([
      [
        { id: '100', version: 0, status: 'broadcast', sent: true, ...open, lookMs: 0 },
        { id: '101', version: 1, status: 'broadcast', sent: true, ...open, lookMs: 0 },
        { id: '102', version: 2, status: 'queued', sent: false, ...open, sendMs: 0 },
        { id: '200', version: 0, status: 'broadcast', sent: true, ...open, height: 40, isChanged: false },
      ],
    ]);
  });

  it('take the states per address back in a reorg of Ethereum, each once and in the order of the addresses', async () => {
    const address = (index: number) => `0x${index.toString(16).padStart(40, '0')}`;
    // Newer states have the smaller addresses: the order they are read in is not the one they are written in.
    const states = Array.from({ length: STATES_ABOVE_PAGE + 1 }, (_, index) => ({
      height: String(51 + index),
      address: address(STATES_ABOVE_PAGE - index),
    }));
    const db = new RecordingDb((sql, [height]) =>
      sql.startsWith('SELECT')
        ? states
            .filter((state) => Number(state.height) > Number(height) - (height === '51' ? 1 : 0))
            .slice(0, STATES_ABOVE_PAGE)
        : [],
    );
    await rollBackAccounts(db, 'Ethereum', 50);
    const calls = db.calls.filter(({ sql }) => sql.includes('"deuro_frankencoin_account"'));
    const [reads, writes] = ['SELECT', 'UPDATE'].map((verb) => calls.filter(({ sql }) => sql.startsWith(verb)));
    const last = states[STATES_ABOVE_PAGE - 1];
    expect(reads.map(({ params }) => params)).toEqual([
      ['51', ''],
      [last.height, last.address],
    ]);
    const written = writes.map(({ params }) => params[0] as string[]);
    expect(written.map(({ length }) => length)).toEqual([2_000, 2_000, 2_000, 2_000, 2_000, 1]);
    expect(written.flat()).toEqual(Array.from({ length: STATES_ABOVE_PAGE + 1 }, (_, index) => address(index)));
  });

  it('keep an address due while a token could not be read, and do not call it explained', async () => {
    const HEAD = { height: 50, hash: HASH, time: TIME };
    const token = REGISTRY.tokens.get(TOKEN);
    const historyAt = '2026-01-01 00:00:00+00';
    for (const [amount, isIncomplete] of [
      [null, true],
      [0n, false],
    ] as const) {
      const { db, store } = storeOn((sql) => {
        if (sql.includes('FOR UPDATE')) {
          return [{ explained_height: '40', history_done: true, history_at: historyAt }];
        }
        return sql.includes('FOR SHARE') ? [{}] : [];
      });
      const snapshot: EvmSnapshot = {
        address: ME,
        historyAt,
        nonce: 1,
        balances: new Map([
          [REGISTRY.native, 0n],
          [token, amount],
        ]),
        transactions: [],
        movements: [],
        gone: [],
        waiting: false,
        hasMoreLost: false,
        index: 'notAsked',
        lacksSent: 0,
        toHistory: false,
      };
      expect(await store.saveSnapshots('Ethereum', HEAD, REGISTRY, [snapshot])).toBe(true);
      const { sql, params } = db.calls.at(-1);
      expect(sql).toMatch(
        /"due_at" = [^]*WHEN \$16::boolean THEN [^]*ELSE now\(\) \+ [^]*CASE WHEN \$8 AND EXISTS \([^]*last_requested_at[^]*"incomplete_reads" = [^]*WHEN \$8 THEN "incomplete_reads" \+ 1/,
      );
      const explained = isIncomplete ? 40 : 50;
      // Then: a look, pending, answered by the index, held.
      expect(params.slice(3)).toEqual([
        50,
        explained,
        null,
        false,
        isIncomplete,
        0,
        false,
        null,
        null,
        false,
        false,
        false,
        false,
      ]);
      // Each of them is a parameter of its own.
      expect(sql).toContain('"index_answered" = "index_answered" OR $15::boolean,');
      expect(sql).toContain('coalesce($11::bigint, "nonce")');
    }
  });

  // Which adjustments count is tested in evm-accounts.db-spec.ts.
  it.each([
    ['Ethereum', 0, undefined, 2],
    ['Ethereum', 60_000, 30_000, 90],
    // Without an index of internal transfers, a look has a use only when the difference is to become an adjustment.
    ['Arbitrum', 0, undefined, 600],
    ['Arbitrum', 60_000, Infinity, 540],
    ['Optimism', ADJUST_AFTER_MS, 30_000, 90],
  ] as const)(
    'on %s make a difference that is %d ms old, looked at %p ms ago, due after %d s',
    async (network, age, lookedAgo, seconds) => {
      const HEAD = { height: 90, hash: HASH, time: new Date(TIME.getTime() + age) };
      const { db, store } = storeOn((sql) => {
        if (sql.includes('FOR UPDATE')) {
          return [{ explained_height: '40', nonce_height: '30', history_done: true, history_at: null }];
        }
        if (sql.includes('"unexplained" IS NOT NULL')) {
          return [{ asset_id: REGISTRY.native, unexplained: '7', height: '80', since: TIME }];
        }
        return sql.includes('FOR SHARE') ? [{}] : [];
      });
      const snapshot: EvmSnapshot = {
        address: ME,
        historyAt: null,
        nonce: 5,
        balances: new Map([[REGISTRY.native, 7n]]),
        transactions: [],
        movements: [],
        gone: [],
        waiting: false,
        hasMoreLost: false,
        index: 'notAsked',
        lookedAgo,
        lacksSent: 0,
        toHistory: false,
      };
      expect(await store.saveSnapshots(network, HEAD, REGISTRY, [snapshot])).toBe(true);
      expect(db.calls.at(-1).params[5]).toBe(seconds);
    },
  );

  it.each([
    [1, 1, undefined, false],
    [2, 1, undefined, true],
    [2, 2, { nonce: 4, height: 31 }, false],
    [1, 0, undefined, true],
  ])('hold against %i missing payments %i adjustments, one each', async (missing, adjusted, sentUpTo, lacksSent) => {
    const HEAD = { height: 90, hash: HASH, time: TIME };
    const historyAt = '2026-01-01 00:00:00+00';
    const { db, store } = storeOn((sql) => {
      if (sql.includes('FOR UPDATE')) {
        return [{ explained_height: '40', nonce_height: '30', history_done: true, history_at: historyAt }];
      }
      if (sql.includes('count(*)')) {
        return [{ count: `${adjusted}` }];
      }
      return sql.includes('FOR SHARE') ? [{}] : [];
    });
    const snapshot: EvmSnapshot = {
      address: ME,
      historyAt,
      nonce: 5,
      balances: new Map([[REGISTRY.native, 0n]]),
      transactions: [],
      movements: [],
      gone: [],
      waiting: false,
      hasMoreLost: false,
      index: 'asked',
      lacksSent: missing,
      sentUpTo,
      toHistory: false,
    };
    expect(await store.saveSnapshots('Ethereum', HEAD, REGISTRY, [snapshot])).toBe(true);
    const found = [sentUpTo?.nonce ?? null, sentUpTo?.height ?? null];
    // No look and nothing pending; the index answered, and nothing is held.
    const { sql: written, params } = db.calls.at(-1);
    expect(params.slice(9)).toEqual([lacksSent, ...found, false, false, true, false]);
    // What is missing holds back the explained nonce alone: the one of the chain is stored beside it, for the payments.
    expect(written).toContain('"nonce" = CASE WHEN $10 THEN coalesce($11::bigint, "nonce") ELSE $3 END');
    expect(written).toContain('"chain_nonce" = CASE WHEN "chain_nonce_height" > $4 THEN "chain_nonce" ELSE $3 END');
    expect(params.slice(2, 4)).toEqual([5, 90]);
    // Above the last block up to which every payment is known.
    const counted = db.calls.find(({ sql }) => sql.includes('count(*)'));
    expect(counted.params).toEqual(['Ethereum', ME, REGISTRY.native, sentUpTo?.height ?? 30]);
  });

  it('ask again for what a reorg took out of its block, also when somebody else paid it', async () => {
    const reorg = new RecordingDb(() => [{ count: 0 }]);
    await rollBackAccounts(reorg, 'Ethereum', 50);
    // The statement that removes the transfers notes whose they were.
    expect(reorg.calls[1].sql).toMatch(/DELETE FROM "evm_transfer"[^]*UPDATE "evm_transaction"[^]*"moved" = coalesce/);
    const { db, store } = storeOn(() => [{ hash: HASH }]);
    expect(await store.withoutBlock('Ethereum', ME, 5)).toEqual({ hashes: [HASH], more: false });
    expect(db.calls[0].sql).toContain('("from" = $2 OR "moved" @> ARRAY[$2]::text[])');
    // One more than asked for tells that there are more.
    expect(db.calls[0].params).toEqual(['Ethereum', ME, 6]);
    expect(await store.withoutBlock('Ethereum', ME, 0)).toEqual({ hashes: [], more: true });
    // In a block again: the note goes.
    const found = new RecordingDb();
    await saveMovements(found, 'Ethereum', ME, [transaction({ from: OTHER })], []);
    expect(found.calls[0].sql).toContain('"moved" = NULL');
  });
});
