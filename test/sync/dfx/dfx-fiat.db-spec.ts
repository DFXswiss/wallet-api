import { Pool } from 'pg';
import { DataSource } from 'typeorm';
import { parseX25519PublicKey, sealCredential } from '../../../src/dfx-history/credential-seal';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { FiatStore } from '../../../src/fiat/fiat.store';
import { CredentialBox } from '../../../src/sync/dfx/credential-box';
import { DfxApiError } from '../../../src/sync/dfx/dfx-fiat-client';
import { FiatBalanceJobConfig, fiatBalanceJob, fiatRateJob } from '../../../src/sync/dfx/dfx-fiat-jobs';
import type { FiatBalancesAnswer, FiatHistoryPage, FiatMovement } from '../../../src/sync/dfx/dfx-fiat-parsers';
import { DfxFiatStore, DueFiatAccount } from '../../../src/sync/dfx/dfx-fiat-store';
import { DfxStore } from '../../../src/sync/dfx/dfx-store';
import { fiatHoldings } from '../../../src/sync/dfx/fiat-portfolio-source';
import { SyncDatabase } from '../../../src/sync/database';
import type { TransactionalDb } from '../../../src/sync/prices/price-writer';
import { pollUntil } from '../../support/poll';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { testKeys } from './fixtures';

const A = '00000000-0000-4000-8000-0000000000d1';
const B = '00000000-0000-4000-8000-0000000000d2';
const C = '00000000-0000-4000-8000-0000000000d3';

/** The DFX link credentials of A and B, as the DFX API issues them (the link of C is revoked). */
const CRED_A = `dfxh_${'a'.repeat(43)}`;
const CRED_B = `dfxh_${'b'.repeat(43)}`;

const keys = testKeys();
/** The sync service's key of the sealed link credentials. */
const box = CredentialBox.fromEncoded(keys.privateKey, 'KEY');
const recipient = parseX25519PublicKey(keys.publicKey, 'KEY');

/** Stores an active DFX link as wallet-api does: the credential sealed to the sync service's key. */
async function link(source: DataSource, account: string, credential: string, keyId = box.keyId): Promise<void> {
  await source.query(
    `INSERT INTO "dfx_link" ("wallet_account_id", "state", "credential", "key_id") VALUES ($1, 'active', $2, $3)
     ON CONFLICT ("wallet_account_id") DO UPDATE SET "state" = 'active', "credential" = EXCLUDED."credential",
       "key_id" = EXCLUDED."key_id"`,
    [account, sealCredential(credential, account, recipient), keyId],
  );
}

/** The due fiat account of a wallet account, as the job reads it. */
async function dueAccount(store: DfxFiatStore, account: string): Promise<DueFiatAccount> {
  const due = (await store.dueAccounts(0, 10)).find((item) => item.walletAccountId === account);
  if (!due) {
    throw new Error(`no due account ${account}`);
  }
  return due;
}

/** The DFX link of an account as the DFX link job reads it (src/sync/dfx/dfx-store.ts). */
async function dueLink(source: DataSource, account: string) {
  const [row] = await source.query(
    `SELECT "credential", "key_id", "failures", "updated_at" FROM "dfx_link" WHERE "wallet_account_id" = $1`,
    [account],
  );
  return {
    walletAccountId: account,
    credential: row.credential as Buffer,
    keyId: row.key_id as string,
    failures: Number(row.failures),
    updatedAt: new Date(row.updated_at),
  };
}

/** The rows of `fiat_sync_state`, `fiat_balance`, and `fiat_balance_movement` of an account. */
async function fiatRows(source: DataSource, account: string): Promise<number[]> {
  const counts: number[] = [];
  for (const table of ['fiat_sync_state', 'fiat_balance', 'fiat_balance_movement']) {
    const sql = `SELECT count(*)::int AS "n" FROM "${table}" WHERE "wallet_account_id" = $1`;
    const [{ n }] = await source.query(sql, [account]);
    counts.push(n);
  }
  return counts;
}

