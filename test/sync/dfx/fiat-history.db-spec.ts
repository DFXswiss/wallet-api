import { DataSource } from 'typeorm';
import { parseX25519PublicKey, sealCredential } from '../../../src/dfx-history/credential-seal';
import { DfxHistoryStore } from '../../../src/dfx-history/dfx-history.store';
import { CredentialBox } from '../../../src/sync/dfx/credential-box';
import { matchJob } from '../../../src/sync/dfx/dfx-module';
import type { FiatBalancesAnswer, FiatMovement } from '../../../src/sync/dfx/dfx-fiat-parsers';
import { DfxFiatStore, DueFiatAccount } from '../../../src/sync/dfx/dfx-fiat-store';
import { parseDfxHistory } from '../../../src/sync/dfx/dfx-parser';
import { DfxStore, DueLink } from '../../../src/sync/dfx/dfx-store';
import { fiatEntryId } from '../../../src/sync/dfx/history-matcher';
import { HistoryStore } from '../../../src/sync/dfx/history-store';
import { SyncDatabase } from '../../../src/sync/database';
import { pollUntil } from '../../support/poll';
import { freshSchema, syncDatabase } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { testKeys } from './fixtures';

/** A: linked, with fiat movements and DFX rows. B: linked, with movements of its own. C: linked, never matched. */
const A = '00000000-0000-4000-8000-0000000000f1';
const B = '00000000-0000-4000-8000-0000000000f2';
const C = '00000000-0000-4000-8000-0000000000f3';

const CRED = { [A]: `dfxh_${'a'.repeat(43)}`, [B]: `dfxh_${'b'.repeat(43)}`, [C]: `dfxh_${'c'.repeat(43)}` };

/** The Bitcoin address of A and of B: their DFX buys pay out to it. */
const ADDRESSES = {
  [A]: 'bcrt1qfiathistorya000000000000000000000000',
  [B]: 'bcrt1qfiathistoryb000000000000000000000000',
};

const keys = testKeys();
const box = CredentialBox.fromEncoded(keys.privateKey, 'KEY');
const recipient = parseX25519PublicKey(keys.publicKey, 'KEY');

const t = (iso: string) => new Date(iso);

const balances = (): FiatBalancesAnswer => {
  const zero = { available: 0n, reserved: 0n, pending: 0n };
  return { balances: { EUR: zero, CHF: zero }, updated: t('2026-12-07T10:00:00Z') };
};

function mv(id: string, type: FiatMovement['type'], created: string, amount: bigint, fields = {}): FiatMovement {
  return {
    id,
    type,
    currency: 'EUR',
    amount,
    availableDelta: amount,
    reservedDelta: 0n,
    orderId: null,
    transactionUid: null,
    created: t(created),
    ...fields,
  };
}

/** The movements of A: a deposit, a buy from the balance that is the DFX buy B1, and a payout in progress. */
const MOVEMENTS_A = [
  mv('d1', 'DepositCredited', '2026-12-01T10:00:00Z', 20_000n, { transactionUid: 'DEP1' }),
  mv('r1', 'BuyReserved', '2026-12-02T10:00:00Z', 10_000n, { orderId: 'B1' }),
  mv('s1', 'BuySettled', '2026-12-02T11:00:00Z', -10_000n, { orderId: 'B1' }),
  mv('q1', 'PayoutReserved', '2026-12-03T10:00:00Z', 5_000n, { orderId: 'PO1' }),
];

/** The DFX history of A: the buy B1 paid from the fiat balance. */
const DFX_A = {
  transactions: [
    {
      uid: 'B1',
      type: 'Buy',
      state: 'Completed',
      inputAmount: 100,
      inputAsset: 'EUR',
      outputAmount: 0.001,
      outputAsset: 'BTC',
      outputBlockchain: 'Bitcoin',
      targetAccount: ADDRESSES[A],
      date: '2026-12-02T10:00:00.000Z',
    },
  ],
  unassigned: [],
};

const PAYOUT = fiatEntryId('fiat:order:FiatPayout:PO1');
const DEPOSIT = fiatEntryId('fiat:movement:d1');

