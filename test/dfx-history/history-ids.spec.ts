import { DataSource } from 'typeorm';
import { HistoryIdModule } from '../../src/dfx-history/history-id.module';
import {
  HISTORY_ID_ATTEMPTS,
  HistoryIds,
  OPAQUE_HISTORY_ID,
  chainEntryKey,
  newHistoryId,
} from '../../src/dfx-history/history-ids';
import { featuresWith } from '../wallet-features.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';
const TXID = 'ab'.repeat(32);

type Row = { account: string; key: string; id: string };

/**
 * A stand-in for the two tables HistoryIds reads and writes: `wallet_history_id` (with its primary key and the unique
 * id, so an insert that hits either is skipped as ON CONFLICT DO NOTHING does) and the ids of `wallet_history_entry`
 * that answer a chain transaction. The real tables are tested in test/sync/dfx/history-ids.db-spec.ts.
 */
function fakeDb(entryRows: { id: string }[] = []) {
  const rows: Row[] = [];
  const query = jest.fn(async (sql: string, params: unknown[]) => {
    if (sql.startsWith('INSERT INTO "wallet_history_id"')) {
      const [account, keys, ids] = params as [string, string[], string[]];
      keys.forEach((key, index) => {
        const taken = rows.some((row) => (row.account === account && row.key === key) || row.id === ids[index]);
        if (!taken) {
          rows.push({ account, key, id: ids[index] });
        }
      });
      return [];
    }
    if (sql.includes('"entry_key" = ANY')) {
      const [account, keys] = params as [string, string[]];
      return rows
        .filter((row) => row.account === account && keys.includes(row.key))
        .map((row) => ({ entry_key: row.key, id: row.id }));
    }
    if (sql.includes('FROM "wallet_history_id"')) {
      const [account, id] = params as [string, string];
      return rows.filter((row) => row.account === account && row.id === id).map((row) => ({ entry_key: row.key }));
    }
    return entryRows;
  });
  return { rows, query, db: { query } as unknown as DataSource };
}

const on = () => featuresWith({ opaqueHistoryIds: true });
const off = () => featuresWith({ opaqueHistoryIds: false });

