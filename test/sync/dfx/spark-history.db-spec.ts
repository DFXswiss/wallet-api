import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { DfxHistoryService } from '../../../src/dfx-history/dfx-history.service';
import { DfxHistoryStore } from '../../../src/dfx-history/dfx-history.store';
import { matchJob } from '../../../src/sync/dfx/dfx-module';
import { SPARK_ASSET_ID, sparkEntryId } from '../../../src/sync/dfx/history-matcher';
import { HistoryStore } from '../../../src/sync/dfx/history-store';
import { SyncDatabase } from '../../../src/sync/database';
import { MemoryLogger } from '../support/fakes';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { testKeys } from './fixtures';
import { allNetworksOn } from '../../wallet-networks.fixtures';

// The payments of the Spark wallet in the merged history (README.md, "DFX history"): an account whose only source is
// its Spark wallet has a history while the spark family is on, each payment is one entry, and a payment the sync
// service stores or changes after the last match makes the account due. While the family is off nothing of it is read.

/** Account S: a Spark wallet only, without a descriptor, an address request or a DFX link. */
const S = '00000000-0000-4000-8000-0000000000e1';
/** Account O: another account with a Spark payment. */
const O = '00000000-0000-4000-8000-0000000000e2';
const INVOICE = 'lnbcrt10u1pexamplepaidinvoice';
const SENT_INVOICE = 'lnbcrt20u1pexamplesentinvoice';
const ADDRESS = `sparkrt1${'p'.repeat(62)}`;

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe('Spark payments in the merged history on the database', () => {
  let source: DataSource;
  let api: DataSource;
  let sync: SyncDatabase;
  let service: DfxHistoryService;

  const payment = (
    id: string,
    direction: string,
    method: string,
    status: string,
    amount: number,
    fee: number,
    paidAt: string,
    details: Record<string, string> = {},
  ) =>
    source.query(
      `INSERT INTO "spark_payment" ("wallet_account_id", "id", "direction", "method", "status", "amount_sats",
         "fee_sats", "paid_at", "details", "updated_at")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() - interval '1 hour')`,
      [S, id, direction, method, status, amount, fee, paidAt, JSON.stringify(details)],
    );

  beforeAll(async () => {
    source = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    sync = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    const config = { get: () => testKeys().publicKey } as unknown as ConfigService;
    service = new DfxHistoryService(new DfxHistoryStore(api), config, allNetworksOn());

    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [S, O]);
    // Another account's payment is never in S's history.
    await source.query(
      `INSERT INTO "spark_payment" ("wallet_account_id", "id", "direction", "method", "status", "amount_sats",
         "paid_at", "updated_at")
       VALUES ($1, 'o-1', 'receive', 'lightning', 'completed', 4000, '2026-12-01T09:00:00.000Z', now() - interval '1 hour')`,
      [O],
    );
    await payment('p-in', 'receive', 'lightning', 'completed', 1000, 0, '2026-12-01T10:00:00.000Z', {
      invoice: INVOICE,
      description: 'Coffee',
    });
    await payment('p-out', 'send', 'lightning', 'completed', 2000, 3, '2026-12-01T11:00:00.000Z');
    await payment('p-spark', 'send', 'spark', 'pending', 500, 0, '2026-12-01T12:00:00.000Z');
    await payment('p-failed', 'send', 'lightning', 'failed', 700, 2, '2026-12-01T13:00:00.000Z');
    // A method the payment list does not answer is not in the history either.
    await payment('p-other', 'receive', 'deposit', 'completed', 900, 0, '2026-12-01T14:00:00.000Z');
    // The account's sends that made two of them: the invoice and the Spark address they named.
    await source.query(
      `INSERT INTO "spark_send_request" ("wallet_account_id", "destination", "amount_sats", "status", "payment_id")
       VALUES ($1, $2, NULL, 'published', 'p-out'), ($1, $3, 500, 'published', 'p-spark')`,
      [S, SENT_INVOICE, ADDRESS],
    );
  });

  afterAll(async () => {
    await sync.close();
    await api.destroy();
    await source.destroy();
  });

  it('reads nothing of the Spark wallet while the spark family is off', async () => {
    const history = new HistoryStore(sync, { fiatBalances: false });
    expect(await history.dueAccounts(10)).toEqual([]);
    const seen: number[] = [];
    await history.rematch(S, (_chain, _dfx, _fiat, spark) => {
      seen.push(spark.length);
      return { entries: [], fingerprint: 'off' };
    });
    expect(seen).toEqual([0]);
    await source.query(`DELETE FROM "wallet_history_state"`);
  });

  it('makes an account with Spark payments due and lists each payment as one entry, newest first', async () => {
    const history = new HistoryStore(sync, { fiatBalances: false, spark: true });
    expect(await history.dueAccounts(10)).toEqual([S, O]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await history.dueAccounts(10)).toEqual([]);
    expect((await service.page(O, undefined, undefined)).entries.map((entry) => entry.id)).toEqual([
      sparkEntryId('o-1'),
    ]);

    const page = await service.page(S, undefined, undefined);
    expect(page.entries.map((entry) => entry.id)).toEqual(
      ['p-failed', 'p-spark', 'p-out', 'p-in'].map((id) => sparkEntryId(id)),
    );
    expect(page.entries.map((entry) => [entry.kind, entry.state, entry.legs])).toEqual([
      ['send', 'failed', []],
      ['send', 'pending', [{ assetId: SPARK_ASSET_ID, amount: '0.000005', direction: 'out' }]],
      ['send', 'completed', [{ assetId: SPARK_ASSET_ID, amount: '0.00002', direction: 'out' }]],
      ['receive', 'completed', [{ assetId: SPARK_ASSET_ID, amount: '0.00001', direction: 'in' }]],
    ]);

    const received = await service.entry(S, sparkEntryId('p-in'));
    expect(received).toMatchObject({
      time: '2026-12-01T10:00:00.000Z',
      fees: [],
      chainTransactions: [],
      spark: { paymentId: 'p-in', method: 'lightning', invoice: INVOICE, address: null, description: 'Coffee' },
    });
    const sent = await service.entry(S, sparkEntryId('p-out'));
    expect(sent).toMatchObject({
      fees: [{ kind: 'network', amount: '0.00000003', assetId: SPARK_ASSET_ID }],
      spark: { paymentId: 'p-out', invoice: SENT_INVOICE, address: null, description: null },
    });
    expect((await service.entry(S, sparkEntryId('p-spark'))).spark).toEqual({
      paymentId: 'p-spark',
      method: 'spark',
      invoice: null,
      address: ADDRESS,
      description: null,
    });
  });

  it('matches again once the sync service stores a change of a payment, only while the family is on', async () => {
    await source.query(
      `UPDATE "spark_payment" SET "status" = 'completed', "updated_at" = now() WHERE "id" = 'p-spark'`,
    );
    expect(await new HistoryStore(sync, { fiatBalances: false }).dueAccounts(10)).toEqual([]);
    const history = new HistoryStore(sync, { fiatBalances: false, spark: true });
    expect(await history.dueAccounts(10)).toEqual([S]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await service.entry(S, sparkEntryId('p-spark'))).state).toBe('completed');
  });
});
