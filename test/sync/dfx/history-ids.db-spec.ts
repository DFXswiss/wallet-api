import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { DfxHistoryService, decodeCursor } from '../../../src/dfx-history/dfx-history.service';
import { DfxHistoryStore } from '../../../src/dfx-history/dfx-history.store';
import type { HistoryEntry } from '../../../src/dfx-history/history-entry';
import { HistoryIds, OPAQUE_HISTORY_ID, chainEntryKey } from '../../../src/dfx-history/history-ids';
import { OpaqueHistoryId1799172400000 } from '../../../src/migrations/1799172400000-OpaqueHistoryId';
import { featuresWith } from '../../wallet-features.fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { TXID } from './fixtures';
import { allNetworksOn } from '../../wallet-networks.fixtures';

const A = '00000000-0000-4000-8000-0000000001a1';
const B = '00000000-0000-4000-8000-0000000001b1';

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

async function asRole(source: DataSource, role: string, sql: string, params: unknown[] = []): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.startTransaction();
  try {
    await runner.query(`SET LOCAL ROLE "${role}"`);
    await runner.query(sql, params);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

/** An entry as the sync service stores it. */
const entry = (id: string, time: string, chainTxIds: HistoryEntry['chainTxIds'] = []): HistoryEntry => ({
  id,
  kind: id.startsWith('c-') ? 'receive' : 'sell',
  state: 'completed',
  time,
  legs: [],
  fiatLegs: [],
  chainTxIds,
  dfxReference: id.startsWith('d-') ? id.slice(2) : null,
});

const DETAIL = { fees: [], rates: [], paymentMethod: null, times: {}, chainTransactions: [], dfx: null };

describe('opaque history ids on the database', () => {
  let source: DataSource;
  let api: DataSource;
  let ids: HistoryIds;
  let service: DfxHistoryService;

  const store = (account: string, value: HistoryEntry) =>
    source.query(
      `INSERT INTO "wallet_history_entry" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail")
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [account, value.id, value.kind, value.state, value.time, JSON.stringify(value), JSON.stringify(DETAIL)],
    );

  beforeAll(async () => {
    source = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    ids = new HistoryIds(api, featuresWith({ opaqueHistoryIds: true }));
    service = new DfxHistoryService(
      new DfxHistoryStore(api),
      { get: () => undefined } as unknown as ConfigService,
      allNetworksOn(),
      ids,
    );
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [A, B]);
  });

  afterAll(async () => {
    await api.destroy();
    await source.destroy();
  });

  beforeEach(async () => {
    await source.query(`TRUNCATE "wallet_history_id", "wallet_history_entry"`);
  });

  it('lets wallet-api read and add ids only, and the sync service nothing', async () => {
    const insert = `INSERT INTO "wallet_history_id" ("wallet_account_id", "entry_key", "id")
      VALUES ('${A}', 'd-B1', 'h-AAAAAAAAAAAAAAAAAAAAAA')`;
    expect(await asRole(source, API_ROLE, insert)).toBe('ok');
    expect(await asRole(source, API_ROLE, `SELECT * FROM "wallet_history_id"`)).toBe('ok');
    expect(
      await asRole(source, API_ROLE, `UPDATE "wallet_history_id" SET "id" = 'h-BBBBBBBBBBBBBBBBBBBBBB'`),
    ).toContain('permission denied');
    expect(await asRole(source, API_ROLE, `DELETE FROM "wallet_history_id"`)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, `SELECT * FROM "wallet_history_id"`)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, insert)).toContain('permission denied');
  });

  it('keeps only opaque ids, each once, and one per account and key', async () => {
    const add = (account: string, key: string, id: string) =>
      source.query(`INSERT INTO "wallet_history_id" ("wallet_account_id", "entry_key", "id") VALUES ($1, $2, $3)`, [
        account,
        key,
        id,
      ]);
    for (const id of [`c-Bitcoin-${TXID(1)}`, 'h-short', `h-${'A'.repeat(23)}`, 'h-AAAAAAAAAAAAAAAAAAAAA+']) {
      await expect(add(A, 'd-B1', id)).rejects.toThrow(/wallet_history_id/);
    }
    await expect(add(A, 'bad key', 'h-AAAAAAAAAAAAAAAAAAAAAA')).rejects.toThrow(/wallet_history_id/);
    await add(A, 'd-B1', 'h-AAAAAAAAAAAAAAAAAAAAAA');
    await expect(add(B, 'd-B1', 'h-AAAAAAAAAAAAAAAAAAAAAA')).rejects.toThrow(/UQ_wallet_history_id_id/);
    await expect(add(A, 'd-B1', 'h-BBBBBBBBBBBBBBBBBBBBBB')).rejects.toThrow(/PK_wallet_history_id/);
  });

  it('gives an entry one stable random id per account, also under concurrent first reads', async () => {
    const key = chainEntryKey('Bitcoin', TXID(1));
    const [first, second] = await Promise.all([ids.ids(A, [key]), ids.ids(A, [key, 'd-B1'])]);
    expect(first.get(key)).toMatch(OPAQUE_HISTORY_ID);
    expect(second.get(key)).toBe(first.get(key));
    expect((await ids.ids(A, [key])).get(key)).toBe(first.get(key));
    const other = (await ids.ids(B, [key])).get(key);
    expect(other).toMatch(OPAQUE_HISTORY_ID);
    expect(other).not.toBe(first.get(key));
    // The id is no encoding of the txid.
    expect(first.get(key)).not.toContain(TXID(1).slice(0, 8));
    expect(await ids.key(A, first.get(key) as string)).toBe(key);
    expect(await ids.key(B, first.get(key) as string)).toBeUndefined();
    expect(await source.query(`SELECT count(*)::int AS n FROM "wallet_history_id"`)).toEqual([{ n: 3 }]);
  });

  it('adds the ids of the same keys in opposite orders concurrently without a deadlock', async () => {
    // The history route names its keys newest first, the Bitcoin account route by txid: both add them in key order.
    const keys = Array.from({ length: 40 }, (_, index) => chainEntryKey('Bitcoin', TXID(100 + index)));
    for (let round = 0; round < 10; round += 1) {
      await source.query(`TRUNCATE "wallet_history_id"`);
      const [forward, backward] = await Promise.all([ids.ids(A, keys), ids.ids(A, [...keys].reverse())]);
      expect(forward.size).toBe(keys.length);
      expect([...backward.entries()].sort()).toEqual([...forward.entries()].sort());
    }
  });

  it('answers the history by opaque ids, page by page, and an entry only by its opaque id', async () => {
    const receive = entry(`c-Bitcoin-${TXID(2)}`, '2026-12-03T10:00:00.000Z', [
      { networkId: 'Bitcoin', txId: TXID(2) },
    ]);
    const sell = entry('d-S1', '2026-12-02T10:00:00.000Z', [{ networkId: 'Bitcoin', txId: TXID(3) }]);
    const older = entry(`c-Bitcoin-${TXID(4)}`, '2026-12-01T10:00:00.000Z', [{ networkId: 'Bitcoin', txId: TXID(4) }]);
    for (const value of [receive, sell, older]) {
      await store(A, value);
    }
    const first = await service.page(A, '2', undefined);
    expect(first.entries).toHaveLength(2);
    for (const item of first.entries) {
      expect(item.id).toMatch(OPAQUE_HISTORY_ID);
    }
    expect(decodeCursor(first.nextCursor as string)?.id).toBe(first.entries[1].id);
    const second = await service.page(A, '2', first.nextCursor);
    expect(second.entries.map((item) => item.chainTxIds[0].txId)).toEqual([TXID(4)]);
    expect(second.nextCursor).toBeNull();
    // The same ids on the next read.
    expect((await service.page(A, '3', undefined)).entries.map((item) => item.id)).toEqual([
      ...first.entries.map((item) => item.id),
      second.entries[0].id,
    ]);

    const detail = await service.entry(A, first.entries[1].id);
    expect(detail).toMatchObject({ id: first.entries[1].id, dfxReference: 'S1' });
    // The old ids answer like unknown ones, and so does the id for another account.
    for (const old of [receive.id, sell.id]) {
      await expect(service.entry(A, old)).rejects.toMatchObject({ response: { code: 'HistoryEntryNotFound' } });
    }
    await expect(service.entry(B, first.entries[0].id)).rejects.toMatchObject({
      response: { code: 'HistoryEntryNotFound' },
    });
  });

  it('answers the DFX entry for the id of a chain transaction it holds, and nothing for one not matched yet', async () => {
    const [labelled] = await ids.withChainIds(A, 'Bitcoin', [[{ txid: TXID(5) }, { txid: TXID(6) }]]);
    await store(A, entry('d-S2', '2026-12-04T10:00:00.000Z', [{ networkId: 'Bitcoin', txId: TXID(5) }]));
    const sell = await service.entry(A, labelled[0].historyId as string);
    expect(sell.dfxReference).toBe('S2');
    expect(sell.id).toMatch(OPAQUE_HISTORY_ID);
    expect(sell.id).not.toBe(labelled[0].historyId);
    expect(await ids.entryId(A, labelled[1].historyId as string)).toBe(chainEntryKey('Bitcoin', TXID(6)));
    await expect(service.entry(A, labelled[1].historyId as string)).rejects.toMatchObject({
      response: { code: 'HistoryEntryNotFound' },
    });
    // Once the sync service matched it as an entry of its own, the same id answers that entry.
    await store(
      A,
      entry(chainEntryKey('Bitcoin', TXID(6)), '2026-12-05T10:00:00.000Z', [{ networkId: 'Bitcoin', txId: TXID(6) }]),
    );
    expect((await service.entry(A, labelled[1].historyId as string)).id).toBe(labelled[1].historyId);
    const page = await service.page(A, undefined, undefined);
    expect(page.entries.map((item) => item.id)).toContain(labelled[1].historyId);
  });

  it('deletes the ids with the account', async () => {
    const C = '00000000-0000-4000-8000-0000000001c1';
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [C]);
    await ids.ids(C, ['d-B1']);
    await source.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [C]);
    expect(await source.query(`SELECT * FROM "wallet_history_id" WHERE "wallet_account_id" = $1`, [C])).toEqual([]);
  });

  it('migrates down and up again', async () => {
    const runner = source.createQueryRunner();
    try {
      const migration = new OpaqueHistoryId1799172400000();
      await migration.down(runner);
      expect(await runner.hasTable('wallet_history_id')).toBe(false);
      await migration.up(runner);
      expect(await runner.hasTable('wallet_history_id')).toBe(true);
    } finally {
      await runner.release();
    }
  });
});
