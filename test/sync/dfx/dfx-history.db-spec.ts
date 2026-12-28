import { ConfigService } from '@nestjs/config';
import { DataSource, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { DfxHistoryService } from '../../../src/dfx-history/dfx-history.service';
import { DfxHistoryStore } from '../../../src/dfx-history/dfx-history.store';
import { CredentialBox } from '../../../src/sync/dfx/credential-box';
import { linkJob, matchJob } from '../../../src/sync/dfx/dfx-module';
import { parseDfxHistory } from '../../../src/sync/dfx/dfx-parser';
import { DfxStore } from '../../../src/sync/dfx/dfx-store';
import { HistoryStore, plainDecimal } from '../../../src/sync/dfx/history-store';
import { SyncDatabase } from '../../../src/sync/database';
import { MemoryLogger } from '../support/fakes';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { ultraAccountKey, ultraAddress, ultraDescriptor } from '../../ultra.fixtures';
import { pollUntil } from '../../support/poll';
import { CREDENTIAL, TXID, testKeys } from './fixtures';
import { allNetworksOn } from '../../wallet-networks.fixtures';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const ADDRESS = 'bcrt1qaccounta0000000000000000000000000000';
const OTHER_ADDRESS = 'bcrt1qaccounta0000000000000000000000000001';
/** Account C: a wallet without a descriptor, with a fixed address it asks for. */
const C = '00000000-0000-4000-8000-00000000000c';
const FIXED_ADDRESS = 'bcrt1qaccountc0000000000000000000000000000';
const EXPIRED_ADDRESS = 'bcrt1qaccountc0000000000000000000000000001';
/** Account D: a wallet without a descriptor and without a DFX link. */
const D = '00000000-0000-4000-8000-00000000000d';
/** Account E: a DFX Ultra account only (a `wsh(sortedmulti(...))` descriptor), without a DFX link. */
const E = '00000000-0000-4000-8000-00000000000e';
/** Account F: an address wallet that holds a fixed address, without a DFX link. */
const F = '00000000-0000-4000-8000-00000000000f';

/** A connection string that logs in as the test user and acts as `role` (the role of wallet-api or the sync). */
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

/**
 * Waits until `count` sessions wait for a lock that the open transaction of `holder` holds. The wait has no deadline of
 * its own; when the test ends first, it rolls that transaction back (test/support/poll.ts).
 */
async function untilBlockedBy(source: DataSource, holder: QueryRunner, count: number): Promise<void> {
  const [{ pid }] = await holder.query(`SELECT pg_backend_pid() AS "pid"`);
  try {
    await pollUntil(async () => {
      const [{ n }] = await source.query(
        `SELECT count(*)::int AS "n" FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids("pid"))`,
        [pid],
      );
      return n >= count;
    });
  } catch (error) {
    await holder.rollbackTransaction();
    await holder.release();
    throw error;
  }
}

/** The bank account of the user at DFX: DFX names it as the source of a buy and the target of a sell. */
const IBAN = 'CH93 0076 2011 6238 5295 7';
/** A Monero address of the same DFX account, of no wallet of this service (DFXswiss/wallet-api#166). */
const XMR_ADDRESS = '48XmrAddressOfAnotherWalletOfTheSameDfxAccount';

/**
 * The DFX answer of account A: a buy paid out in TXID(1), a sell paid in with TXID(2), a pending buy and a referral
 * reward to A's address, an unassigned bank deposit, and a buy and a sale of XMR of another address of the DFX account.
 */
const answer = (state = 'Completed') => ({
  transactions: [
    {
      uid: 'B1',
      type: 'Buy',
      state,
      inputAmount: 1000,
      inputAsset: 'CHF',
      inputPaymentMethod: 'Bank',
      outputAmount: 0.01,
      outputAsset: 'BTC',
      outputBlockchain: 'Bitcoin',
      outputTxId: TXID(1),
      exchangeRate: 100000,
      fees: { dfx: 9.9, network: 0.1, bank: 0, platform: 0, total: 10 },
      sourceAccount: IBAN,
      targetAccount: ADDRESS,
      date: '2026-12-01T10:00:00.000Z',
    },
    {
      uid: 'S1',
      type: 'Sell',
      state: 'Completed',
      inputAmount: 0.005,
      inputAsset: 'BTC',
      inputBlockchain: 'Bitcoin',
      inputTxId: TXID(2),
      outputAmount: 450.5,
      outputAsset: 'EUR',
      outputPaymentMethod: 'Bank',
      sourceAccount: ADDRESS,
      targetAccount: IBAN,
      date: '2026-12-02T10:00:00.000Z',
    },
    {
      uid: 'P1',
      type: 'Buy',
      state: 'WaitingForPayment',
      inputAmount: 50,
      inputAsset: 'CHF',
      outputAsset: 'BTC',
      outputBlockchain: 'Bitcoin',
      targetAccount: ADDRESS,
      date: '2026-12-03T10:00:00.000Z',
    },
    {
      uid: 'R1',
      type: 'Referral',
      state: 'Completed',
      outputAmount: 0.0001,
      outputAsset: 'BTC',
      outputBlockchain: 'Bitcoin',
      targetAccount: ADDRESS,
      date: '2026-12-04T09:00:00.000Z',
    },
    {
      uid: 'X1',
      type: 'Buy',
      state: 'Completed',
      inputAmount: 500,
      inputAsset: 'CHF',
      inputPaymentMethod: 'Bank',
      outputAmount: 2.5,
      outputAsset: 'XMR',
      outputBlockchain: 'Monero',
      outputTxId: 'f'.repeat(64),
      sourceAccount: IBAN,
      targetAccount: XMR_ADDRESS,
      date: '2026-12-01T09:00:00.000Z',
    },
    {
      uid: 'X2',
      type: 'Sell',
      state: 'Completed',
      inputAmount: 1,
      inputAsset: 'XMR',
      inputBlockchain: 'Monero',
      inputTxId: 'e'.repeat(64),
      outputAmount: 200,
      outputAsset: 'CHF',
      outputPaymentMethod: 'Bank',
      sourceAccount: XMR_ADDRESS,
      targetAccount: IBAN,
      date: '2025-11-25T09:00:00.000Z',
    },
  ],
  unassigned: [
    {
      uid: 'U1',
      type: 'Buy',
      state: 'Unassigned',
      inputAmount: 75,
      inputAsset: 'EUR',
      date: '2026-12-04T10:00:00.000Z',
    },
  ],
});

describe('DFX history on the database', () => {
  let source: DataSource;
  let api: DataSource;
  let sync: SyncDatabase;
  const keys = testKeys();
  const box = CredentialBox.fromEncoded(keys.privateKey, 'KEY');
  let service: DfxHistoryService;
  let store: DfxHistoryStore;

  beforeAll(async () => {
    source = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    sync = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    store = new DfxHistoryStore(api);
    const config = { get: () => keys.publicKey } as unknown as ConfigService;
    service = new DfxHistoryService(store, config, allNetworksOn());

    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [A, B]);
    const [descriptor] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ('Bitcoin', $1, 'wpkh(test)', $2) RETURNING "id"`,
      [A, 'a'.repeat(130)],
    );
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
         "derivation_index", "status")
       VALUES ('Bitcoin', $1, $3, $2, 0, 0, 'synced'), ('Bitcoin', $4, $3, $2, 0, 1, 'synced')`,
      [ADDRESS, descriptor.id, A, OTHER_ADDRESS],
    );
    // B owns the second address (it submitted a signed spend first): its transactions are not A's
    await source.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ('Bitcoin', $1, $2)`,
      [OTHER_ADDRESS, B],
    );
    const tx = (txid: string, fee: number | null, status: string, time: string | null) =>
      source.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_time", "fee", "vsize",
           "status", "synced_at")
         VALUES ('Bitcoin', $1, '00', $2, $3, $4, 100, $5, now() - interval '1 hour')`,
        [txid, time ? 100 : null, time, fee, status],
      );
    const moved = (address: string, txid: string, received: number, sent: number) =>
      source.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent") VALUES ('Bitcoin', $1, $2, $3, $4)`,
        [address, txid, received, sent],
      );
    await tx(TXID(1), 200, 'confirmed', '2026-12-01T11:00:00.000Z');
    await moved(ADDRESS, TXID(1), 1_000_000, 0);
    await tx(TXID(2), 1_000, 'confirmed', '2026-12-02T11:00:00.000Z');
    await moved(ADDRESS, TXID(2), 0, 501_000);
    await tx(TXID(3), null, 'mempool', null);
    await moved(ADDRESS, TXID(3), 20_000, 0);
    await tx(TXID(4), 100, 'confirmed', '2026-12-05T11:00:00.000Z');
    await moved(OTHER_ADDRESS, TXID(4), 70_000, 0);
  });

  afterAll(async () => {
    await sync.close();
    await api.destroy();
    await source.destroy();
  });

  it('lets wallet-api write only the link, and the sync service only the synced and matched rows', async () => {
    const link = `INSERT INTO "dfx_link" ("wallet_account_id", "state", "credential", "key_id")
      VALUES ('${B}', 'active', decode(repeat('ab', 100), 'hex'), '0123456789abcdef')`;
    const transaction = `INSERT INTO "dfx_transaction" ("wallet_account_id", "uid", "kind", "state", "created_at", "synced_at")
      VALUES ('${B}', 'X', 'buy', 'Completed', now(), now())`;
    const entry = `INSERT INTO "wallet_history_entry" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail")
      VALUES ('${B}', 'c-x', 'send', 'pending', now(), '{}', '{}')`;
    expect(await asRole(source, API_ROLE, link)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, link)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, transaction)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, transaction)).toBe('ok');
    expect(await asRole(source, API_ROLE, entry)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, entry)).toBe('ok');
    expect(await asRole(source, API_ROLE, `DELETE FROM "dfx_link"`)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, `UPDATE "dfx_link" SET "last_sync_at" = now()`)).toContain(
      'permission denied',
    );
    expect(await asRole(source, SYNC_ROLE, `UPDATE "dfx_link" SET "linked_at" = now()`)).toContain('permission denied');
    for (const table of ['dfx_link', 'dfx_transaction', 'wallet_history_entry', 'wallet_history_state']) {
      expect(await asRole(source, API_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
      expect(await asRole(source, SYNC_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
    }
  });

  it('reads the network parts of a stored detail without them, or not as lists, as empty', async () => {
    const G = '00000000-0000-4000-8000-000000000010';
    const entry = (id: string) => JSON.stringify({ id });
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [G]);
    try {
      await source.query(
        `INSERT INTO "wallet_history_entry" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail")
         VALUES ($1, 'c-1', 'send', 'pending', '2026-12-02T10:00:00Z', $2, '{}'),
                ($1, 'c-2', 'send', 'pending', '2026-12-01T10:00:00Z', $3, $4)`,
        [G, entry('c-1'), entry('c-2'), JSON.stringify({ rates: {}, fees: 'none', chainTransactions: 1, spark: 'x' })],
      );
      const empty = { rates: [], fees: [], chainTransactions: [], spark: null };
      expect(await store.page(G, null, 10)).toEqual({
        entries: [{ id: 'c-1' }, { id: 'c-2' }],
        networkParts: [empty, empty],
        matchedAt: null,
      });
    } finally {
      await source.query(`DELETE FROM "wallet_history_entry" WHERE "wallet_account_id" = $1`, [G]);
      await source.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [G]);
    }
  });

  it('keeps a credential exactly while the link is active or being revoked', async () => {
    expect(
      await asRole(source, API_ROLE, `INSERT INTO "dfx_link" ("wallet_account_id", "state") VALUES ('${B}', 'active')`),
    ).toContain('CHK_dfx_link_credential');
    expect(
      await asRole(
        source,
        API_ROLE,
        `INSERT INTO "dfx_link" ("wallet_account_id", "state", "credential", "key_id")
         VALUES ('${B}', 'revoked', decode(repeat('ab', 100), 'hex'), '0123456789abcdef')`,
      ),
    ).toContain('CHK_dfx_link_credential');
  });

  it('links, syncs, matches, and answers one consistent history', async () => {
    expect(await service.link(A)).toEqual({ state: 'none', linkedAt: null, lastSyncAt: null, lastError: null });
    const linked = await service.saveLink(A, CREDENTIAL);
    expect(linked).toMatchObject({ state: 'active', lastSyncAt: null, lastError: null });
    const [stored] = await source.query(
      `SELECT "credential", "key_id" FROM "dfx_link" WHERE "wallet_account_id" = $1`,
      [A],
    );
    expect(stored.credential.toString('utf8')).not.toContain(CREDENTIAL);
    expect(stored.key_id).toBe(box.keyId);
    await expect(service.saveLink(A, CREDENTIAL)).rejects.toMatchObject({ response: { code: 'DfxLinkActive' } });

    const client = { history: jest.fn(async () => ({ body: answer() })), revoke: jest.fn(async () => undefined) };
    const trigger = jest.fn();
    await linkJob(new DfxStore(sync), client, box, trigger, new MemoryLogger()).run();
    expect(client.history).toHaveBeenCalledWith(CREDENTIAL);
    expect(trigger).toHaveBeenCalled();
    expect((await service.link(A)).lastSyncAt).not.toBeNull();
    const rows = await source.query(
      `SELECT "uid", "kind", "input_amount"::text AS "amount", "input_address", "output_address"
       FROM "dfx_transaction" ORDER BY "uid"`,
    );
    // every row is stored, with the address of each side on a blockchain; a bank account never
    expect(rows).toEqual([
      { uid: 'B1', kind: 'buy', amount: '1000', input_address: null, output_address: ADDRESS },
      { uid: 'P1', kind: 'buy', amount: '50', input_address: null, output_address: ADDRESS },
      { uid: 'R1', kind: 'referral', amount: null, input_address: null, output_address: ADDRESS },
      { uid: 'S1', kind: 'sell', amount: '0.005', input_address: ADDRESS, output_address: null },
      { uid: 'U1', kind: 'deposit', amount: '75', input_address: null, output_address: null },
      { uid: 'X1', kind: 'buy', amount: '500', input_address: null, output_address: XMR_ADDRESS },
      { uid: 'X2', kind: 'sell', amount: '1', input_address: XMR_ADDRESS, output_address: null },
    ]);
    // not due again yet: a pending business transaction brings it back within 30 s
    expect(await new DfxStore(sync).dueLinks(10)).toEqual([]);

    const history = new HistoryStore(sync);
    // B has neither a descriptor nor a link: nothing to match
    expect(await history.dueAccounts(10)).toEqual([A]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await history.dueAccounts(10)).toEqual([]);

    const page = await service.page(A, undefined, undefined);
    expect(page.matchedAt).not.toBeNull();
    expect(page.nextCursor).toBeNull();
    expect(page.entries.map((entry) => [entry.id, entry.kind, entry.state])).toEqual([
      // the unconfirmed receive has no block time: it counts from when the sync stored it (an hour ago)
      [`c-Bitcoin-${TXID(3)}`, 'receive', 'pending'],
      ['d-R1', 'referral', 'completed'],
      ['d-P1', 'buy', 'pending'],
      ['d-S1', 'sell', 'completed'],
      ['d-B1', 'buy', 'completed'],
    ]);
    // the XMR buy and sale of another address of the DFX account, and the bank deposit of no address, are not A's
    for (const id of ['d-X1', 'd-X2', 'd-U1']) {
      await expect(service.entry(A, id)).rejects.toMatchObject({ response: { code: 'HistoryEntryNotFound' } });
    }
    // TXID(4) is of an address account B owns: not in A's history
    expect(page.entries.some((entry) => entry.chainTxIds.some((ref) => ref.txId === TXID(4)))).toBe(false);

    const sell = await service.entry(A, 'd-S1');
    expect(sell.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.005', direction: 'out' }]);
    expect(sell.fiatLegs).toEqual([{ currency: 'EUR', amount: '450.5', direction: 'in' }]);
    expect(sell.fees).toEqual([{ kind: 'network', amount: '0.00001', assetId: 'Bitcoin:BTC' }]);
    expect(sell.chainTransactions).toEqual([
      expect.objectContaining({ txId: TXID(2), direction: 'out', amount: '0.005', synced: true, confirmed: true }),
    ]);
    const buy = await service.entry(A, 'd-B1');
    expect(buy.chainTransactions[0]).toMatchObject({ txId: TXID(1), direction: 'in', amount: '0.01' });
    expect(buy.rates).toEqual([{ from: 'CHF', to: 'Bitcoin:BTC', rate: '100000', kind: 'exchange' }]);
    await expect(service.entry(B, 'd-B1')).rejects.toMatchObject({ response: { code: 'HistoryEntryNotFound' } });
    // an account that was never matched has no history yet
    expect(await service.page(B, undefined, undefined)).toEqual({ entries: [], nextCursor: null, matchedAt: null });

    // pages
    const first = await service.page(A, '2', undefined);
    expect(first.entries).toHaveLength(2);
    const second = await service.page(A, '2', first.nextCursor);
    const third = await service.page(A, '2', second.nextCursor);
    expect([...first.entries, ...second.entries, ...third.entries].map((entry) => entry.id)).toEqual(
      page.entries.map((entry) => entry.id),
    );
    expect(third.nextCursor).toBeNull();

    // a status update of the DFX API reaches the history once the link is due again
    await source.query(`UPDATE "dfx_link" SET "next_sync_at" = now() WHERE "wallet_account_id" = $1`, [A]);
    client.history.mockResolvedValue({
      body: {
        ...answer(),
        transactions: answer().transactions.map((tx) => (tx.uid === 'P1' ? { ...tx, state: 'Completed' } : tx)),
      },
    });
    await linkJob(new DfxStore(sync), client, box, trigger, new MemoryLogger()).run();
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await service.entry(A, 'd-P1')).state).toBe('completed');
  });

  it('matches again when a chain transaction of the account is stored after the last match, or after ten minutes', async () => {
    const history = new HistoryStore(sync);
    expect(await history.dueAccounts(10)).toEqual([]);
    await source.query(`UPDATE "btc_transaction" SET "synced_at" = now() WHERE "txid" = $1`, [TXID(3)]);
    expect(await history.dueAccounts(10)).toEqual([A]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    // a match whose fingerprint did not change keeps the rows
    expect(await history.dueAccounts(10)).toEqual([]);
    await source.query(
      `UPDATE "wallet_history_state" SET "matched_at" = now() - interval '11 minutes' WHERE "wallet_account_id" = $1`,
      [A],
    );
    expect(await history.dueAccounts(10)).toEqual([A]);
    expect(await history.rematch(A, () => ({ entries: [], fingerprint: 'same' }))).toBe(true);
    expect(await history.rematch(A, () => ({ entries: [], fingerprint: 'same' }))).toBe(false);
    expect((await service.page(A, undefined, undefined)).entries).toEqual([]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await history.dueAccounts(10)).toEqual([]);
    // restore the computed history
    await source.query(`DELETE FROM "wallet_history_state"`);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await service.page(A, undefined, undefined)).entries).toHaveLength(5);
  });

  it('writes nothing for a link that changed meanwhile', async () => {
    const dfx = new DfxStore(sync);
    const stale = {
      walletAccountId: A,
      credential: Buffer.from('old'),
      keyId: box.keyId,
      failures: 0,
      updatedAt: new Date(),
    };
    expect(await dfx.saveHistory(stale, [], new Date())).toBe(false);
    expect(await dfx.end(stale, 'active', 'refused', 'credential-refused')).toBe(false);
    await dfx.defer(stale, 'active', 'unreachable', new Date());
    expect((await service.link(A)).state).toBe('active');
    expect(
      (await source.query(`SELECT count(*)::int AS n FROM "dfx_transaction" WHERE "wallet_account_id" = $1`, [A]))[0].n,
    ).toBe(7);
  });

  it('defers a failing link and records the failure', async () => {
    await source.query(`UPDATE "dfx_link" SET "next_sync_at" = now() WHERE "wallet_account_id" = $1`, [A]);
    const client = { history: jest.fn(async () => Promise.reject(new Error('down'))), revoke: jest.fn() };
    await expect(linkJob(new DfxStore(sync), client, box, jest.fn(), new MemoryLogger()).run()).rejects.toThrow(
      'DFX API failed every link',
    );
    expect(await service.link(A)).toMatchObject({ state: 'active', lastError: 'unreachable' });
    const [row] = await source.query(
      `SELECT "failures", "next_sync_at" > now() AS "later" FROM "dfx_link" WHERE "wallet_account_id" = $1`,
      [A],
    );
    expect(row).toEqual({ failures: 1, later: true });
  });

  it('unlinks: revokes at the DFX API, deletes the credential and the DFX rows, and the history keeps the chain only', async () => {
    await service.unlink(A);
    expect((await service.link(A)).state).toBe('revoking');
    // a second unlink changes nothing
    await service.unlink(A);
    await expect(service.saveLink(A, CREDENTIAL)).rejects.toMatchObject({ response: { code: 'DfxLinkActive' } });
    const client = { history: jest.fn(), revoke: jest.fn(async () => undefined) };
    await linkJob(new DfxStore(sync), client, box, jest.fn(), new MemoryLogger()).run();
    expect(client.revoke).toHaveBeenCalledWith(CREDENTIAL);
    expect(await service.link(A)).toMatchObject({ state: 'revoked', lastError: null });
    const [link] = await source.query(`SELECT "credential", "key_id" FROM "dfx_link" WHERE "wallet_account_id" = $1`, [
      A,
    ]);
    expect(link).toEqual({ credential: null, key_id: null });
    expect(await source.query(`SELECT * FROM "dfx_transaction" WHERE "wallet_account_id" = $1`, [A])).toEqual([]);

    await matchJob(new HistoryStore(sync), new MemoryLogger(), jest.fn()).run();
    const page = await service.page(A, undefined, undefined);
    expect(page.entries.map((entry) => entry.kind).sort()).toEqual(['receive', 'receive', 'send']);

    // linking again after the unlink starts a new link
    expect(await service.saveLink(A, CREDENTIAL)).toMatchObject({ state: 'active' });
  });

  it('ends a link the DFX API refuses', async () => {
    const client = {
      history: jest.fn(async (): Promise<{ body: unknown } | undefined> => ({ body: answer() })),
      revoke: jest.fn(),
    };
    await linkJob(new DfxStore(sync), client, box, jest.fn(), new MemoryLogger()).run();
    expect((await service.link(A)).lastSyncAt).not.toBeNull();
    await source.query(`UPDATE "dfx_link" SET "next_sync_at" = now() WHERE "wallet_account_id" = $1`, [A]);
    client.history.mockResolvedValue(undefined);
    await linkJob(new DfxStore(sync), client, box, jest.fn(), new MemoryLogger()).run();
    expect(await service.link(A)).toMatchObject({
      state: 'refused',
      lastError: 'credential-refused',
      lastSyncAt: null,
    });
    expect(await service.saveLink(A, CREDENTIAL)).toMatchObject({ state: 'active', lastError: null });
  });

  it('answers no sync time of an earlier link after a relink', async () => {
    // the link of the test before was refused after a sync and linked again
    expect(await service.link(A)).toMatchObject({ state: 'active', lastSyncAt: null });
  });

  it('lets a change of the DFX rows during a match wait for it, so the account is matched again', async () => {
    const history = new HistoryStore(sync);
    const dfx = new DfxStore(sync);
    const [row] = await source.query(`SELECT "credential", "key_id" FROM "dfx_link" WHERE "wallet_account_id" = $1`, [
      A,
    ]);
    const link = {
      walletAccountId: A,
      credential: row.credential,
      keyId: row.key_id,
      failures: 0,
      updatedAt: new Date(),
    };
    await source.query(`DELETE FROM "wallet_history_state"`);
    let ended: Promise<boolean> | undefined;
    await history.rematch(A, () => {
      // the refusal waits for the match's lock of the link
      ended = dfx.end(link, 'active', 'refused', 'credential-refused');
      return { entries: [], fingerprint: 'during' };
    });
    expect(await ended).toBe(true);
    expect(await history.dueAccounts(10)).toEqual([A]);
  });

  it('fails a match whose link changed after its snapshot, and leaves the account due', async () => {
    const history = new HistoryStore(sync);
    const runner = source.createQueryRunner();
    await runner.startTransaction();
    await runner.query(`UPDATE "dfx_link" SET "failures" = "failures" WHERE "wallet_account_id" = $1`, [A]);
    const match = history.rematch(A, () => ({ entries: [], fingerprint: 'late' }));
    // the handler is attached at once: the match may fail before the commit below has answered
    const outcome = match.then(
      () => 'stored',
      (error) => error.code,
    );
    // the match has its snapshot once it waits for the changed link
    await untilBlockedBy(source, runner, 1);
    await runner.commitTransaction();
    await runner.release();
    expect(await outcome).toBe('40001');
    expect(await history.dueAccounts(10)).toEqual([A]);
    // the job leaves it for the next run, which matches it
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await history.dueAccounts(10)).toEqual([]);
  });

  it('matches again a minute later when a chain transaction stored before a match commits after its snapshot', async () => {
    const history = new HistoryStore(sync);
    // only what this test writes is recent
    await source.query(`UPDATE "btc_transaction" SET "synced_at" = now() - interval '1 hour'`);
    await source.query(`UPDATE "dfx_link" SET "updated_at" = now() - interval '1 hour'`);
    await source.query(`UPDATE "wallet_history_state" SET "due" = true WHERE "wallet_account_id" = $1`, [A]);
    // an address sync starts before the match and commits after the match's snapshot
    const runner = source.createQueryRunner();
    await runner.startTransaction();
    await runner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "synced_at")
       VALUES ('Bitcoin', $1, '00', 100, 'mempool', now())`,
      [TXID(5)],
    );
    await runner.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent")
       VALUES ('Bitcoin', $1, $2, 30000, 0)`,
      [ADDRESS, TXID(5)],
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    await runner.commitTransaction();
    await runner.release();
    const id = `c-Bitcoin-${TXID(5)}`;
    expect((await service.page(A, undefined, undefined)).entries.map((entry) => entry.id)).not.toContain(id);
    // its time stamp is older than the match: not due at once, but once the commit margin has passed
    expect(await history.dueAccounts(10)).toEqual([]);
    await source.query(
      `UPDATE "btc_transaction" SET "synced_at" = "synced_at" - interval '61 seconds' WHERE "txid" = $1`,
      [TXID(5)],
    );
    await source.query(
      `UPDATE "wallet_history_state" SET "matched_at" = "matched_at" - interval '61 seconds' WHERE "wallet_account_id" = $1`,
      [A],
    );
    expect(await history.dueAccounts(10)).toEqual([A]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await service.page(A, undefined, undefined)).entries.map((entry) => entry.id)).toContain(id);
    expect(await history.dueAccounts(10)).toEqual([]);
  });

  it('matches again when the link is written after the last match, and a minute later for a write older than it', async () => {
    const history = new HistoryStore(sync);
    expect(await history.dueAccounts(10)).toEqual([]);
    await source.query(
      `UPDATE "dfx_link" SET "updated_at" = (SELECT "matched_at" FROM "wallet_history_state" WHERE "wallet_account_id" = $1)
         - interval '1 second' WHERE "wallet_account_id" = $1`,
      [A],
    );
    expect(await history.dueAccounts(10)).toEqual([]);
    await source.query(
      `UPDATE "dfx_link" SET "updated_at" = "updated_at" - interval '61 seconds' WHERE "wallet_account_id" = $1`,
      [A],
    );
    await source.query(
      `UPDATE "wallet_history_state" SET "matched_at" = "matched_at" - interval '61 seconds' WHERE "wallet_account_id" = $1`,
      [A],
    );
    expect(await history.dueAccounts(10)).toEqual([A]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await history.dueAccounts(10)).toEqual([]);
    // an unlink or relink after the last match makes the account due at once
    await new Promise((resolve) => setTimeout(resolve, 20));
    await source.query(`UPDATE "dfx_link" SET "updated_at" = now() WHERE "wallet_account_id" = $1`, [A]);
    expect(await history.dueAccounts(10)).toEqual([A]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await history.dueAccounts(10)).toEqual([]);
  });

  it('keeps an account due whose first link and first sync commit during its match', async () => {
    const history = new HistoryStore(sync);
    const dfx = new DfxStore(sync);
    expect(await history.dueAccounts(10)).not.toContain(B);
    // B has no link and no state row; a write of that row that is still open holds the match before it stores
    const holder = source.createQueryRunner();
    await holder.startTransaction();
    await holder.query(
      `INSERT INTO "wallet_history_state" ("wallet_account_id", "matched_at", "fingerprint") VALUES ($1, now(), 'held')`,
      [B],
    );
    let seen = -1;
    const match = history.rematch(B, (chain, rows) => {
      seen = rows.length;
      return { entries: [], fingerprint: 'chain only' };
    });
    // the handler is attached at once: the match may fail before the first sync below has answered
    const outcome = match.then(
      () => 'stored',
      (error) => error.code,
    );
    await untilBlockedBy(source, holder, 1);
    // the first link and its first sync, both after the match's snapshot
    await service.saveLink(B, CREDENTIAL);
    const [row] = await source.query(
      `SELECT "credential", "key_id", "updated_at" FROM "dfx_link" WHERE "wallet_account_id" = $1`,
      [B],
    );
    const link = {
      walletAccountId: B,
      credential: row.credential,
      keyId: row.key_id,
      failures: 0,
      updatedAt: row.updated_at,
    };
    const saved = dfx.saveHistory(link, parseDfxHistory(answer()).rows, new Date(Date.now() + 60_000));
    // the match and the first sync both wait to write the state row
    await untilBlockedBy(source, holder, 2);
    await holder.rollbackTransaction();
    await holder.release();
    expect(await saved).toBe(true);
    // whichever of the two writes the state row first, the match's result does not stay
    expect(['stored', '40001']).toContain(await outcome);
    expect(seen).toBe(0);
    // the link's own time stamp does not decide it here
    await source.query(
      `UPDATE "dfx_link" SET "updated_at" = now() - interval '1 hour' WHERE "wallet_account_id" = $1`,
      [B],
    );
    expect(await history.dueAccounts(10)).toContain(B);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await history.dueAccounts(10)).not.toContain(B);
    const after = await service.page(B, undefined, undefined);
    expect(after.matchedAt).not.toBeNull();
    // the rows name A's address and chain transactions, and B has no address: none of them is in B's history
    expect(after.entries).toEqual([]);
  });

  it('answers no match time for an account whose DFX rows changed before its first match', async () => {
    const history = new HistoryStore(sync);
    const dfx = new DfxStore(sync);
    await source.query(`DELETE FROM "wallet_history_state" WHERE "wallet_account_id" = $1`, [B]);
    const [row] = await source.query(
      `SELECT "credential", "key_id", "updated_at" FROM "dfx_link" WHERE "wallet_account_id" = $1`,
      [B],
    );
    const link = {
      walletAccountId: B,
      credential: row.credential,
      keyId: row.key_id,
      failures: 0,
      updatedAt: row.updated_at,
    };
    expect(await dfx.saveHistory(link, [], new Date(Date.now() + 60_000))).toBe(true);
    expect(
      await source.query(`SELECT "matched_at", "due" FROM "wallet_history_state" WHERE "wallet_account_id" = $1`, [B]),
    ).toEqual([{ matched_at: null, due: true }]);
    expect((await service.page(B, undefined, undefined)).matchedAt).toBeNull();
    expect(await history.dueAccounts(10)).toContain(B);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await service.page(B, undefined, undefined)).matchedAt).not.toBeNull();
    expect(await history.dueAccounts(10)).not.toContain(B);
  });

  it('builds the history of a wallet without a descriptor from the addresses it asked for, matched as for a descriptor wallet', async () => {
    const history = new HistoryStore(sync);
    const dfx = new DfxStore(sync);
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [C]);
    expect(await history.dueAccounts(10)).not.toContain(C);
    // a wallet with a fixed address asks for it (no descriptor); a request of another address expired long ago
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ('Bitcoin', $1, $2)`,
      [C, FIXED_ADDRESS],
    );
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at")
       VALUES ('Bitcoin', $1, $2, now() - interval '400 days', now() - interval '400 days')`,
      [C, EXPIRED_ADDRESS],
    );
    // the sync service watches both addresses without a descriptor, synced for someone else a day before C asked
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status", "synced_at")
       VALUES ('Bitcoin', $1, 'synced', now() - interval '1 day'), ('Bitcoin', $2, 'synced', now() - interval '1 day')`,
      [FIXED_ADDRESS, EXPIRED_ADDRESS],
    );
    const chainTx = async (txid: string, address: string, received: number, sent: number, time: string) => {
      await source.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_time", "fee", "vsize",
           "status", "synced_at")
         VALUES ('Bitcoin', $1, '00', 100, $2, 500, 100, 'confirmed', now() - interval '1 hour')`,
        [txid, time],
      );
      await source.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent")
         VALUES ('Bitcoin', $1, $2, $3, $4)`,
        [address, txid, received, sent],
      );
    };
    // the payout DFX names, the pay-in of a sell, a payout DFX has not named yet, a receive of its own, and a receive
    // of the expired address
    await chainTx(TXID(6), FIXED_ADDRESS, 200_000, 0, '2026-12-06T11:00:00.000Z');
    await chainTx(TXID(7), FIXED_ADDRESS, 0, 100_500, '2026-12-07T11:00:00.000Z');
    await chainTx(TXID(8), FIXED_ADDRESS, 30_000, 0, '2026-12-08T11:00:00.000Z');
    await chainTx(TXID(9), FIXED_ADDRESS, 40_000, 0, '2026-12-09T11:00:00.000Z');
    await chainTx(TXID(10), EXPIRED_ADDRESS, 50_000, 0, '2026-12-09T12:00:00.000Z');

    // the current request makes C an account with a history, but the address is not visible to C before the sync
    // service synced it after C's request (as `account` answers it `pending`): nothing tells that it was watched before
    expect(await history.dueAccounts(10)).toContain(C);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await service.page(C, undefined, undefined)).toMatchObject({ entries: [] });
    expect(await history.dueAccounts(10)).not.toContain(C);
    // the sync of the address for C writes it and its transactions again: due at once, and visible
    await new Promise((resolve) => setTimeout(resolve, 20));
    await source.query(`UPDATE "btc_watched_address" SET "synced_at" = now() WHERE "address" = $1`, [FIXED_ADDRESS]);
    await source.query(`UPDATE "btc_transaction" SET "synced_at" = now() WHERE "txid" = ANY($1::text[])`, [
      [TXID(6), TXID(7), TXID(8), TXID(9)],
    ]);
    expect(await history.dueAccounts(10)).toContain(C);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await service.page(C, undefined, undefined)).entries.map((entry) => entry.kind)).toEqual([
      'receive',
      'receive',
      'send',
      'receive',
    ]);

    await service.saveLink(C, CREDENTIAL);
    const [row] = await source.query(
      `SELECT "credential", "key_id", "updated_at" FROM "dfx_link" WHERE "wallet_account_id" = $1`,
      [C],
    );
    const link = {
      walletAccountId: C,
      credential: row.credential,
      keyId: row.key_id,
      failures: 0,
      updatedAt: row.updated_at,
    };
    const rows = parseDfxHistory({
      transactions: [
        {
          uid: 'C1',
          type: 'Buy',
          state: 'Completed',
          inputAmount: 200,
          inputAsset: 'CHF',
          inputPaymentMethod: 'Bank',
          outputAmount: 0.002,
          outputAsset: 'BTC',
          outputBlockchain: 'Bitcoin',
          outputTxId: TXID(6),
          targetAccount: FIXED_ADDRESS,
          date: '2026-12-06T10:00:00.000Z',
        },
        {
          uid: 'C2',
          type: 'Sell',
          state: 'Completed',
          inputAmount: 0.001,
          inputAsset: 'BTC',
          inputBlockchain: 'Bitcoin',
          inputTxId: TXID(7),
          outputAmount: 90,
          outputAsset: 'EUR',
          outputPaymentMethod: 'Bank',
          date: '2026-12-07T10:00:00.000Z',
        },
        {
          uid: 'C3',
          type: 'Buy',
          state: 'PayoutInProgress',
          inputAmount: 30,
          inputAsset: 'CHF',
          inputPaymentMethod: 'Bank',
          outputAmount: 0.0003,
          outputAsset: 'BTC',
          outputBlockchain: 'Bitcoin',
          targetAccount: FIXED_ADDRESS,
          date: '2026-12-08T10:00:00.000Z',
        },
        // a buy to the address whose request lapsed: no longer an address of the wallet
        {
          uid: 'C4',
          type: 'Buy',
          state: 'Completed',
          inputAmount: 70,
          inputAsset: 'CHF',
          outputAmount: 0.0007,
          outputAsset: 'ETH',
          outputBlockchain: 'Ethereum',
          targetAccount: EXPIRED_ADDRESS,
          date: '2026-12-08T09:00:00.000Z',
        },
      ],
      unassigned: [],
    }).rows;
    expect(await dfx.saveHistory(link, rows, new Date(Date.now() + 60_000))).toBe(true);

    expect(await history.dueAccounts(10)).toContain(C);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await history.dueAccounts(10)).not.toContain(C);
    const page = await service.page(C, undefined, undefined);
    expect(page.entries.map((entry) => [entry.id, entry.kind, entry.state])).toEqual([
      [`c-Bitcoin-${TXID(9)}`, 'receive', 'completed'],
      ['d-C3', 'buy', 'processing'],
      ['d-C2', 'sell', 'completed'],
      ['d-C1', 'buy', 'completed'],
    ]);
    // each chain transaction once: the named payout and pay-in, and the payout DFX has not named yet, are in their
    // entries; the expired address is no longer the wallet's
    expect((await service.entry(C, 'd-C1')).chainTransactions).toEqual([
      expect.objectContaining({ txId: TXID(6), direction: 'in', amount: '0.002', synced: true, confirmed: true }),
    ]);
    const sell = await service.entry(C, 'd-C2');
    expect(sell.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.001', direction: 'out' }]);
    expect(sell.fees).toEqual([{ kind: 'network', amount: '0.000005', assetId: 'Bitcoin:BTC' }]);
    expect((await service.entry(C, 'd-C3')).chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(8) }]);
    expect(page.entries.some((entry) => entry.chainTxIds.some((ref) => ref.txId === TXID(10)))).toBe(false);
    expect(page.entries.map((entry) => entry.id)).not.toContain('d-C4');
    // A's history is unchanged: the fixed address is not A's
    expect((await service.page(A, undefined, undefined)).entries.some((entry) => entry.id.endsWith(TXID(9)))).toBe(
      false,
    );

    // an expired request asked for again is a first request: its address counts once it is synced after it
    await new Promise((resolve) => setTimeout(resolve, 20));
    await source.query(
      `UPDATE "btc_address_request" SET "first_requested_at" = now(), "last_requested_at" = now()
       WHERE "wallet_account_id" = $1 AND "address" = $2`,
      [C, EXPIRED_ADDRESS],
    );
    expect(await history.dueAccounts(10)).not.toContain(C);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await source.query(`UPDATE "btc_watched_address" SET "synced_at" = now() WHERE "address" = $1`, [EXPIRED_ADDRESS]);
    await source.query(`UPDATE "btc_transaction" SET "synced_at" = now() WHERE "txid" = $1`, [TXID(10)]);
    expect(await history.dueAccounts(10)).toContain(C);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await service.page(C, undefined, undefined)).entries.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([`c-Bitcoin-${TXID(10)}`, 'd-C4']),
    );
    await source.query(
      `UPDATE "btc_address_request" SET "last_requested_at" = now() - interval '400 days' WHERE "wallet_account_id" = $1`,
      [C],
    );
    await source.query(`UPDATE "wallet_history_state" SET "due" = true WHERE "wallet_account_id" = $1`, [C]);
    // without a current request and a descriptor the account is one with a history only through its link; with no
    // address left, none of the DFX rows is the wallet's any more
    expect(await history.dueAccounts(10)).toContain(C);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await service.page(C, undefined, undefined)).entries).toEqual([]);
  });

  it('rebuilds the history of a wallet without a descriptor and a link once its last request expired', async () => {
    const history = new HistoryStore(sync);
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [D]);
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ('Bitcoin', $1, $2)`,
      [D, FIXED_ADDRESS],
    );
    // the sync service syncs the address after D's request
    await new Promise((resolve) => setTimeout(resolve, 20));
    await source.query(`UPDATE "btc_watched_address" SET "synced_at" = now() WHERE "address" = $1`, [FIXED_ADDRESS]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    // the chain transactions of the fixed address C asked for as well: D asked for it too
    const ids = (await service.page(D, undefined, undefined)).entries.map((entry) => entry.id);
    expect(ids).toContain(`c-Bitcoin-${TXID(9)}`);
    expect(ids.every((id) => id.startsWith('c-'))).toBe(true);
    expect(await history.dueAccounts(10)).not.toContain(D);

    // the request expires; the account has no descriptor and no link, but its stored entries are rebuilt
    await source.query(
      `UPDATE "btc_address_request" SET "last_requested_at" = now() - interval '400 days' WHERE "wallet_account_id" = $1`,
      [D],
    );
    await source.query(
      `UPDATE "wallet_history_state" SET "matched_at" = now() - interval '11 minutes' WHERE "wallet_account_id" = $1`,
      [D],
    );
    expect(await history.dueAccounts(10)).toContain(D);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await service.page(D, undefined, undefined)).entries).toEqual([]);
    // without entries and without a source it is no account with a history any more
    await source.query(
      `UPDATE "wallet_history_state" SET "matched_at" = now() - interval '11 minutes' WHERE "wallet_account_id" = $1`,
      [D],
    );
    expect(await history.dueAccounts(10)).not.toContain(D);
  });

  it('keeps an address a wallet holds in the history after its request is older than the windows', async () => {
    const history = new HistoryStore(sync);
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [F]);
    // an address wallet of F holds the fixed address; F asked for it long ago, and the sync service synced it since
    const old = `now() - interval '400 days'`;
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at")
       VALUES ('Bitcoin', $1, $2, ${old}, ${old})`,
      [F, FIXED_ADDRESS],
    );
    await source.query(`UPDATE "btc_watched_address" SET "synced_at" = now() WHERE "address" = $1`, [FIXED_ADDRESS]);
    const [wallet] = await source.query(
      `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', 'Bitcoin')
       RETURNING "id"`,
      [F],
    );
    await source.query(
      `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type")
       VALUES ($1, $2, 'Bitcoin', $3, 'wpkh')`,
      [wallet.id, F, FIXED_ADDRESS],
    );
    expect(await history.dueAccounts(10)).toContain(F);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await service.page(F, undefined, undefined)).entries.map((entry) => entry.id)).toContain(
      `c-Bitcoin-${TXID(9)}`,
    );
    // once no wallet holds it, the old request has lapsed and the stored entries are rebuilt without it
    await source.query(`DELETE FROM "account_wallet" WHERE "id" = $1`, [wallet.id]);
    await source.query(
      `UPDATE "wallet_history_state" SET "matched_at" = now() - interval '11 minutes' WHERE "wallet_account_id" = $1`,
      [F],
    );
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await service.page(F, undefined, undefined)).entries).toEqual([]);
  });

  it('puts accounts due for a change before periodic rematches, and lets a dropped transaction leave the history', async () => {
    const history = new HistoryStore(sync);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await history.dueAccounts(10)).toEqual([]);
    const dropped = `c-Bitcoin-${TXID(3)}`;
    expect((await service.page(A, undefined, undefined)).entries.map((entry) => entry.id)).toContain(dropped);
    // the receive in the mempool is dropped: the sync service deletes its address rows, then marks it dropped
    await source.query(`DELETE FROM "btc_address_transaction" WHERE "txid" = $1`, [TXID(3)]);
    await source.query(`UPDATE "btc_transaction" SET "status" = 'dropped', "synced_at" = now() WHERE "txid" = $1`, [
      TXID(3),
    ]);
    // B waits for its periodic rematch longer than A, whose DFX rows just changed: A comes first
    await source.query(
      `UPDATE "wallet_history_state" SET "matched_at" = now() - interval '20 minutes' WHERE "wallet_account_id" = $1`,
      [B],
    );
    await source.query(`UPDATE "wallet_history_state" SET "due" = true WHERE "wallet_account_id" = $1`, [A]);
    expect(await history.dueAccounts(1)).toEqual([A]);
    expect(await history.dueAccounts(10)).toEqual([A, B]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await history.dueAccounts(10)).toEqual([]);
    expect((await service.page(A, undefined, undefined)).entries.map((entry) => entry.id)).not.toContain(dropped);
  });

  it('builds the history of a DFX Ultra account from its addresses, like that of every other descriptor', async () => {
    const history = new HistoryStore(sync);
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [E]);
    // An Ultra account of E, stored as `POST /v1/wallet/ultra/:blockchain/descriptor` stores it, with one address.
    const [ultra] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ('Bitcoin', $1, $2, $3) RETURNING "id"`,
      [E, ultraDescriptor(), ultraAccountKey(ultraDescriptor())],
    );
    const address = ultraAddress(0, 0).address;
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
         "derivation_index", "status")
       VALUES ('Bitcoin', $1, $2, $3, 0, 0, 'synced')`,
      [address, E, ultra.id],
    );
    await source.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_time", "fee", "vsize",
         "status", "synced_at")
       VALUES ('Bitcoin', $1, '00', 100, '2026-12-09T13:00:00.000Z', 300, 100, 'confirmed', now() - interval '1 hour')`,
      [TXID(11)],
    );
    await source.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent")
       VALUES ('Bitcoin', $1, $2, 60000, 0)`,
      [address, TXID(11)],
    );
    // the descriptor alone makes E an account with a history, without a DFX link
    expect(await history.dueAccounts(10)).toContain(E);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await history.dueAccounts(10)).not.toContain(E);
    const page = await service.page(E, undefined, undefined);
    expect(page.entries.map((entry) => [entry.id, entry.kind, entry.state])).toEqual([
      [`c-Bitcoin-${TXID(11)}`, 'receive', 'completed'],
    ]);
    // the Ultra address is E's only: no other account's history has its transaction
    for (const other of [A, B, C, D]) {
      expect((await service.page(other, undefined, undefined)).entries.some((e) => e.id.endsWith(TXID(11)))).toBe(
        false,
      );
    }
  });

  it('answers decimals of Postgres without trailing zeros', () => {
    expect(plainDecimal(null)).toBeNull();
    expect(plainDecimal('12')).toBe('12');
    expect(plainDecimal('0.10000000')).toBe('0.1');
    expect(plainDecimal('5.000')).toBe('5');
  });

  it('migrates the addresses of the DFX rows down and up, marking every account with DFX rows due', async () => {
    const columns = () =>
      source.query(
        `SELECT "column_name" FROM information_schema.columns
         WHERE "table_name" = 'dfx_transaction' AND "column_name" LIKE '%_address' ORDER BY "column_name"`,
      );
    const withRows: { wallet_account_id: string }[] = await source.query(
      `SELECT DISTINCT "wallet_account_id" FROM "dfx_transaction" ORDER BY "wallet_account_id"`,
    );
    expect(withRows.length).toBeGreaterThan(0);
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'DfxTransactionAddress%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(await columns()).toEqual([]);
    await source.query(`UPDATE "wallet_history_state" SET "due" = false`);
    await source.runMigrations();
    expect(await columns()).toEqual([{ column_name: 'input_address' }, { column_name: 'output_address' }]);
    // the rows stored before have no address yet: their accounts are matched again at once
    expect(
      await source.query(
        `SELECT "wallet_account_id" FROM "wallet_history_state" WHERE "due" ORDER BY "wallet_account_id"`,
      ),
    ).toEqual(withRows);
    expect(await asRole(source, SYNC_ROLE, `UPDATE "dfx_transaction" SET "output_address" = ''`)).toContain(
      'CHK_dfx_transaction_output_address',
    );
  });

  it('migrates down and up again', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'DfxHistory%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(await source.query(`SELECT to_regclass('dfx_link') AS l, to_regclass('wallet_history_entry') AS e`)).toEqual(
      [{ l: null, e: null }],
    );
    await source.runMigrations();
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "wallet_history_entry"')).toBe('ok');
  });
});