describe('opaque history ids', () => {
  it('draws random URL-safe ids of 16 bytes that never repeat', () => {
    const drawn = new Set(Array.from({ length: 1000 }, () => newHistoryId()));
    expect(drawn.size).toBe(1000);
    for (const id of drawn) {
      expect(id).toMatch(OPAQUE_HISTORY_ID);
      expect(Buffer.from(id.slice(2), 'base64url')).toHaveLength(16);
    }
  });

  it('names a chain transaction by the key the sync service gives its entry', () => {
    expect(chainEntryKey('Bitcoin', TXID)).toBe(`c-Bitcoin-${TXID}`);
  });

  it('follows the switch', () => {
    expect(new HistoryIds(fakeDb().db, on()).enabled).toBe(true);
    expect(new HistoryIds(fakeDb().db, off()).enabled).toBe(false);
  });

  it('adds an id once per account and key, and answers the stored one after that', async () => {
    const { rows, query, db } = fakeDb();
    const ids = new HistoryIds(db, on());
    const first = await ids.ids(ACCOUNT, ['d-B1', 'c-Bitcoin-1', 'd-B1']);
    expect([...first.keys()].sort()).toEqual(['c-Bitcoin-1', 'd-B1']);
    expect(rows).toHaveLength(2);
    // The keys go in in key order, whatever order the caller names them in (no deadlock of two concurrent reads).
    const insert = query.mock.calls.find(([sql]) => sql.startsWith('INSERT')) as [string, unknown[]];
    expect(insert[0]).toContain('ORDER BY "key"');
    expect(insert[1][1]).toEqual(['c-Bitcoin-1', 'd-B1']);
    const again = await ids.ids(ACCOUNT, ['c-Bitcoin-1', 'd-B1']);
    expect(again.get('d-B1')).toBe(first.get('d-B1'));
    expect(again.get('c-Bitcoin-1')).toBe(first.get('c-Bitcoin-1'));
    // Another account gets its own id for the same key.
    const other = await ids.ids(OTHER, ['d-B1']);
    expect(other.get('d-B1')).not.toBe(first.get('d-B1'));
    // Nothing to name reads nothing.
    query.mockClear();
    expect((await ids.ids(ACCOUNT, [])).size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  it('draws again when a drawn id is taken, and fails after the last attempt', async () => {
    const { rows, db } = fakeDb();
    const ids = new HistoryIds(db, on());
    const taken = (await ids.ids(OTHER, ['d-X'])).get('d-X') as string;
    const draws = [taken, 'h-AAAAAAAAAAAAAAAAAAAAAA'];
    (ids as unknown as { draw: () => string }).draw = () => draws.shift() as string;
    expect((await ids.ids(ACCOUNT, ['d-B1'])).get('d-B1')).toBe('h-AAAAAAAAAAAAAAAAAAAAAA');
    (ids as unknown as { draw: () => string }).draw = () => taken;
    await expect(ids.ids(ACCOUNT, ['d-B2'])).rejects.toThrow('No free history id after repeated draws');
    expect(rows.filter((row) => row.key === 'd-B2')).toEqual([]);
    expect(HISTORY_ID_ATTEMPTS).toBe(3);
  });

  it('resolves only an opaque id of the account', async () => {
    const { query, db } = fakeDb();
    const ids = new HistoryIds(db, on());
    const id = (await ids.ids(ACCOUNT, ['d-B1'])).get('d-B1') as string;
    expect(await ids.key(ACCOUNT, id)).toBe('d-B1');
    expect(await ids.key(OTHER, id)).toBeUndefined();
    query.mockClear();
    for (const text of ['d-B1', `c-Bitcoin-${TXID}`, 'h-short', `${id}x`, '']) {
      expect(await ids.key(ACCOUNT, text)).toBeUndefined();
    }
    // Text that is no opaque id never reaches the database.
    expect(query).not.toHaveBeenCalled();
  });

  it('answers the entry of an id: its own, the DFX entry that holds its transaction, or its key', async () => {
    const holder = fakeDb([{ id: 'd-S1' }]);
    const ids = new HistoryIds(holder.db, on());
    const named = await ids.ids(ACCOUNT, ['d-B1', `c-Bitcoin-${TXID}`]);
    expect(await ids.entryId(ACCOUNT, named.get('d-B1') as string)).toBe('d-B1');
    expect(await ids.entryId(ACCOUNT, named.get(`c-Bitcoin-${TXID}`) as string)).toBe('d-S1');
    const lookup = holder.query.mock.calls.at(-1) as [string, unknown[]];
    expect(lookup[1]).toEqual([ACCOUNT, `c-Bitcoin-${TXID}`, JSON.stringify([{ networkId: 'Bitcoin', txId: TXID }])]);
    expect(await ids.entryId(ACCOUNT, 'd-B1')).toBeUndefined();

    const unmatched = fakeDb([]);
    const fresh = new HistoryIds(unmatched.db, on());
    const key = `c-Bitcoin-${TXID}`;
    expect(await fresh.entryId(ACCOUNT, (await fresh.ids(ACCOUNT, [key])).get(key) as string)).toBe(key);
  });

  it('answers the swap a payment of the Spark wallet became part of, only while dfxSwap is on', async () => {
    const key = 's-0000000000000000000000000000000000000000001';
    const holder = fakeDb([{ id: 'd-S1' }]);
    const swaps = new HistoryIds(holder.db, featuresWith({ opaqueHistoryIds: true, dfxSwap: true }));
    const id = (await swaps.ids(ACCOUNT, [key])).get(key) as string;
    expect(await swaps.entryId(ACCOUNT, id)).toBe('d-S1');
    const lookup = holder.query.mock.calls.at(-1) as [string, unknown[]];
    expect(lookup[0]).toContain('$2 = ANY("joined")');
    expect(lookup[1]).toEqual([ACCOUNT, key]);
    expect(await swaps.entryId(OTHER, id)).toBeUndefined();
    // Off: every payment of the Spark wallet is an entry of its own, and nothing of the swaps is read.
    holder.query.mockClear();
    const plain = new HistoryIds(holder.db, featuresWith({ opaqueHistoryIds: true, dfxSwap: false }));
    expect(await plain.entryId(ACCOUNT, id)).toBe(key);
    expect(holder.query).toHaveBeenCalledTimes(1);
    // On, without a swap that holds it: the payment's own entry.
    const alone = fakeDb([]);
    const single = new HistoryIds(alone.db, featuresWith({ opaqueHistoryIds: true, dfxSwap: true }));
    expect(await single.entryId(ACCOUNT, (await single.ids(ACCOUNT, [key])).get(key) as string)).toBe(key);
  });

  it('adds historyId to the rows of a chain only while the feature is on', async () => {
    const rows = [{ txid: TXID }, { txid: 'cd'.repeat(32) }];
    const offIds = new HistoryIds(fakeDb().db, off());
    const copied = await offIds.withChainIds(ACCOUNT, 'Bitcoin', [rows]);
    expect(copied).toEqual([rows]);
    expect(copied[0]).not.toBe(rows);

    const { db } = fakeDb();
    const ids = new HistoryIds(db, on());
    const [labelled, again] = await ids.withChainIds(ACCOUNT, 'Bitcoin', [rows, [rows[0]]]);
    expect(labelled.map((row) => row.historyId)).toEqual([
      expect.stringMatching(OPAQUE_HISTORY_ID),
      expect.stringMatching(OPAQUE_HISTORY_ID),
    ]);
    expect(labelled[0].historyId).not.toBe(labelled[1].historyId);
    expect(again[0].historyId).toBe(labelled[0].historyId);
    expect((await ids.ids(ACCOUNT, [chainEntryKey('Bitcoin', TXID)])).get(chainEntryKey('Bitcoin', TXID))).toBe(
      labelled[0].historyId,
    );
  });

  it('labels the rows, payments, and unresolved payment of an account answer', async () => {
    const answer = {
      blockchain: 'Bitcoin',
      history: [{ txid: TXID }],
      outgoing: [{ txid: 'cd'.repeat(32) }],
      unresolvedPayment: { txid: 'cd'.repeat(32) },
    };
    expect(await new HistoryIds(fakeDb().db, off()).withAccountIds(ACCOUNT, 'Bitcoin', answer)).toBe(answer);

    const ids = new HistoryIds(fakeDb().db, on());
    const labelled = await ids.withAccountIds(ACCOUNT, 'Bitcoin', answer);
    expect(labelled.blockchain).toBe('Bitcoin');
    expect(labelled.history[0]).toEqual({ txid: TXID, historyId: expect.stringMatching(OPAQUE_HISTORY_ID) });
    expect(labelled.unresolvedPayment).toEqual(labelled.outgoing[0]);
    const without = await ids.withAccountIds(ACCOUNT, 'Bitcoin', { ...answer, unresolvedPayment: null });
    expect(without.unresolvedPayment).toBeNull();
    expect(without.outgoing[0]).toEqual(labelled.outgoing[0]);
    // A payment that is only prepared may never be a transaction: no id, in the same place of the list.
    const prepared = { txid: 'ef'.repeat(32), status: 'prepared' };
    const mixed = await ids.withAccountIds(ACCOUNT, 'Bitcoin', {
      ...answer,
      outgoing: [prepared, ...answer.outgoing],
    });
    expect(mixed.outgoing).toEqual([prepared, labelled.outgoing[0]]);
  });

  it('exports the ids from its module', () => {
    expect(Reflect.getMetadata('providers', HistoryIdModule)).toEqual([HistoryIds]);
    expect(Reflect.getMetadata('exports', HistoryIdModule)).toEqual([HistoryIds]);
  });
});
