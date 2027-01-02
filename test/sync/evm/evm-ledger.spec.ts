import type { Hex } from '../../../src/evm/evm-hex';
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
    const counts = [1_000, 3, 0, 1_000, 1_000, 1];
    const db = new RecordingDb(() => [{ count: counts.shift() }]);
    await rollBackAccounts(db, 'Base', 50);
    // The addresses first: every other write holds the row of its address before it changes a transfer.
    expect(db.calls.map(({ sql }) => /(DELETE FROM|UPDATE) "(\w+)"/.exec(sql)[2])).toEqual([
      'evm_address',
      'evm_address',
      'evm_transfer',
      'evm_transaction',
      'evm_transaction',
      'evm_transaction',
    ]);
    expect(db.calls.every(({ params }) => params[1] === 50)).toBe(true);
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
    expect(written.map(({ length }) => length)).toEqual([...Array.from({ length: 10 }, () => 1_000), 1]);
    expect(written.flat()).toEqual(Array.from({ length: STATES_ABOVE_PAGE + 1 }, (_, index) => address(index)));
  });

  it.each([
    ['Ethereum', [[[ME]]]],
    ['Base', []],
  ] as const)(
    'take on %s the lock of an address before they write its balances, and keep a zero of FPS',
    async (network, held) => {
      const { db, store } = storeOn((sql) => {
        if (sql.includes('FOR UPDATE')) {
          return [{ explained_height: '4', nonce_height: '4', history_done: true, history_at: null }];
        }
        return sql.includes('FOR SHARE') ? [{}] : [];
      });
      const snapshot: EvmSnapshot = {
        address: ME,
        historyAt: null,
        nonce: 1,
        balances: new Map([
          [REGISTRY.native, 0n],
          ['Ethereum:FPS', 0n],
          [REGISTRY.tokens.get(TOKEN), 0n],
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
      expect(await store.saveSnapshots(network, head, REGISTRY, [snapshot])).toBe(true);
      const { params } = db.calls.find(({ sql }) => sql.includes('INSERT INTO "evm_balance"'));
      expect(JSON.parse(params[2] as string).map(({ asset }: { asset: string }) => asset)).toEqual([
        REGISTRY.native,
        'Ethereum:FPS',
      ]);
      const isHeld = ({ sql }: { sql: string }) => sql.includes('pg_advisory_xact_lock');
      expect(db.calls.filter(isHeld).map(({ params }) => params)).toEqual(held);
      // After the checkpoint and the row of the address, as a wallet-sync of before, whose triggers take it.
      expect(db.calls.findIndex(({ sql }) => sql.includes('FOR UPDATE'))).toBe(1);
      expect(db.calls.findIndex(isHeld)).toBe(held.length > 0 ? 2 : -1);
    },
  );

  it('keep an address due while a token could not be read, and do not call it explained', async () => {
    const HEAD = { height: 50, hash: HASH, time: TIME };
    const token = REGISTRY.tokens.get(TOKEN);
    const historyAt = '2026-01-01 00:00:00+00';
    for (const [amount, isIncomplete, index] of [
      [null, true, 'notAsked'],
      [0n, false, 'notAsked'],
      // The look at the index is open: it counts once that ends, but the token is missing already.
      [null, true, 'pending'],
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
        index,
        lacksSent: 0,
        toHistory: false,
      };
      expect(await store.saveSnapshots('Ethereum', HEAD, REGISTRY, [snapshot])).toBe(true);
      const { sql, params } = db.calls.at(-1);
      expect(sql).toMatch(
        /"due_at" = [^]*WHEN \$16::boolean THEN [^]*ELSE now\(\) \+ [^]*CASE WHEN \$8 AND EXISTS \([^]*last_requested_at[^]*"incomplete_reads" = [^]*WHEN \$8 THEN "incomplete_reads" \+ 1/,
      );
      const explained = isIncomplete ? 40 : 50;
      const isPending = index === 'pending';
      // Then: a look, pending, answered by the index, held.
      expect(params.slice(3)).toEqual([
        50,
        explained,
        isPending ? expect.any(Number) : null,
        false,
        isIncomplete,
        0,
        false,
        null,
        null,
        false,
        isPending,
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
    expect(db.calls.at(-1).params.slice(9)).toEqual([lacksSent, ...found, false, false, true, false]);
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
