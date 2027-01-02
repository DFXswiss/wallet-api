import type { Hex } from '../../../src/evm/evm-hex';
import { EvmStore } from '../../../src/sync/evm/evm-store';
import { RecordingDb } from '../support/fakes';

const hash = (byte: string): Hex => `0x${byte.repeat(32)}`;

/** The statements on a recorded database; what they do is tested in evm-store.db-spec.ts. */
function storeOn(answer: (sql: string) => unknown[] = () => []) {
  const db = new RecordingDb(answer);
  const transaction = jest.fn((work: (tx: RecordingDb) => Promise<unknown>) => work(db));
  return { db, transaction, store: new EvmStore(Object.assign(db, { transaction }) as never) };
}

describe('the EVM store', () => {
  it('reads heights as numbers, and null where nothing is stored', async () => {
    const empty = storeOn().store;
    expect(await empty.syncedAt('Base')).toBeNull();
    expect(await empty.newestCheckpoint('Base')).toBeNull();
    expect(await empty.checkpoints('Base')).toEqual([]);
    expect(await empty.unlinkedHeight('Base')).toBeNull();
    expect(await storeOn(() => [{ unlinked_height: null }]).store.unlinkedHeight('Base')).toBeNull();
    expect(await storeOn(() => [{ unlinked_height: '12' }]).store.unlinkedHeight('Base')).toBe(12);
    const time = new Date();
    const { store } = storeOn((sql) =>
      sql.includes('"synced_at"') ? [{ synced_at: time }] : [{ height: '12', hash: hash('aa') }],
    );
    expect(await store.syncedAt('Base')).toBe(time);
    expect(await store.newestCheckpoint('Base')).toEqual({ height: 12, hash: hash('aa') });
    expect(await store.checkpoints('Base')).toEqual([{ height: 12, hash: hash('aa') }]);
  });

  it('stores a head in one transaction, and in a reorg marks the payments before it and takes the blocks back in it', async () => {
    const { db, store, transaction } = storeOn();
    const head = { height: 9, hash: hash('99'), time: new Date(0) };
    const anchor = { height: 5, hash: hash('55'), time: new Date(0) };
    await store.saveHead('Base', 900008453n, head, { forkHeight: null, anchor });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(db.calls.map(({ sql, params }) => [sql.split(' "')[0], params])).toEqual([
      ['INSERT INTO', ['Base', 5, hash('55')]],
      ['INSERT INTO', ['Base', 9, hash('99')]],
      ['INSERT INTO', ['Base', '900008453', 9, hash('99'), head.time, null, null]],
    ]);
    db.calls.length = 0;
    const change = { forkHeight: 7, anchor: null as null, checkedAt: '2026-01-01', unlinkedTo: 5 };
    await store.saveHead('Base', 900008453n, head, change);
    expect(transaction).toHaveBeenCalledTimes(3);
    expect(db.calls.at(-1).params.slice(-2)).toEqual([5, '2026-01-01']);
    // The checkpoints go first: what an account job still writes waits for them, or finds its block gone.
    const statement = /(DELETE FROM|UPDATE|INSERT INTO|FROM) "(\w+)"/;
    expect(db.calls.map(({ sql, params }) => [...statement.exec(sql).slice(1), params.slice(0, 2)])).toEqual([
      // In a transaction of its own: nobody is told later of a payment because of all that follows.
      ['INSERT INTO', 'evm_payment_roll_back', ['Base', 7]],
      // Waited for first, so what was added meanwhile is seen by the next statement.
      ['FROM', 'evm_block', ['Base', 7]],
      ['DELETE FROM', 'evm_block', ['Base', 7]],
      // Again, for what the old head stored meanwhile. Their versions are written after the head is stored.
      ['INSERT INTO', 'evm_payment_roll_back', ['Base', 7]],
      ['DELETE FROM', 'evm_transfer', ['Base', 7]],
      ['UPDATE', 'evm_transaction', ['Base', 7]],
      ['UPDATE', 'evm_address', ['Base', 7]],
      ['INSERT INTO', 'evm_block', ['Base', 9]],
      ['INSERT INTO', 'evm_chain_head', ['Base', '900008453']],
    ]);
  });

  it('stores fees as whole numbers of any size and prunes by age and depth', async () => {
    const { db, store } = storeOn();
    await store.saveFees('Base', { baseFee: 10n ** 30n, slow: 1n, normal: 2n, fast: 3n }, 4n);
    await store.pruneCheckpoints('Base', 30);
    expect(db.calls.map((call) => call.params)).toEqual([
      ['Base', (10n ** 30n).toString(), '1', '2', '3', '4'],
      ['Base', 24, 30],
    ]);
  });
});