async function asRole(source: DataSource, role: string, sql: string): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.startTransaction();
  try {
    await runner.query(`SET LOCAL ROLE "${role}"`);
    await runner.query(sql);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

const t = (iso: string) => new Date(iso);

function balances(eur: [bigint, bigint, bigint], chf: [bigint, bigint, bigint] = [0n, 0n, 0n]): FiatBalancesAnswer {
  const of = ([available, reserved, pending]: [bigint, bigint, bigint]) => ({ available, reserved, pending });
  return { balances: { EUR: of(eur), CHF: of(chf) }, updated: t('2026-12-07T10:00:00Z') };
}

function mv(id: string, type: FiatMovement['type'], created: string, available: bigint, reserved: bigint, extra = {}) {
  return {
    id,
    type,
    currency: 'EUR',
    amount: available + reserved === 0n ? (reserved > 0n ? reserved : -reserved) : available + reserved,
    availableDelta: available,
    reservedDelta: reserved,
    orderId: null,
    transactionUid: null,
    created: t(created),
    ...extra,
  } as FiatMovement;
}

/** A DFX API with per-account balances and history; `history` answers the movements at or after `from`. */
function fakeApi(data: Record<string, { balances: FiatBalancesAnswer; movements: FiatMovement[] }>) {
  const byCredential = (credential: string) => {
    const entry = data[credential];
    if (!entry) {
      throw new DfxApiError('unauthorized');
    }
    return entry;
  };
  return {
    balances: jest.fn(async (credential: string) => byCredential(credential).balances),
    history: jest.fn(
      async (credential: string, currency: string, from: Date, limit: number): Promise<FiatHistoryPage> => {
        const movements = byCredential(credential)
          .movements.filter((item) => item.currency === currency && item.created >= from)
          .sort((a, b) => a.created.getTime() - b.created.getTime())
          .slice(0, limit);
        const newest = movements.length === 0 ? null : movements[movements.length - 1].created;
        return { movements, entries: movements.length, newest };
      },
    ),
  };
}

const CONFIG: FiatBalanceJobConfig = { balanceIntervalMs: 0, batch: 10, historyPageSize: 2, maxHistoryPages: 5 };

describe('fiat balances in the database', () => {
  let source: DataSource;
  let db: SyncDatabase;

  beforeAll(async () => {
    source = await freshSchema();
    db = syncDatabase();
  });

  afterAll(async () => {
    await db.close();
    await source.destroy();
  });

  beforeEach(async () => {
    await source.query(`TRUNCATE "wallet_account" CASCADE`);
    await source.query(`DELETE FROM "price_quote"`);
    await source.query(`DELETE FROM "price_point"`);
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2), ($3)`, [A, B, C]);
    await link(source, A, CRED_A);
    await link(source, B, CRED_B);
    await source.query(`INSERT INTO "dfx_link" ("wallet_account_id", "state") VALUES ($1, 'revoked')`, [C]);
  });

  it('reads the route under the API role and locks the link under the sync role', async () => {
    // The route's reads need nothing more than the API role has.
    const runner = source.createQueryRunner();
    await runner.startTransaction();
    try {
      await runner.query(`SET LOCAL ROLE "${API_ROLE}"`);
      const store = new FiatStore(runner);
      expect(await store.account(B)).toEqual({ link: { state: 'active', syncedAt: null }, balances: [] });
      expect(await store.movements(B)).toEqual([]);
      expect(await store.syncState(B)).toEqual({ lastSyncAt: null, lastAttemptAt: null, lastError: null });
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
    // The fiat sync locks the link as the DFX link job does; the sync role's column grants of `dfx_link` allow it.
    expect(
      await asRole(source, SYNC_ROLE, `SELECT 1 FROM "dfx_link" WHERE "wallet_account_id" = '${A}' FOR UPDATE`),
    ).toBe('ok');
  });

  it('lets wallet-api read the fiat rows, and only the sync service write them', async () => {
    const state = `INSERT INTO "fiat_sync_state" ("wallet_account_id", "attempted_at") VALUES ('${A}', now())`;
    const balance = `INSERT INTO "fiat_balance" VALUES ('${A}', 'EUR', 1, 0, 0, now(), now())`;
    const movement = `INSERT INTO "fiat_balance_movement" VALUES ('${A}', 'm', 'DepositCredited', 'EUR', 1, 1, 0, NULL,
      NULL, now(), now())`;
    for (const sql of [state, balance, movement]) {
      expect(await asRole(source, SYNC_ROLE, sql)).toBe('ok');
      expect(await asRole(source, API_ROLE, sql)).toContain('permission denied');
    }
    for (const table of ['fiat_sync_state', 'fiat_balance', 'fiat_balance_movement']) {
      expect(await asRole(source, API_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
      expect(await asRole(source, SYNC_ROLE, `DELETE FROM "${table}"`)).toBe('ok');
    }
    expect(
      await asRole(source, SYNC_ROLE, `INSERT INTO "fiat_balance" VALUES ('${A}', 'USD', 1, 0, 0, now(), now())`),
    ).toContain('check constraint');
    expect(
      await asRole(source, SYNC_ROLE, `INSERT INTO "fiat_balance" VALUES ('${A}', 'EUR', -1, 0, 0, now(), now())`),
    ).toContain('check constraint');
  });

  it('syncs every linked account with its own credential, reads the history page by page, and stores it once', async () => {
    const accountA = {
      balances: balances([10_000n, 2_000n, 500n], [5_000n, 0n, 0n]),
      movements: [
        mv('d1', 'DepositCredited', '2026-12-01T10:00:00Z', 15_000n, 0n),
        mv('r1', 'BuyReserved', '2026-12-02T10:00:00Z', -5_000n, 5_000n, { orderId: 'o1' }),
        mv('s1', 'BuySettled', '2026-12-03T10:00:00Z', 0n, -3_000n, { orderId: 'o1' }),
        mv('c1', 'DepositCredited', '2026-12-04T10:00:00Z', 5_000n, 0n, { currency: 'CHF', transactionUid: 'T1' }),
      ],
    };
    const api = fakeApi({
      [CRED_A]: accountA,
      [CRED_B]: { balances: balances([0n, 0n, 0n]), movements: [] },
    });
    const log = new MemoryLogger();
    const job = fiatBalanceJob(db, api, box, CONFIG, jest.fn(), log, () => t('2026-12-07T10:05:00Z'));
    await job.run();
    // The revoked link is not read.
    expect(api.balances.mock.calls.map(([credential]) => credential).sort()).toEqual([CRED_A, CRED_B]);
    // EUR: full pages of two from the start, each next one from the newest time of the page before, until a short
    // page; CHF one short page.
    expect(
      api.history.mock.calls
        .filter(([credential]) => credential === CRED_A)
        .map(([, currency, from]) => [currency, from.toISOString()]),
    ).toEqual([
      ['EUR', '1970-01-01T00:00:00.000Z'],
      ['EUR', '2026-12-02T10:00:00.000Z'],
      ['EUR', '2026-12-03T10:00:00.000Z'],
      ['CHF', '1970-01-01T00:00:00.000Z'],
    ]);
    expect(
      await source.query(
        `SELECT "currency", "available"::text, "reserved"::text, "pending"::text FROM "fiat_balance"
         WHERE "wallet_account_id" = $1 ORDER BY "currency"`,
        [A],
      ),
    ).toEqual([
      { currency: 'CHF', available: '50.00', reserved: '0.00', pending: '0.00' },
      { currency: 'EUR', available: '100.00', reserved: '20.00', pending: '5.00' },
    ]);
    expect(
      (
        await source.query(`SELECT "id" FROM "fiat_balance_movement" WHERE "wallet_account_id" = $1 ORDER BY "id"`, [A])
      ).map((row: { id: string }) => row.id),
    ).toEqual(['c1', 'd1', 'r1', 's1']);

    // The endpoint reads the account and its movements.
    const store = new FiatStore(source);
    const account = await store.account(A);
    expect(account.link).toEqual({ state: 'active', syncedAt: t('2026-12-07T10:05:00Z') });
    expect(account.balances.find((row) => row.currency === 'EUR')).toMatchObject({
      available: '100.00',
      reserved: '20.00',
      pending: '5.00',
    });
    expect((await store.movements(A)).map((item) => [item.id, item.type, item.amount, item.orderId])).toEqual([
      ['d1', 'DepositCredited', 15_000n, null],
      ['r1', 'BuyReserved', 5_000n, 'o1'],
      ['s1', 'BuySettled', -3_000n, 'o1'],
      ['c1', 'DepositCredited', 5_000n, null],
    ]);
    expect(await store.account('00000000-0000-4000-8000-0000000000ee')).toEqual({ link: null, balances: [] });

    // The next run starts one overlap (an hour) before the newest stored movement of each currency and stores what it
    // reads again once.
    api.history.mockClear();
    await job.run();
    expect(
      api.history.mock.calls
        .filter(([credential]) => credential === CRED_A)
        .map(([, currency, from]) => [currency, from.toISOString()]),
    ).toEqual([
      ['EUR', '2026-12-03T09:00:00.000Z'],
      ['CHF', '2026-12-04T09:00:00.000Z'],
    ]);
    expect(await source.query(`SELECT count(*)::int AS "n" FROM "fiat_balance_movement"`)).toEqual([{ n: 4 }]);

    // A movement the DFX API shows only now, created before the newest stored one but within the overlap, is read.
    accountA.movements.push(mv('late', 'DepositCredited', '2026-12-03T09:30:00Z', 1_000n, 0n));
    await job.run();
    expect(
      (
        await source.query(`SELECT "id" FROM "fiat_balance_movement" WHERE "wallet_account_id" = $1 ORDER BY "id"`, [A])
      ).map((row: { id: string }) => row.id),
    ).toEqual(['c1', 'd1', 'late', 'r1', 's1']);
    expect(log.entries).toEqual([]);
  });

  it('syncs an account as the sync role, and stores nothing for a link that ended or was linked again', async () => {
    // The database role of the sync service in production, not the owner of the tables.
    const roleDb = SyncDatabase.connect(
      testDatabaseUrl(),
      new MemoryLogger(),
      (config) => new Pool({ ...config, options: `-c role=${SYNC_ROLE}` }),
    );
    try {
      expect(await roleDb.query(`SELECT current_user AS "role"`)).toEqual([{ role: SYNC_ROLE }]);
      const api = fakeApi({
        [CRED_A]: {
          balances: balances([10_000n, 0n, 0n], [700n, 0n, 0n]),
          movements: [mv('d1', 'DepositCredited', '2026-12-01T10:00:00Z', 10_000n, 0n)],
        },
        [CRED_B]: { balances: balances([0n, 0n, 0n]), movements: [] },
      });
      const now = t('2026-12-07T10:05:00Z');
      const log = new MemoryLogger();
      await fiatBalanceJob(roleDb, api, box, CONFIG, jest.fn(), log, () => now).run();
      expect(log.entries).toEqual([]);
      expect(
        await source.query(`SELECT "wallet_account_id", "synced_at", "error" FROM "fiat_sync_state" ORDER BY 1`),
      ).toEqual([
        { wallet_account_id: A, synced_at: now, error: null },
        { wallet_account_id: B, synced_at: now, error: null },
      ]);
      expect(
        await source.query(
          `SELECT "currency", "available"::text FROM "fiat_balance" WHERE "wallet_account_id" = $1 ORDER BY 1`,
          [A],
        ),
      ).toEqual([
        { currency: 'CHF', available: '7.00' },
        { currency: 'EUR', available: '100.00' },
      ]);
      expect(await source.query(`SELECT "id" FROM "fiat_balance_movement"`)).toEqual([{ id: 'd1' }]);

      // A failure is recorded under the sync role as well.
      const store = new DfxFiatStore(roleDb);
      await store.recordFailure(await dueAccount(store, B), 'http-500', now);
      expect(await source.query(`SELECT "error" FROM "fiat_sync_state" WHERE "wallet_account_id" = $1`, [B])).toEqual([
        { error: 'http-500' },
      ]);

      // The DFX link job ends the link of A (after an unlink or a refused credential) under the sync role: it deletes
      // the fiat rows with the credential.
      const a = await dueAccount(store, A);
      expect(await new DfxStore(roleDb).end(await dueLink(source, A), 'active', 'revoked', null)).toBe(true);
      expect(await fiatRows(source, A)).toEqual([0, 0, 0]);
      expect(await new FiatStore(source).account(A)).toEqual({
        link: { state: 'revoked', syncedAt: null },
        balances: [],
      });
      // A sync that read the ended credential stores nothing and records nothing, also once the account linked again
      // with another credential (possibly of another DFX account).
      const movement = [mv('d2', 'DepositCredited', '2026-12-02T10:00:00Z', 1n, 0n)];
      expect(await store.save(a, balances([1n, 0n, 0n]), movement, now)).toBe(false);
      await link(source, A, CRED_B);
      expect(await store.save(a, balances([1n, 0n, 0n]), movement, now)).toBe(false);
      await store.recordFailure(a, 'http-500', now);
      expect(await fiatRows(source, A)).toEqual([0, 0, 0]);
    } finally {
      await roleDb.close();
    }
  });

  it('sends no credential that does not open with the key, and records it as unreadable', async () => {
    // B's credential carries the id of another key; A's carries this key's id but was sealed for another account.
    await link(source, B, CRED_B, 'ffffffffffffffff');
    const sealed = sealCredential(CRED_A, B, recipient);
    await source.query(`UPDATE "dfx_link" SET "credential" = $2 WHERE "wallet_account_id" = $1`, [A, sealed]);
    const api = fakeApi({});
    // Not an outage of the DFX API: the run does not fail.
    await fiatBalanceJob(db, api, box, CONFIG, jest.fn(), new MemoryLogger(), () => t('2026-12-07T10:05:00Z')).run();
    expect(api.balances).not.toHaveBeenCalled();
    expect(await source.query(`SELECT "wallet_account_id", "error" FROM "fiat_sync_state" ORDER BY 1`)).toEqual([
      { wallet_account_id: A, error: 'credential-unreadable' },
      { wallet_account_id: B, error: 'credential-unreadable' },
    ]);
  });

  // A concurrent transaction changes the link of B and holds its row until it commits: the failure waits for the lock on
  // the link, then finds it no longer active with the credential it read; nothing is recorded and nothing fails.
  it.each([
    ['deleted (with its wallet account)', `DELETE FROM "dfx_link" WHERE "wallet_account_id" = $1`],
    [
      'ended (revoked, as DfxStore.end does)',
      `UPDATE "dfx_link" SET "state" = 'revoked', "credential" = NULL, "key_id" = NULL, "updated_at" = now()
       WHERE "wallet_account_id" = $1`,
    ],
  ])('records no failure for a link %s while it is written', async (_name, change) => {
    const b = await dueAccount(new DfxFiatStore(db), B);
    const other = source.createQueryRunner();
    await other.startTransaction();
    try {
      await other.query(change, [B]);
      const failure = new DfxFiatStore(db).recordFailure(b, 'http-500', t('2026-12-07T10:05:00Z'));
      // No deadline of its own; it ends with the test, and the finally below rolls the other transaction back
      // (test/support/poll.ts).
      await pollUntil(async () => {
        const [{ n }] = await source.query(
          `SELECT count(*)::int AS "n" FROM pg_stat_activity
           WHERE "wait_event_type" = 'Lock' AND "query" LIKE '%FROM "dfx_link"%FOR UPDATE%'`,
        );
        return n > 0;
      }, 20);
      await other.commitTransaction();
      await expect(failure).resolves.toBeUndefined();
    } finally {
      if (other.isTransactionActive) {
        await other.rollbackTransaction();
      }
      await other.release();
    }
    expect(
      await source.query(`SELECT count(*)::int AS "n" FROM "fiat_sync_state" WHERE "wallet_account_id" = $1`, [B]),
    ).toEqual([{ n: 0 }]);
  });

  it('passes on every database error of a sync or a failure', async () => {
    const boom = Object.assign(new Error('connection lost'), { code: '08006' });
    const otherKey = Object.assign(new Error('other key'), { code: '23503', constraint: 'FK_other' });
    const account: DueFiatAccount = { walletAccountId: A, credential: Buffer.from('sealed'), keyId: box.keyId };
    for (const error of [boom, otherKey]) {
      const failing: TransactionalDb = {
        query: async () => {
          throw error;
        },
        transaction: async () => {
          throw error;
        },
      };
      const store = new DfxFiatStore(failing);
      await expect(store.save(account, balances([1n, 0n, 0n]), [], t('2026-12-07T10:05:00Z'))).rejects.toBe(error);
      await expect(store.recordFailure(account, 'http-500', t('2026-12-07T10:05:00Z'))).rejects.toBe(error);
    }
  });

  it('values a fiat holding at available + reserved and counts a buy from the balance once', async () => {
    // 150.00 deposited; 50.00 reserved for a buy (value unchanged); 30.00 of it settled (leaves the fiat balance, the
    // crypto arrives on chain); 20.00 released. Pending sale proceeds of 5.00 are not counted.
    const api = fakeApi({
      [CRED_A]: {
        balances: balances([12_000n, 0n, 500n]),
        movements: [
          mv('d1', 'DepositCredited', '2026-12-01T10:00:00Z', 15_000n, 0n),
          mv('r1', 'BuyReserved', '2026-12-02T10:00:00Z', -5_000n, 5_000n, { orderId: 'o1' }),
          mv('s1', 'BuySettled', '2026-12-03T10:00:00Z', 0n, -3_000n, { orderId: 'o1' }),
          mv('x1', 'BuyReservationReleased', '2026-12-03T11:00:00Z', 2_000n, -2_000n, { orderId: 'o1' }),
        ],
      },
    });
    const now = t('2026-12-07T10:05:00Z');
    await fiatBalanceJob(db, api, box, CONFIG, jest.fn(), new MemoryLogger(), () => now).run();
    const holdings = await fiatHoldings(db, A, now.getTime() + 1000);
    expect(holdings).toEqual([
      {
        assetId: 'fiat:EUR',
        source: 'fiat',
        decimals: 2,
        testValue: false,
        priceAsset: 'eur',
        data: {
          balance: 12_000n,
          ledger: [
            { time: Date.parse('2026-12-01T10:00:00Z') / 1000, amount: 15_000n },
            { time: Date.parse('2026-12-03T10:00:00Z') / 1000, amount: -3_000n },
          ],
          complete: true,
        },
      },
      {
        assetId: 'fiat:CHF',
        source: 'fiat',
        decimals: 2,
        testValue: false,
        priceAsset: 'chf',
        data: { balance: 0n, ledger: [], complete: true },
      },
    ]);
    // Five minutes later without a sync the holdings are not complete, and known current up to that sync.
    expect((await fiatHoldings(db, A, now.getTime() + 300_000))[0].data).not.toHaveProperty('currentAt');
    expect((await fiatHoldings(db, A, now.getTime() + 300_001))[0].data).toMatchObject({
      balance: 12_000n,
      complete: false,
      currentAt: now.getTime(),
    });
  });

  it('opens the ledger with what the stored movements do not explain', async () => {
    const api = fakeApi({
      [CRED_A]: {
        balances: balances([10_000n, 0n, 0n], [700n, 0n, 0n]),
        movements: [mv('d2', 'DepositCredited', '2026-12-05T10:00:00Z', 4_000n, 0n)],
      },
    });
    const now = t('2026-12-07T10:05:00Z');
    await fiatBalanceJob(db, api, box, CONFIG, jest.fn(), new MemoryLogger(), () => now).run();
    const [eur, chf] = await fiatHoldings(db, A, now.getTime());
    expect(eur.data?.ledger).toEqual([
      { time: Date.parse('2026-12-05T10:00:00Z') / 1000, amount: 6_000n },
      { time: Date.parse('2026-12-05T10:00:00Z') / 1000, amount: 4_000n },
    ]);
    // Without movements the opening entry is at the source time of the balance.
    expect(chf.data?.ledger).toEqual([{ time: Date.parse('2026-12-07T10:00:00Z') / 1000, amount: 700n }]);
  });

  it('values the largest amount a balance and a movement can hold', async () => {
    // 18 integer digits and two decimals, the bound of the stored amounts (MAX_FIAT_CENTS), beyond a 64-bit integer.
    const max = 10n ** 20n - 1n;
    const api = fakeApi({
      [CRED_A]: {
        balances: balances([max, 0n, 0n]),
        movements: [mv('big', 'DepositCredited', '2026-12-05T10:00:00Z', max, 0n)],
      },
    });
    const now = t('2026-12-07T10:05:00Z');
    await fiatBalanceJob(db, api, box, CONFIG, jest.fn(), new MemoryLogger(), () => now).run();
    const [eur] = await fiatHoldings(db, A, now.getTime());
    expect(eur.data).toEqual({
      balance: max,
      ledger: [{ time: Date.parse('2026-12-05T10:00:00Z') / 1000, amount: max }],
      complete: true,
    });
  });

  it('has no holding without a link or with a revoked one, and unknown holdings before the first sync', async () => {
    expect(await new FiatStore(source).account(A)).toEqual({ link: { state: 'active', syncedAt: null }, balances: [] });
    expect(await fiatHoldings(db, C, Date.now())).toEqual([]);
    expect(await fiatHoldings(db, '00000000-0000-4000-8000-0000000000ee', Date.now())).toEqual([]);
    expect((await fiatHoldings(db, A, Date.now())).map((holding) => [holding.assetId, holding.data])).toEqual([
      ['fiat:EUR', null],
      ['fiat:CHF', null],
    ]);
  });

  it('records a failure per account, keeps its last sync, and fails the run only when the source is down', async () => {
    const store = new DfxFiatStore(db);
    const now = t('2026-12-07T10:05:00Z');
    const okApi = fakeApi({ [CRED_A]: { balances: balances([100n, 0n, 0n]), movements: [] } });
    // B's credential is refused (unauthorized): recorded, but the run does not fail for it.
    await fiatBalanceJob(db, okApi, box, CONFIG, jest.fn(), new MemoryLogger(), () => now).run();
    expect(
      await source.query(`SELECT "wallet_account_id", "synced_at", "error" FROM "fiat_sync_state" ORDER BY 1`),
    ).toEqual([
      { wallet_account_id: A, synced_at: now, error: null },
      { wallet_account_id: B, synced_at: null, error: 'unauthorized' },
    ]);
    // lastSyncAt of the link comes from fiat_sync_state only.
    const fiatStore = new FiatStore(source);
    expect(await fiatStore.syncState(A)).toEqual({ lastSyncAt: now, lastAttemptAt: now, lastError: null });
    expect(await fiatStore.syncState(B)).toEqual({ lastSyncAt: null, lastAttemptAt: now, lastError: 'unauthorized' });

    const down = {
      balances: jest.fn(async () => {
        throw new DfxApiError('http-503');
      }),
      history: jest.fn(),
    };
    await expect(
      fiatBalanceJob(db, down, box, CONFIG, jest.fn(), new MemoryLogger(), () => t('2026-12-07T10:06:00Z')).run(),
    ).rejects.toThrow('fiat balances not synced (http-503)');
    expect(
      await source.query(`SELECT "synced_at", "error" FROM "fiat_sync_state" WHERE "wallet_account_id" = $1`, [A]),
    ).toEqual([{ synced_at: now, error: 'http-503' }]);

    // A database error is the run's failure, not the account's.
    const broken = {
      balances: jest.fn(async () => {
        throw new Error('boom');
      }),
      history: jest.fn(),
    };
    await expect(fiatBalanceJob(db, broken, box, CONFIG, jest.fn(), new MemoryLogger()).run()).rejects.toThrow('boom');

    // A failure of an account whose link is gone records nothing.
    const gone = { walletAccountId: '00000000-0000-4000-8000-0000000000ee', credential: Buffer.from('x'), keyId: 'x' };
    await store.recordFailure(gone, 'http-500', now);
    expect(await source.query(`SELECT count(*)::int AS "n" FROM "fiat_sync_state"`)).toEqual([{ n: 2 }]);
  });

  it('waits for the interval, stops on a history that cannot move on, and stores nothing for a link unlinked meanwhile', async () => {
    const store = new DfxFiatStore(db);
    const a = await dueAccount(store, A);
    await store.recordFailure(a, 'http-500', t('2026-12-01T00:00:00Z'));
    const month = 31 * 24 * 3600 * 1000;
    expect((await store.dueAccounts(month * 1000, 10)).map((account) => account.walletAccountId)).toEqual([B]);
    expect((await store.dueAccounts(0, 10)).map((account) => account.walletAccountId)).toEqual([B, A]);
    expect((await store.dueAccounts(0, 1)).map((account) => account.walletAccountId)).toEqual([B]);

    const same = '2026-12-01T10:00:00Z';
    const stuck = fakeApi({
      [CRED_A]: {
        balances: balances([0n, 0n, 0n]),
        movements: [mv('a', 'DepositCredited', same, 1n, 0n), mv('b', 'DepositCredited', same, 1n, 0n)],
      },
      [CRED_B]: { balances: balances([0n, 0n, 0n]), movements: [] },
    });
    // The first page holds two entries of one time; the next page starts there and holds the same two again.
    stuck.history.mockImplementation(async (credential, currency) =>
      credential === CRED_A && currency === 'EUR'
        ? { movements: [], entries: 2, newest: t(same) }
        : { movements: [], entries: 0, newest: null },
    );
    await fiatBalanceJob(db, stuck, box, CONFIG, jest.fn(), new MemoryLogger()).run();
    expect(await source.query(`SELECT "wallet_account_id", "error" FROM "fiat_sync_state" ORDER BY 1`)).toEqual([
      { wallet_account_id: A, error: 'history-stuck' },
      { wallet_account_id: B, error: null },
    ]);

    // A full page without a time cannot move on either; with every account failing so, the run fails.
    stuck.history.mockImplementation(async () => ({ movements: [], entries: 2, newest: null }));
    await expect(fiatBalanceJob(db, stuck, box, CONFIG, jest.fn(), new MemoryLogger()).run()).rejects.toThrow(
      'fiat balances not synced (history-stuck)',
    );

    // After maxHistoryPages full pages the rest waits for the next run, which goes on from the newest stored movement,
    // less the overlap.
    let page = 0;
    stuck.history.mockImplementation(async (credential, currency) => {
      if (credential !== CRED_A || currency !== 'EUR') {
        return { movements: [], entries: 0, newest: null };
      }
      page += 1;
      const created = `2026-11-0${page}T00:00:00Z`;
      return {
        movements: [
          mv(`p${page}a`, 'DepositCredited', created, 1n, 0n),
          mv(`p${page}b`, 'DepositCredited', created, 1n, 0n),
        ],
        entries: 2,
        newest: t(created),
      };
    });
    const paged = fiatBalanceJob(db, stuck, box, { ...CONFIG, maxHistoryPages: 2 }, jest.fn(), new MemoryLogger());
    const eurFrom = () =>
      stuck.history.mock.calls
        .filter(([credential, currency]) => credential === CRED_A && currency === 'EUR')
        .map(([, , from]) => from.toISOString());
    stuck.history.mockClear();
    await paged.run();
    expect(eurFrom()).toEqual(['1970-01-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z']);
    expect(await source.query(`SELECT "error" FROM "fiat_sync_state" WHERE "wallet_account_id" = $1`, [A])).toEqual([
      { error: null },
    ]);
    expect(
      (
        await source.query(`SELECT "id" FROM "fiat_balance_movement" WHERE "wallet_account_id" = $1 ORDER BY "id"`, [A])
      ).map((row: { id: string }) => row.id),
    ).toEqual(['p1a', 'p1b', 'p2a', 'p2b']);
    stuck.history.mockClear();
    await paged.run();
    expect(eurFrom()[0]).toBe('2026-11-01T23:00:00.000Z');

    // The user unlinked meanwhile (wallet-api sets `revoking`): nothing is stored with the credential read before.
    await source.query(`UPDATE "dfx_link" SET "state" = 'revoking' WHERE "wallet_account_id" = $1`, [A]);
    expect(await store.save(a, balances([1n, 0n, 0n]), [], new Date())).toBe(false);
    expect(
      await source.query(`SELECT "available"::text FROM "fiat_balance" WHERE "wallet_account_id" = $1 ORDER BY 1`, [A]),
    ).toEqual([{ available: '0.00' }, { available: '0.00' }]);
  });

  it('deletes the synced rows with the link row (with its wallet account)', async () => {
    const api = fakeApi({
      [CRED_A]: {
        balances: balances([100n, 0n, 0n]),
        movements: [mv('d', 'DepositCredited', '2026-12-01T00:00:00Z', 100n, 0n)],
      },
      [CRED_B]: { balances: balances([0n, 0n, 0n]), movements: [] },
    });
    await fiatBalanceJob(db, api, box, CONFIG, jest.fn(), new MemoryLogger()).run();
    expect(await fiatRows(source, A)).toEqual([1, 2, 1]);
    await source.query(`DELETE FROM "dfx_link" WHERE "wallet_account_id" = $1`, [A]);
    for (const table of ['fiat_sync_state', 'fiat_balance', 'fiat_balance_movement']) {
      expect(
        await source.query(`SELECT count(*)::int AS "n" FROM "${table}" WHERE "wallet_account_id" = $1`, [A]),
      ).toEqual([{ n: 0 }]);
    }
  });

  it('derives the EUR and CHF rates from the stored BTC prices and writes a series only when it changed', async () => {
    const job = fiatRateJob(db, 60_000);
    // Without BTC prices nothing is written.
    await job.run();
    expect(await source.query(`SELECT count(*)::int AS "n" FROM "price_quote"`)).toEqual([{ n: 0 }]);
    // With BTC in CHF only, only the rate of CHF in CHF is known.
    await source.query(`INSERT INTO "price_quote" VALUES ('btc', 'chf', 90000, '2026-12-07T10:00:00Z', now())`);
    await job.run();
    expect(await source.query(`SELECT "asset", "currency", "price" FROM "price_quote" WHERE "asset" <> 'btc'`)).toEqual(
      [{ asset: 'chf', currency: 'chf', price: 1 }],
    );
    await source.query(`DELETE FROM "price_quote"`);

    await source.query(
      `INSERT INTO "price_quote" VALUES ('btc', 'chf', 90000, '2026-12-07T10:00:00Z', now()),
       ('btc', 'eur', 100000, '2026-12-07T09:59:00Z', now()), ('btc', 'usd', 110000, '2026-12-07T10:00:00Z', now())`,
    );
    await source.query(
      `INSERT INTO "price_point" VALUES
       ('btc', 'eur', '1d', to_timestamp(1000), 100000, now()), ('btc', 'eur', '1d', to_timestamp(2000), 80000, now()),
       ('btc', 'chf', '1d', to_timestamp(1000), 90000, now()), ('btc', 'chf', '1d', to_timestamp(2500), 72000, now()),
       ('btc', 'usd', '1w', to_timestamp(1000), 1, now())`,
    );
    const transaction = jest.spyOn(db, 'transaction');
    await job.run();
    const quotes = await source.query(
      `SELECT "asset", "currency", "price", "source_time" FROM "price_quote" WHERE "asset" <> 'btc' ORDER BY 1, 2`,
    );
    expect(
      quotes.map((row: { asset: string; currency: string; price: number }) => [row.asset, row.currency, row.price]),
    ).toEqual([
      ['chf', 'chf', 1],
      ['chf', 'eur', 100000 / 90000],
      ['chf', 'usd', 110000 / 90000],
      ['eur', 'chf', 0.9],
      ['eur', 'eur', 1],
      ['eur', 'usd', 1.1],
    ]);
    expect(quotes[3].source_time).toEqual(t('2026-12-07T09:59:00Z'));
    const points = await source.query(
      `SELECT "asset", "currency", extract(epoch FROM "time")::int AS "time", "price" FROM "price_point"
       WHERE "asset" <> 'btc' ORDER BY 1, 2, 3`,
    );
    expect(
      points.map((row: { asset: string; currency: string; time: number; price: number }) => [
        row.asset,
        row.currency,
        row.time,
        row.price,
      ]),
    ).toEqual([
      ['chf', 'chf', 1000, 1],
      ['chf', 'chf', 2500, 1],
      ['chf', 'eur', 1000, 100000 / 90000],
      ['chf', 'eur', 2000, 80000 / 90000],
      ['eur', 'chf', 1000, 0.9],
      ['eur', 'chf', 2500, 0.9],
      ['eur', 'eur', 1000, 1],
      ['eur', 'eur', 2000, 1],
    ]);
    const writes = transaction.mock.calls.length;
    expect(writes).toBe(4);
    await job.run();
    expect(transaction.mock.calls.length).toBe(writes);
    transaction.mockRestore();
  });

  it('gives a derived rate the older synced_at of its two BTC quotes, so a stalled sync never looks fresh', async () => {
    await source.query(`DELETE FROM "price_quote"`);
    await source.query(
      `INSERT INTO "price_quote" VALUES ('btc', 'chf', 90000, '2026-12-07T10:00:00Z', '2026-12-07T10:00:05Z'),
       ('btc', 'eur', 100000, '2026-12-07T10:00:00Z', now())`,
    );
    await fiatRateJob(db, 60_000).run();
    const quotes = await source.query(
      `SELECT "asset", "currency", "synced_at" FROM "price_quote" WHERE "asset" <> 'btc' ORDER BY 1, 2`,
    );
    const stale = t('2026-12-07T10:00:05Z');
    expect(quotes.map((row: { asset: string; currency: string }) => [row.asset, row.currency])).toEqual([
      ['chf', 'chf'],
      ['chf', 'eur'],
      ['eur', 'chf'],
      ['eur', 'eur'],
    ]);
    // Every rate that uses the stale BTC/CHF quote keeps its sync time; only EUR in EUR uses the fresh quote alone.
    expect(quotes[0].synced_at).toEqual(stale);
    expect(quotes[1].synced_at).toEqual(stale);
    expect(quotes[2].synced_at).toEqual(stale);
    expect(new Date(quotes[3].synced_at).getTime()).toBeGreaterThan(stale.getTime());
  });

  it('marks a derived rate as simulated while one of its two BTC quotes is', async () => {
    await source.query(`DELETE FROM "price_quote"`);
    await source.query(
      `INSERT INTO "price_quote" VALUES ('btc', 'chf', 90000, '2026-12-07T10:00:00Z', now(), true),
       ('btc', 'eur', 100000, '2026-12-07T10:00:00Z', now(), false)`,
    );
    const job = fiatRateJob(db, 60_000);
    const marks = async () =>
      (
        await source.query(
          `SELECT "asset", "currency", "simulated" FROM "price_quote" WHERE "asset" <> 'btc' ORDER BY 1, 2`,
        )
      ).map((row: { asset: string; currency: string; simulated: boolean }) => [row.asset, row.currency, row.simulated]);
    await job.run();
    expect(await marks()).toEqual([
      ['chf', 'chf', true],
      ['chf', 'eur', true],
      ['eur', 'chf', true],
      ['eur', 'eur', false],
    ]);
    // A real price in the place of the simulated one clears the mark of the rates as well.
    await source.query(`UPDATE "price_quote" SET "simulated" = false WHERE "asset" = 'btc'`);
    await job.run();
    expect((await marks()).map((row: unknown[]) => row[2])).toEqual([false, false, false, false]);
  });

  it('gives a derived series the oldest synced_at of its two BTC series and rewrites it when that time moves', async () => {
    const job = fiatRateJob(db, 60_000);
    await source.query(
      `INSERT INTO "price_point" VALUES
       ('btc', 'chf', '1d', to_timestamp(1000), 90000, '2026-12-07T10:00:05Z'),
       ('btc', 'chf', '1d', to_timestamp(2000), 72000, now()),
       ('btc', 'eur', '1d', to_timestamp(1000), 100000, now()), ('btc', 'eur', '1d', to_timestamp(2000), 80000, now())`,
    );
    const synced = async () =>
      (
        await source.query(
          `SELECT "asset", "currency", min("synced_at") AS "syncedAt" FROM "price_point" WHERE "asset" <> 'btc'
           GROUP BY 1, 2 ORDER BY 1, 2`,
        )
      ).map((row: { asset: string; currency: string; syncedAt: Date }) => [row.asset, row.currency, row.syncedAt]);
    await job.run();
    const stale = t('2026-12-07T10:00:05Z');
    // Every derived series that uses the BTC/CHF series, whose oldest point was synced at the stale time, keeps that
    // time; only EUR in EUR uses the fresh BTC/EUR series alone.
    const before = await synced();
    expect(before.slice(0, 3)).toEqual([
      ['chf', 'chf', stale],
      ['chf', 'eur', stale],
      ['eur', 'chf', stale],
    ]);
    expect(before[3].slice(0, 2)).toEqual(['eur', 'eur']);
    expect(new Date(before[3][2]).getTime()).toBeGreaterThan(stale.getTime());
    // The BTC/CHF series is synced again with the same prices: the derived series follow its new time.
    await source.query(`UPDATE "price_point" SET "synced_at" = '2026-12-07T11:00:00Z' WHERE "asset" = 'btc'`);
    await job.run();
    const fresh = t('2026-12-07T11:00:00Z');
    expect(await synced()).toEqual([
      ['chf', 'chf', fresh],
      ['chf', 'eur', fresh],
      ['eur', 'chf', fresh],
      ['eur', 'eur', fresh],
    ]);
  });

  it('migrates down and up again, leaving the DFX link of the DFX history in place', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'FiatBalance%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(
      await source.query(`SELECT to_regclass('dfx_link')::text AS l, to_regclass('fiat_balance') AS b,
        to_regclass('fiat_sync_state') AS s, to_regclass('fiat_balance_movement') AS m`),
    ).toEqual([{ l: 'dfx_link', b: null, s: null, m: null }]);
    await source.runMigrations();
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "fiat_balance"')).toBe('ok');
  });
});