describe('fiat balance movements in the merged history on the database', () => {
  let source: DataSource;
  let db: SyncDatabase;
  let read: DfxHistoryStore;
  const fiat = () => new DfxFiatStore(db);

  async function account(walletAccountId: string): Promise<DueFiatAccount> {
    const [row] = await source.query(`SELECT "credential", "key_id" FROM "dfx_link" WHERE "wallet_account_id" = $1`, [
      walletAccountId,
    ]);
    return { walletAccountId, credential: row.credential, keyId: row.key_id };
  }

  async function link(walletAccountId: string): Promise<DueLink> {
    const due = await account(walletAccountId);
    return { ...due, failures: 0, updatedAt: new Date() };
  }

  const ids = async (walletAccountId: string) =>
    (await read.page(walletAccountId, null, 100)).entries.map((entry) => entry.id);

  const due = async (walletAccountId: string) =>
    (
      await source.query(`SELECT "due" FROM "wallet_history_state" WHERE "wallet_account_id" = $1`, [walletAccountId])
    ).map((row: { due: boolean }) => row.due);

  beforeAll(async () => {
    source = await freshSchema();
    db = syncDatabase();
    read = new DfxHistoryStore(source);
  });

  afterAll(async () => {
    await db.close();
    await source.destroy();
  });

  beforeEach(async () => {
    await source.query(`TRUNCATE "wallet_account" CASCADE`);
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2), ($3)`, [A, B, C]);
    // A and B each hold an address (a wallet without a descriptor asked for it, and the sync service synced it after)
    for (const [id, address] of Object.entries(ADDRESSES)) {
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ('Bitcoin', $1, $2)`,
        [id, address],
      );
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "status", "synced_at")
         VALUES ('Bitcoin', $1, 'synced', clock_timestamp())
         ON CONFLICT ("blockchain", "address") DO UPDATE SET "synced_at" = clock_timestamp()`,
        [address],
      );
    }
    for (const id of [A, B, C]) {
      await source.query(
        `INSERT INTO "dfx_link" ("wallet_account_id", "state", "credential", "key_id") VALUES ($1, 'active', $2, $3)`,
        [id, sealCredential(CRED[id], id, recipient), box.keyId],
      );
    }
    await new DfxStore(db).saveHistory(await link(A), parseDfxHistory(DFX_A).rows, new Date(Date.now() + 60_000));
    expect(await fiat().save(await account(A), balances(), MOVEMENTS_A, new Date())).toBe(true);
    expect(
      await fiat().save(
        await account(B),
        balances(),
        [mv('bd', 'DepositCredited', '2026-12-01T09:00:00Z', 7_700n)],
        new Date(),
      ),
    ).toBe(true);
  });

  it('shows the movements as entries and keeps a DFX buy as one entry with its movements', async () => {
    const history = new HistoryStore(db, { fiatBalances: true });
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await ids(A)).toEqual([PAYOUT, 'd-B1', DEPOSIT]);

    const payout = await read.entry(A, PAYOUT);
    expect(payout).toMatchObject({
      kind: 'payout',
      state: 'processing',
      legs: [],
      fiatLegs: [{ currency: 'EUR', amount: '50.00', direction: 'out' }],
      dfxReference: 'PO1',
      paymentMethod: 'bank',
      dfx: null,
      times: { created: '2026-12-03T10:00:00.000Z', updated: '2026-12-03T10:00:00.000Z', completed: null },
      fiatMovements: [
        {
          id: 'q1',
          type: 'PayoutReserved',
          currency: 'EUR',
          amount: '50.00',
          direction: 'out',
          time: '2026-12-03T10:00:00.000Z',
        },
      ],
    });
    // the buy from the balance is the DFX buy: one entry, its amount once, its movements in the detail
    const buy = await read.entry(A, 'd-B1');
    expect(buy?.fiatLegs).toEqual([{ currency: 'EUR', amount: '100', direction: 'out' }]);
    expect(buy?.fiatMovements?.map((movement) => movement.id)).toEqual(['r1', 's1']);
    expect(await ids(A)).not.toContain(fiatEntryId('fiat:order:FiatBuy:B1'));
    // B's own movement, never A's
    expect(await ids(B)).toEqual([fiatEntryId('fiat:movement:bd')]);
    expect((await read.entry(B, fiatEntryId('fiat:movement:bd')))?.fiatLegs).toEqual([
      { currency: 'EUR', amount: '77.00', direction: 'in' },
    ]);
    expect(await read.entry(B, PAYOUT)).toBeUndefined();

    // a pending payout is updated once DFX sent it
    await fiat().save(
      await account(A),
      balances(),
      [mv('q2', 'PayoutSent', '2026-12-03T12:00:00Z', -5_000n, { orderId: 'PO1' })],
      new Date(),
    );
    expect(await history.dueAccounts(10)).toEqual([A]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await read.entry(A, PAYOUT)).toMatchObject({
      state: 'completed',
      times: { completed: '2026-12-03T12:00:00.000Z' },
    });
  });

  it('keeps a whole order in its DFX entry when only its settlement or its release names the uid', async () => {
    const buy = (uid: string, date: string) => ({
      uid,
      type: 'Buy',
      state: 'Completed',
      inputAmount: 30,
      inputAsset: 'EUR',
      outputAmount: 0.0003,
      outputAsset: 'BTC',
      outputBlockchain: 'Bitcoin',
      targetAccount: ADDRESSES[B],
      date,
    });
    const answer = {
      transactions: [buy('B2', '2026-12-04T10:00:00.000Z'), buy('B3', '2026-12-05T10:00:00.000Z')],
      unassigned: [],
    };
    await new DfxStore(db).saveHistory(await link(B), parseDfxHistory(answer).rows, new Date(Date.now() + 60_000));
    await fiat().save(
      await account(B),
      balances(),
      [
        // o5: only the settlement names B2
        mv('r5', 'BuyReserved', '2026-12-04T10:00:00Z', 5_000n, { orderId: 'o5' }),
        mv('s5', 'BuySettled', '2026-12-04T11:00:00Z', -3_000n, { orderId: 'o5', transactionUid: 'B2' }),
        mv('x5', 'BuyReservationReleased', '2026-12-04T12:00:00Z', 2_000n, { orderId: 'o5' }),
        // o6: only the release names B3
        mv('r6', 'BuyReserved', '2026-12-05T10:00:00Z', 4_000n, { orderId: 'o6' }),
        mv('s6', 'BuySettled', '2026-12-05T11:00:00Z', -3_000n, { orderId: 'o6' }),
        mv('x6', 'BuyReservationReleased', '2026-12-05T12:00:00Z', 1_000n, { orderId: 'o6', transactionUid: 'B3' }),
      ],
      new Date(),
    );
    await matchJob(new HistoryStore(db, { fiatBalances: true }), new MemoryLogger(), jest.fn()).run();
    expect(await ids(B)).toEqual(['d-B3', 'd-B2', fiatEntryId('fiat:movement:bd')]);
    expect((await read.entry(B, 'd-B2'))?.fiatMovements?.map((movement) => movement.id)).toEqual(['r5', 's5', 'x5']);
    expect((await read.entry(B, 'd-B3'))?.fiatMovements?.map((movement) => movement.id)).toEqual(['r6', 's6', 'x6']);
    expect((await read.entry(B, 'd-B2'))?.fiatLegs).toEqual([{ currency: 'EUR', amount: '30', direction: 'out' }]);
  });

  it('builds the history as before while the fiat balances are off', async () => {
    await matchJob(new HistoryStore(db), new MemoryLogger(), jest.fn()).run();
    expect(await ids(A)).toEqual(['d-B1']);
    expect(await read.entry(A, 'd-B1')).not.toHaveProperty('fiatMovements');
    expect(await ids(B)).toEqual([]);
  });

  it('marks the history due only when a movement is new or changed, also for an account never matched', async () => {
    const history = new HistoryStore(db, { fiatBalances: true });
    // C was never matched and has no state row: a store creates it as due
    expect(await due(C)).toEqual([]);
    await fiat().save(
      await account(C),
      balances(),
      [mv('cd', 'DepositCredited', '2026-12-01T09:00:00Z', 100n)],
      new Date(),
    );
    expect(await due(C)).toEqual([true]);
    expect(await history.dueAccounts(10)).toContain(C);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await ids(C)).toEqual([fiatEntryId('fiat:movement:cd')]);
    expect(await history.dueAccounts(10)).toEqual([]);
    expect(await due(A)).toEqual([false]);

    // read again unchanged (every run reads an hour again): nothing to match
    expect(await fiat().save(await account(A), balances(), MOVEMENTS_A, new Date())).toBe(true);
    expect(await due(A)).toEqual([false]);
    // a movement that changed in what the history shows makes it due
    const changed = MOVEMENTS_A.map((movement) =>
      movement.id === 'd1' ? { ...movement, transactionUid: 'DEP2' } : movement,
    );
    await fiat().save(await account(A), balances(), changed, new Date());
    expect(await due(A)).toEqual([true]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await read.entry(A, DEPOSIT))?.dfxReference).toBe('DEP2');
    // a sync without movements changes nothing of the history
    expect(await fiat().save(await account(A), balances(), [], new Date())).toBe(true);
    expect(await due(A)).toEqual([false]);
  });

  it('lets a fiat store during a match wait for it, so the account is matched again', async () => {
    const history = new HistoryStore(db, { fiatBalances: true });
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    let stored: Promise<boolean> | undefined;
    const sent = mv('q2', 'PayoutSent', '2026-12-03T12:00:00Z', -5_000n, { orderId: 'PO1' });
    const dueA = await account(A);
    await history.rematch(A, (_chain, _dfx, movements) => {
      // the store waits for the match's lock of the link, then marks the account due
      stored = fiat().save(dueA, balances(), [sent], new Date());
      expect(movements.map((movement) => movement.id)).toEqual(['d1', 'r1', 's1', 'q1']);
      return { entries: [], fingerprint: 'during' };
    });
    expect(await stored).toBe(true);
    expect(await history.dueAccounts(10)).toEqual([A]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect((await read.entry(A, PAYOUT))?.state).toBe('completed');
  });

  it('keeps an account due whose first fiat store comes during its first match', async () => {
    const history = new HistoryStore(db, { fiatBalances: true });
    // C has no state row; an open write of that row holds the match after its snapshot, before it stores
    const holder = source.createQueryRunner();
    await holder.startTransaction();
    await holder.query(
      `INSERT INTO "wallet_history_state" ("wallet_account_id", "matched_at", "fingerprint")
       VALUES ($1, now(), 'held')`,
      [C],
    );
    let seen = -1;
    const match = history.rematch(C, (_chain, _dfx, movements) => {
      seen = movements.length;
      return { entries: [], fingerprint: 'stale' };
    });
    try {
      // The match waits for the open write, so it has read its snapshot. No deadline of its own; it ends with the test,
      // and the finally below rolls the open write back (test/support/poll.ts).
      const [{ pid }] = await holder.query(`SELECT pg_backend_pid() AS "pid"`);
      await pollUntil(async () => {
        const [{ n }] = await source.query(
          `SELECT count(*)::int AS "n" FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids("pid"))`,
          [pid],
        );
        return n > 0;
      });
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
    }
    // the store of C's first movement, after the match's snapshot: it waits for the match's lock of the link
    const stored = fiat().save(
      await account(C),
      balances(),
      [mv('cd', 'DepositCredited', '2026-12-01T09:00:00Z', 100n)],
      new Date(),
    );
    // whichever of the two writes the state row first, the match's result does not stay
    expect(['stored', '40001']).toContain(
      await match.then(
        () => 'stored',
        (error) => error.code,
      ),
    );
    expect(await stored).toBe(true);
    expect(seen).toBe(0);
    expect(await due(C)).toEqual([true]);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await ids(C)).toEqual([fiatEntryId('fiat:movement:cd')]);
  });

  it('removes the entries of the fiat balance when the link is no longer active or has ended', async () => {
    const history = new HistoryStore(db, { fiatBalances: true });
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await ids(A)).toContain(PAYOUT);
    // an unlink in progress: the rows are still there, but the link is not active
    await source.query(
      `UPDATE "dfx_link" SET "state" = 'revoking', "updated_at" = now() WHERE "wallet_account_id" = $1`,
      [A],
    );
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await ids(A)).toEqual([]);
    // an ended link deletes them
    await source.query(`UPDATE "dfx_link" SET "state" = 'active' WHERE "wallet_account_id" = $1`, [A]);
    expect(await new DfxStore(db).end(await link(A), 'active', 'refused', 'credential-refused')).toBe(true);
    await matchJob(history, new MemoryLogger(), jest.fn()).run();
    expect(await ids(A)).toEqual([]);
    expect(await ids(B)).toEqual([fiatEntryId('fiat:movement:bd')]);
  });

  it('migrates down, removing the payouts and marking their accounts due, and up again', async () => {
    await matchJob(new HistoryStore(db, { fiatBalances: true }), new MemoryLogger(), jest.fn()).run();
    expect(await due(A)).toEqual([false]);
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'HistoryPayoutKind%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(await ids(A)).toEqual(['d-B1', DEPOSIT]);
    expect(await due(A)).toEqual([true]);
    expect(await due(B)).toEqual([false]);
    await expect(
      source.query(
        `INSERT INTO "wallet_history_entry" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail")
         VALUES ($1, 'f-x', 'payout', 'completed', now(), '{}', '{}')`,
        [B],
      ),
    ).rejects.toThrow('wallet_history_entry_kind_check');
    await source.runMigrations();
    await matchJob(new HistoryStore(db, { fiatBalances: true }), new MemoryLogger(), jest.fn()).run();
    // the DFX row lost its address with the migration DfxTransactionAddress going down and up: it is left out (and its
    // movements with it) until the next sync of the link stores the address again
    expect(await ids(A)).toEqual([PAYOUT, DEPOSIT]);
    await new DfxStore(db).saveHistory(await link(A), parseDfxHistory(DFX_A).rows, new Date(Date.now() + 60_000));
    await matchJob(new HistoryStore(db, { fiatBalances: true }), new MemoryLogger(), jest.fn()).run();
    expect(await ids(A)).toEqual([PAYOUT, 'd-B1', DEPOSIT]);
  });
});
