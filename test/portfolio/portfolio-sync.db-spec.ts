import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { PORTFOLIO_STALE_AFTER_MS } from '../../src/portfolio/portfolio-model';
import { BitcoinStore } from '../../src/sync/bitcoin/bitcoin-store';
import { toCents } from '../../src/fiat/fiat-model';
import { FIAT_RATES_JOB, fiatRateJob } from '../../src/sync/dfx/dfx-fiat-jobs';
import type { FiatMovement } from '../../src/sync/dfx/dfx-fiat-parsers';
import { DfxFiatStore } from '../../src/sync/dfx/dfx-fiat-store';
import { SyncDatabase } from '../../src/sync/database';
import { SyncMetrics } from '../../src/sync/metrics';
import { bitcoinHoldings } from '../../src/sync/portfolio/bitcoin-portfolio-source';
import {
  FIAT_RATES_INTERVAL_MS,
  PORTFOLIO_BATCH,
  PORTFOLIO_JOB,
  PORTFOLIO_MAX_INTERVAL_SECONDS,
  portfolioJob,
  portfolioJobs,
  portfolioModule,
  readPortfolioSyncConfig,
} from '../../src/sync/portfolio/portfolio.module';
import type { SyncContext } from '../../src/sync/sync-app';
import { withSwitches, withSwitchesAsync } from '../environment-switches.fixtures';
import { fixtureAccountKeySql } from '../sync/support/chain-fixtures';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';
import { ultraAccountKey, ultraAddress, ultraDescriptor } from '../ultra.fixtures';

const A = '00000000-0000-4000-8000-0000000000f1';
const B = '00000000-0000-4000-8000-0000000000f2';
const DAY = 24 * 60 * 60;
// Unix seconds of the job's clock; the stored rows use the database clock only where the sync service does.
const NOW = 1_800_000_123;
const CHAIN = 'BitcoinRegtest';
// The blockchains of `SYNC_BITCOIN_BLOCKCHAINS` the job values, unless a test names others.
const SYNCED = ['Bitcoin', 'BitcoinTestnet4', CHAIN];

const at = (seconds: number) => new Date(seconds * 1000);

/** Runs `sql` as `role` in a transaction that is rolled back; answers the error message or 'ok'. */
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

describe('portfolio job (sync service)', () => {
  let source: DataSource;
  let db: SyncDatabase;
  let log: MemoryLogger;
  let triggered: number;

  beforeAll(async () => {
    source = await freshSchema();
    db = syncDatabase();
  }, 60_000);

  afterAll(async () => {
    await db.close();
    await source.destroy();
  });

  beforeEach(async () => {
    await source.query(
      'TRUNCATE "portfolio_account", "btc_address_owner", "btc_address_request", "btc_address_transaction", ' +
        '"btc_watched_address", "btc_wallet_descriptor", "btc_chain_tip", "price_quote", "price_point", ' +
        '"wallet_account" CASCADE',
    );
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [A, B]);
    log = new MemoryLogger();
    triggered = 0;
    // Confirmed by the sync service ahead of the job's clock, so the tip stays current for every run below that is
    // less than a minute after it.
    await tip(CHAIN, 200, 200, NOW + 1000);
    await prices(50_000);
  });

  const countTrigger = () => {
    triggered += 1;
  };

  /** One run of the job with its clock at `now` (Unix seconds). */
  async function run(now = NOW, batch = PORTFOLIO_BATCH, database: SyncDatabase = db, blockchains = SYNCED) {
    const clock = () => now * 1000;
    const config = { intervalMs: 30_000, batch, blockchains };
    const job = portfolioJob(database, config, countTrigger, log, bitcoinHoldings, clock);
    await job.run();
  }

  const tip = (blockchain: string, height: number, nodeHeight: number | null, syncedAt: number) =>
    source.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ($1, $2, $3, $4, to_timestamp($5))
       ON CONFLICT ("blockchain") DO UPDATE SET "height" = EXCLUDED."height", "node_height" = EXCLUDED."node_height",
         "synced_at" = EXCLUDED."synced_at"`,
      [blockchain, height, 'ab'.repeat(32), nodeHeight, syncedAt],
    );

  /** A current price and one series point per currency and period, all of `price`, written now. */
  async function prices(price: number) {
    await source.query(`DELETE FROM "price_quote"; DELETE FROM "price_point"`);
    for (const currency of ['chf', 'eur', 'usd']) {
      await source.query(`INSERT INTO "price_quote" VALUES ('btc', $1, $2, now(), now())`, [currency, price]);
      for (const period of ['1d', '1w', '1m', '1y', 'all']) {
        await source.query(
          `INSERT INTO "price_point" VALUES ('btc', $1, $2, to_timestamp($3), $4, now()),
             ('btc', $1, $2, to_timestamp($5), $4, now())`,
          [currency, period, NOW - 400 * DAY, price, NOW - 400 * DAY + 1],
        );
      }
    }
  }

  /** A descriptor of the account, scanned to its gap limit unless `scanned` is false; answers its id. */
  async function descriptor(account: string, scanned = true, blockchain = CHAIN): Promise<string> {
    const text = `wpkh(${account}-${blockchain}-${Math.random()})`;
    const [row] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key", "scanned_at")
       VALUES ($1, $2, $3, ${fixtureAccountKeySql('$3')}, ${scanned ? 'now()' : 'NULL'}) RETURNING "id"`,
      [blockchain, account, text],
    );
    return row.id;
  }

  /** A watched address, derived from `descriptorId` or not, synced (unless `status` says otherwise) now. */
  const watched = (
    address: string,
    descriptorId: string | null,
    confirmed: number,
    unconfirmed = 0,
    status = 'synced',
    blockchain = CHAIN,
  ) =>
    source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
         "status", "synced_at", "confirmed_balance", "unconfirmed_balance")
       VALUES ($1, $2, $3, CASE WHEN $3::uuid IS NULL THEN NULL ELSE 0 END,
         CASE WHEN $3::uuid IS NULL THEN NULL ELSE (SELECT count(*) FROM "btc_watched_address") END,
         $4, now(), $5, $6)
       ON CONFLICT ("blockchain", "address") DO UPDATE SET "status" = EXCLUDED."status", "synced_at" = now(),
         "confirmed_balance" = EXCLUDED."confirmed_balance", "unconfirmed_balance" = EXCLUDED."unconfirmed_balance"`,
      [blockchain, address, descriptorId, status, confirmed, unconfirmed],
    );

  /** A request of the account, first made `hoursAgo` hours ago (before the address's last sync, so it is visible). */
  const request = (account: string, address: string, hoursAgo = 1, blockchain = CHAIN) =>
    source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
       VALUES ($1, $2, $3, now() - make_interval(hours => $4::int))`,
      [blockchain, account, address, hoursAgo],
    );

  /** A confirmed transaction of the address at `time` (null: the block time is not known yet) in block `height`. */
  const moved = (address: string, txid: string, received: number, sent: number, time: number | null, height = 150) =>
    source.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
         "block_time")
       VALUES ($1, $2, $3, $4, $5, $7, $6)`,
      [CHAIN, address, txid, received, sent, time === null ? null : at(time), height],
    );

  const holdings = (account: string) =>
    source.query(
      `SELECT "asset_id", "source", "state", "balance"::text AS "balance", "test_value", "value_chf"
       FROM "portfolio_holding" WHERE "wallet_account_id" = $1 ORDER BY "asset_id"`,
      [account],
    );

  async function account(id: string) {
    const [row] = await source.query(
      `SELECT "total_chf", "total_eur", "total_usd", extract(epoch FROM "checked_at")::bigint AS "checked",
         extract(epoch FROM "computed_at")::bigint AS "computed", extract(epoch FROM "synced_at")::bigint AS "synced",
         "wallets_key"
       FROM "portfolio_account" WHERE "wallet_account_id" = $1`,
      [id],
    );
    return row;
  }

  /** The stored points of the holding and period with their row version (`xmin`), oldest first. */
  const points = (id: string, period: string, assetId = `${CHAIN}:BTC`) =>
    source.query(
      `SELECT extract(epoch FROM "time")::bigint AS "time", "balance"::text AS "balance", "value_chf",
         xmin::text AS "version"
       FROM "portfolio_point" WHERE "wallet_account_id" = $1 AND "asset_id" = $2 AND "resolution" = $3 ORDER BY "time"`,
      [id, assetId, period],
    );

  const totals = (id: string, period: string) =>
    source.query(
      `SELECT extract(epoch FROM "time")::bigint AS "time", "value_chf", xmin::text AS "version"
       FROM "portfolio_total_point" WHERE "wallet_account_id" = $1 AND "resolution" = $2 ORDER BY "time"`,
      [id, period],
    );

  it('computes the holdings, the totals, and the series of every period of an account', async () => {
    const id = await descriptor(A);
    await watched('a1', id, 150_000_000, 10_000_000);
    await watched('a2', id, 0);
    await moved('a1', 'tx1', 200_000_000, 0, NOW - 3 * DAY);
    await moved('a1', 'tx2', 0, 50_000_000, NOW - DAY / 2);
    await moved('a2', 'tx2', 0, 0, NOW - DAY / 2);

    await run();

    expect(await holdings(A)).toEqual([
      {
        asset_id: 'BitcoinRegtest:BTC',
        source: 'chain',
        state: 'synced',
        balance: '160000000',
        test_value: true,
        value_chf: 80_000,
      },
    ]);
    expect(await account(A)).toMatchObject({
      total_chf: 80_000,
      total_eur: 80_000,
      total_usd: 80_000,
      checked: String(NOW),
      computed: String(NOW),
      synced: String(NOW),
    });
    const week = await points(A, '1w');
    expect(week).toHaveLength(85);
    expect(week[0]).toMatchObject({ balance: '0', value_chf: 0 });
    expect(week[week.length - 2]).toMatchObject({ balance: '150000000', value_chf: 75_000 });
    expect(week[week.length - 1]).toMatchObject({ time: String(NOW), balance: '160000000', value_chf: 80_000 });
    const total = await totals(A, '1w');
    expect(total.map((row: { value_chf: number }) => row.value_chf)).toEqual(
      week.map((row: { value_chf: number }) => row.value_chf),
    );
    for (const [period, count] of [
      ['1d', 97],
      ['1m', 91],
      ['1y', 92],
    ] as const) {
      expect((await points(A, period)).length).toBeGreaterThanOrEqual(count - 1);
      expect((await points(A, period)).length).toBeLessThanOrEqual(count + 1);
    }
    expect((await points(A, 'all')).length).toBeGreaterThan(1);
    // The other account has no wallet and no portfolio.
    expect(await account(B)).toBeUndefined();
  });

  it('marks an unchanged account as checked and rewrites none of its points', async () => {
    const id = await descriptor(A);
    await watched('a1', id, 100_000_000);
    await moved('a1', 'tx1', 100_000_000, 0, NOW - 2 * DAY);
    await run();
    const before = await points(A, '1w');
    await run(NOW + 60);
    expect(await points(A, '1w')).toEqual(before);
    expect(await account(A)).toMatchObject({ checked: String(NOW + 60), computed: String(NOW) });
  });

  it('recomputes from the first changed point when a late transaction arrives', async () => {
    const id = await descriptor(A);
    await watched('a1', id, 100_000_000);
    await moved('a1', 'tx1', 100_000_000, 0, NOW - 6 * DAY);
    await run();
    const before = await points(A, '1w');

    // A transaction of 3 days ago that the sync service learns of only now (its address syncs again).
    const late = NOW - 3 * DAY;
    await moved('a1', 'tx-late', 20_000_000, 0, late);
    await watched('a1', id, 120_000_000);
    await run(NOW + 60);
    const after = await points(A, '1w');
    const unchanged = (row: { time: string }) => Number(row.time) < late;
    // Every point before the transaction is the same row as before; every one after it was written again.
    expect(after.filter(unchanged)).toEqual(before.filter(unchanged));
    const changed = after.filter((row: { time: string }) => !unchanged(row));
    expect(changed.every((row: { balance: string }) => row.balance === '120000000')).toBe(true);
  });

  it('keeps the stored portfolio, stale, while a reorg re-syncs an address, then rewrites it from the fork on', async () => {
    const id = await descriptor(A);
    await watched('a1', id, 120_000_000);
    await moved('a1', 'tx1', 100_000_000, 0, NOW - 6 * DAY, 100);
    const fork = NOW - 3 * DAY;
    await moved('a1', 'tx2', 20_000_000, 0, fork, 160);
    await run();
    const before = { week: await points(A, '1w'), total: await totals(A, '1w'), account: await account(A) };
    expect(before.week.at(-1)).toMatchObject({ balance: '120000000', value_chf: 60_000 });

    // The chain sync rolls back above height 150: tx2 is back in the mempool, a1 is pending until it is read again.
    expect(await new BitcoinStore(db, CHAIN).rollback(150)).toBe(1);
    const [address] = await source.query(`SELECT "status" FROM "btc_watched_address" WHERE "address" = 'a1'`);
    expect(address.status).toBe('pending');
    await run(NOW + 60);
    // No 0, no null, nothing deleted: the stored values and every point stay as they were, marked stale.
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ state: 'stale', balance: '120000000', value_chf: 60_000 }),
    ]);
    expect(await points(A, '1w')).toEqual(before.week);
    expect(await totals(A, '1w')).toEqual(before.total);
    expect(await account(A)).toMatchObject({ ...before.account, checked: String(NOW + 60) });

    // An address in error (quarantine), and a descriptor scanned again after its gap grew, are the same: still stale,
    // still the stored points.
    await source.query(`UPDATE "btc_watched_address" SET "status" = 'error' WHERE "address" = 'a1'`);
    await source.query(`UPDATE "btc_wallet_descriptor" SET "scanned_at" = NULL`);
    await run(NOW + 90);
    expect((await holdings(A))[0]).toMatchObject({ state: 'stale', balance: '120000000' });
    expect(await points(A, '1w')).toEqual(before.week);
    await source.query(`UPDATE "btc_wallet_descriptor" SET "scanned_at" = now()`);

    // Read again: tx2 is in the new chain one day later. The points before the fork are the same rows (same xmin);
    // those from the fork on are written again.
    await source.query(
      `UPDATE "btc_address_transaction" SET "block_height" = 151, "block_time" = $1 WHERE "txid" = 'tx2'`,
      [at(NOW - 2 * DAY)],
    );
    await watched('a1', id, 120_000_000);
    await run(NOW + 120);
    expect((await holdings(A))[0]).toMatchObject({ state: 'synced', balance: '120000000' });
    const after = await points(A, '1w');
    const beforeFork = (row: { time: string }) => Number(row.time) < fork;
    expect(after.filter(beforeFork)).toEqual(before.week.filter(beforeFork));
    expect(after.filter(beforeFork).length).toBeGreaterThan(0);
    const fromFork = after.filter((row: { time: string }) => !beforeFork(row));
    const balanceAt = (row: { time: string }) => (Number(row.time) < NOW - 2 * DAY ? '100000000' : '120000000');
    expect(fromFork.every((row: { time: string; balance: string }) => row.balance === balanceAt(row))).toBe(true);
    const rewritten = fromFork.filter((row: { time: string }) => Number(row.time) < NOW - 2 * DAY);
    expect(rewritten.length).toBeGreaterThan(0);
  });

  it('marks every holding of the account stale while one of them re-syncs, also one on another blockchain', async () => {
    const OTHER = 'BitcoinTestnet4';
    await tip(OTHER, 300, 300, NOW + 1000);
    const id = await descriptor(A);
    await watched('a1', id, 100_000_000);
    await moved('a1', 'tx1', 100_000_000, 0, NOW - 2 * DAY, 160);
    const other = await descriptor(A, true, OTHER);
    await watched('t1', other, 7_000, 0, 'synced', OTHER);
    await run();
    expect((await holdings(A)).map((row: { state: string }) => row.state)).toEqual(['synced', 'synced']);

    // A reorg on the regtest chain re-syncs a1; meanwhile t1 on the other blockchain receives coins. The account is
    // not computed again until a1 is synced, so neither holding is answered as current.
    expect(await new BitcoinStore(db, CHAIN).rollback(150)).toBe(1);
    await watched('t1', other, 9_000, 0, 'synced', OTHER);
    await run(NOW + 60);
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ asset_id: `${CHAIN}:BTC`, state: 'stale', balance: '100000000' }),
      expect.objectContaining({ asset_id: `${OTHER}:BTC`, state: 'stale', balance: '7000' }),
    ]);

    // Once a1 is synced again, both are computed again and current.
    await source.query(
      `UPDATE "btc_address_transaction" SET "block_height" = 151, "block_time" = $1 WHERE "txid" = 'tx1'`,
      [at(NOW - 2 * DAY)],
    );
    await watched('a1', id, 100_000_000);
    await run(NOW + 120);
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ asset_id: `${CHAIN}:BTC`, state: 'synced', balance: '100000000' }),
      expect.objectContaining({ asset_id: `${OTHER}:BTC`, state: 'synced', balance: '9000' }),
    ]);
  });

  it('keeps a holding in its initial synchronization syncing while another holding re-syncs', async () => {
    const OTHER = 'BitcoinTestnet4';
    await tip(OTHER, 300, 300, NOW + 1000);
    const id = await descriptor(A);
    await watched('a1', id, 100_000_000);
    await moved('a1', 'tx1', 100_000_000, 0, NOW - 2 * DAY, 160);
    await descriptor(A, false, OTHER);
    await run();
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ asset_id: `${CHAIN}:BTC`, state: 'synced' }),
      expect.objectContaining({ asset_id: `${OTHER}:BTC`, state: 'syncing', balance: null }),
    ]);

    // a1 re-syncs: the computed holding turns stale, the one never computed stays syncing with no balance, and the
    // run completes (it would break the constraint that a stale holding has a balance).
    expect(await new BitcoinStore(db, CHAIN).rollback(150)).toBe(1);
    await run(NOW + 60);
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ asset_id: `${CHAIN}:BTC`, state: 'stale', balance: '100000000', value_chf: 50_000 }),
      expect.objectContaining({ asset_id: `${OTHER}:BTC`, state: 'syncing', balance: null, value_chf: null }),
    ]);
    expect(await account(A)).toMatchObject({ checked: String(NOW + 60), total_chf: null });
  });

  it('revalues only the current values when the current price alone changes', async () => {
    const id = await descriptor(A);
    await watched('a1', id, 100_000_000);
    await moved('a1', 'tx1', 100_000_000, 0, NOW - 2 * DAY);
    // One job across the runs, as in the sync service: it remembers the prices it revalued with.
    let clock = NOW;
    const job = portfolioJob(
      db,
      { intervalMs: 30_000, batch: PORTFOLIO_BATCH, blockchains: SYNCED },
      countTrigger,
      log,
      bitcoinHoldings,
      () => clock * 1000,
    );
    const runAt = async (now: number) => {
      clock = now;
      await job.run();
    };
    await runAt(NOW);
    const snapshot = async () => ({
      week: await points(A, '1w'),
      all: await points(A, 'all'),
      total: await totals(A, '1w'),
      account: await account(A),
    });
    const before = await snapshot();

    // The price job writes the same price again: nothing is computed or written, the account is only checked.
    await source.query(`UPDATE "price_quote" SET "synced_at" = now() + interval '30 seconds'`);
    await runAt(NOW + 30);
    expect(await snapshot()).toEqual({ ...before, account: { ...before.account, checked: String(NOW + 30) } });

    // Prices of an asset no holding uses make no account due either, neither a current one nor a new series.
    await source.query(`INSERT INTO "price_quote" VALUES ('ETH', 'chf', 3000, now(), now())`);
    await source.query(
      `INSERT INTO "price_point" VALUES ('ETH', 'chf', '1w', to_timestamp($1), 2900, now()),
         ('ETH', 'chf', '1w', to_timestamp($2), 3000, now())`,
      [NOW - 5 * DAY, NOW],
    );
    await runAt(NOW + 45);
    expect(await snapshot()).toEqual({ ...before, account: { ...before.account, checked: String(NOW + 45) } });

    // A new current price: the holding, the totals, and the current points move; no other point is written.
    await source.query(`UPDATE "price_quote" SET "price" = 61234.5678, "synced_at" = now() + interval '60 seconds'`);
    await runAt(NOW + 60);
    const after = await snapshot();
    expect((await holdings(A))[0].value_chf).toBe(61_234.57);
    expect(after.account).toMatchObject({
      total_chf: 61_234.57,
      total_eur: 61_234.57,
      total_usd: 61_234.57,
      computed: String(NOW),
      checked: String(NOW + 60),
    });
    for (const key of ['week', 'all', 'total'] as const) {
      const rows = after[key] as { time: string; value_chf: number; version: string }[];
      expect(rows.slice(0, -1)).toEqual(before[key].slice(0, -1));
      expect(rows.at(-1)).toMatchObject({ time: String(NOW), value_chf: 61_234.57 });
      expect(rows.at(-1)?.version).not.toBe(before[key].at(-1).version);
    }

    // A full computation at the next step gives the same current values: the SQL rounds as the job does.
    await runAt(NOW + 900);
    expect(await account(A)).toMatchObject({ total_chf: 61_234.57, computed: String(NOW + 900) });
  });

  it('revalues the points when the prices change, and moves the grid with the time', async () => {
    const id = await descriptor(A);
    await watched('a1', id, 100_000_000);
    await moved('a1', 'tx1', 100_000_000, 0, NOW - 2 * DAY);
    await run();
    await prices(60_000);
    await run(NOW + 60);
    expect((await account(A)).total_chf).toBe(60_000);
    const values = (await points(A, '1w')).map((row: { value_chf: number }) => row.value_chf);
    expect(values.every((value: number) => value === 0 || value === 60_000)).toBe(true);

    // A day later the old points of the day fall out of the period and new ones come in.
    const first = (await points(A, '1d'))[0].time;
    await run(NOW + DAY);
    const day = await points(A, '1d');
    expect(Number(day[0].time)).toBeGreaterThan(Number(first));
    expect(day[day.length - 1].time).toBe(String(NOW + DAY));
    expect((await totals(A, '1d'))[0].time).toBe(day[0].time);
  });

  it('never stores a wallet that syncs as 0: unscanned descriptor, unsynced address, request not synced yet', async () => {
    const id = await descriptor(A, false);
    await watched('a1', id, 100_000_000);
    await run();
    expect(await holdings(A)).toEqual([expect.objectContaining({ state: 'syncing', balance: null, value_chf: null })]);
    expect(await account(A)).toMatchObject({ total_chf: null, total_eur: null, total_usd: null });
    expect(await points(A, '1w')).toEqual([]);
    expect((await totals(A, '1w')).every((row: { value_chf: number | null }) => row.value_chf === null)).toBe(true);

    // Scanned, but one address is still pending.
    await source.query(`UPDATE "btc_wallet_descriptor" SET "scanned_at" = now()`);
    await watched('a2', id, 0, 0, 'pending');
    await run(NOW + 60);
    expect((await holdings(A))[0].state).toBe('syncing');

    // Synced; then a requested address whose first request is after its last sync.
    await watched('a2', id, 0);
    await run(NOW + 120);
    expect((await holdings(A))[0]).toMatchObject({ state: 'synced', balance: '100000000' });
    await watched('r1', null, 5_000);
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
       VALUES ($1, $2, 'r1', now() + interval '1 minute')`,
      [CHAIN, A],
    );
    await run(NOW + 180);
    expect((await holdings(A))[0]).toMatchObject({ state: 'syncing', balance: null });
    // Once the address is synced after the request, it counts with the descriptor's addresses.
    await source.query(
      `UPDATE "btc_watched_address" SET "synced_at" = now() + interval '2 minutes' WHERE "address" = 'r1'`,
    );
    await run(NOW + 240);
    expect((await holdings(A))[0]).toMatchObject({ state: 'synced', balance: '100005000' });
  });

  it('counts the watched addresses of the account, each once, but no address another account owns', async () => {
    const id = await descriptor(A);
    await watched('a1', id, 100);
    await watched('a2', id, 200);
    await watched('w1', null, 1_000);
    // A watched address that is also an address of the descriptor counts once.
    await request(A, 'w1');
    await request(A, 'a1');
    // Another account owns a2 (it submitted a signed spend of it): not an address of this descriptor.
    await source.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, 'a2', $2)`,
      [CHAIN, B],
    );
    // B's own request of w1 is B's; A's portfolio does not read B's rows.
    await request(B, 'w1');
    await run();
    expect((await holdings(A))[0].balance).toBe('1100');
    expect((await holdings(B))[0].balance).toBe('1000');
  });

  it('counts the addresses of a DFX Ultra account like those of every other descriptor', async () => {
    const single = await descriptor(A);
    await watched('a1', single, 100);
    // An Ultra account of A, stored as `POST /v1/wallet/ultra/:blockchain/descriptor` stores it, with one address.
    const [ultra] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key", "scanned_at")
       VALUES ($1, $2, $3, $4, NULL) RETURNING "id"`,
      [CHAIN, A, ultraDescriptor(), ultraAccountKey(ultraDescriptor())],
    );
    await watched(ultraAddress(0, 0).address, ultra.id, 2_000, 30);
    // Not scanned to its gap limit yet: the holding syncs, never a balance without the Ultra addresses.
    await run();
    expect((await holdings(A))[0]).toMatchObject({ state: 'syncing', balance: null });
    await source.query(`UPDATE "btc_wallet_descriptor" SET "scanned_at" = now() WHERE "id" = $1`, [ultra.id]);
    await run(NOW + 60);
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ asset_id: `${CHAIN}:BTC`, state: 'synced', balance: '2130' }),
    ]);
  });

  it('marks a holding stale while the chain data is behind, and values it all the same', async () => {
    const id = await descriptor(A);
    await watched('a1', id, 100_000_000);
    await tip(CHAIN, 200, 205, NOW - 5);
    await run();
    expect((await holdings(A))[0]).toMatchObject({ state: 'stale', value_chf: 50_000 });
    // Computed now, but current only up to the last confirmation of the tip that is behind.
    expect(await account(A)).toMatchObject({ computed: String(NOW), synced: String(NOW - 5) });

    await tip(CHAIN, 200, null, NOW - 5);
    await run(NOW + 60);
    expect((await holdings(A))[0].state).toBe('stale');

    // A current tip, but a confirmed transaction without its block time.
    await tip(CHAIN, 201, 201, NOW + 100);
    await moved('a1', 'tx1', 100_000_000, 0, null);
    await watched('a1', id, 100_000_000);
    await run(NOW + 120);
    expect((await holdings(A))[0].state).toBe('stale');
    // The chain is current; only a block time is missing: current as of the computation.
    expect((await account(A)).synced).toBe(String(NOW + 120));

    // Old tip: the sync service has not confirmed it within the last minute.
    await source.query(`DELETE FROM "btc_address_transaction"`);
    await watched('a1', id, 100_000_000);
    await run(NOW + 600);
    expect((await holdings(A))[0].state).toBe('stale');
    expect(await account(A)).toMatchObject({ computed: String(NOW + 600), synced: String(NOW + 100) });
  });

  it('values mainnet as such, skips an unknown blockchain, and has no tip for a chain without one', async () => {
    const id = await descriptor(A, true, 'Bitcoin');
    await watched('m1', id, 100_000_000, 0, 'synced', 'Bitcoin');
    await descriptor(A, true, 'Litecoin');
    await run();
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ asset_id: 'Bitcoin:BTC', test_value: false, state: 'stale', value_chf: 50_000 }),
    ]);
  });

  it('values only the blockchains the sync service syncs, so a wallet on another one never keeps the total unknown', async () => {
    const id = await descriptor(A);
    await watched('a1', id, 100_000_000);
    // A wallet on a blockchain wallet-api accepts but this sync service never syncs (on prd: every test network).
    await descriptor(A, true, 'BitcoinTestnet4');
    await request(A, 't1', 1, 'BitcoinTestnet4');
    await run(NOW, PORTFOLIO_BATCH, db, [CHAIN]);
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ asset_id: `${CHAIN}:BTC`, state: 'synced', balance: '100000000' }),
    ]);
    expect(await account(A)).toMatchObject({ total_chf: 50_000 });
    expect((await totals(A, '1w')).every((row: { value_chf: number | null }) => row.value_chf !== null)).toBe(true);

    // The same wallets once the sync service syncs that blockchain (the account is due at once): its holding syncs
    // until its wallets are synced.
    await run(NOW + 60, PORTFOLIO_BATCH, db, ['BitcoinTestnet4', CHAIN]);
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ asset_id: `${CHAIN}:BTC`, state: 'synced' }),
      expect.objectContaining({ asset_id: 'BitcoinTestnet4:BTC', state: 'syncing', balance: null }),
    ]);
  });

  it('computes the account with a holding syncing while a requested address is refused for its long history', async () => {
    const OTHER = 'BitcoinTestnet4';
    await tip(OTHER, 300, 300, NOW + 1000);
    const id = await descriptor(A);
    await watched('a1', id, 100_000_000);
    await watched('r1', null, 5_000);
    await request(A, 'r1');
    const other = await descriptor(A, true, OTHER);
    await watched('t1', other, 7_000, 0, 'synced', OTHER);
    await run();
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ asset_id: `${CHAIN}:BTC`, state: 'synced', balance: '100005000' }),
      expect.objectContaining({ asset_id: `${OTHER}:BTC`, state: 'synced', balance: '7000' }),
    ]);

    // The sync service refuses r1 for its long history: it is never read again while the request lives. That is no
    // re-sync of the computed holding, which would keep the whole account stale on its old values: the account is
    // computed, the holding with r1 syncs (its balance unknown, never 0, its points dropped), and the other holding
    // moves on.
    await source.query(
      `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'history too long' WHERE "address" = 'r1'`,
    );
    await watched('t1', other, 9_000, 0, 'synced', OTHER);
    await run(NOW + 60);
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ asset_id: `${CHAIN}:BTC`, state: 'syncing', balance: null, value_chf: null }),
      expect.objectContaining({ asset_id: `${OTHER}:BTC`, state: 'synced', balance: '9000' }),
    ]);
    expect(await account(A)).toMatchObject({ computed: String(NOW + 60), total_chf: null });
    expect(await points(A, '1w')).toEqual([]);
    expect((await points(A, '1w', `${OTHER}:BTC`)).at(-1)).toMatchObject({ balance: '9000' });

    // An address in error for another reason is a re-sync as before: the stored portfolio stays, stale.
    await source.query(`UPDATE "btc_watched_address" SET "status" = 'synced', "last_error" = NULL`);
    await watched('r1', null, 5_000);
    await run(NOW + 120);
    expect((await holdings(A))[0]).toMatchObject({ state: 'synced', balance: '100005000' });
    await source.query(`UPDATE "btc_watched_address" SET "status" = 'error' WHERE "address" = 'r1'`);
    await run(NOW + 180);
    expect(await holdings(A)).toEqual([
      expect.objectContaining({ asset_id: `${CHAIN}:BTC`, state: 'stale', balance: '100005000' }),
      expect.objectContaining({ asset_id: `${OTHER}:BTC`, state: 'stale', balance: '9000' }),
    ]);
    expect((await account(A)).computed).toBe(String(NOW + 120));
  });

  it('deletes the portfolio of an account that has no wallet any more', async () => {
    const id = await descriptor(A);
    await watched('a1', id, 1);
    await run();
    expect(await account(A)).toBeDefined();
    await source.query(`DELETE FROM "btc_wallet_descriptor"`);
    await run(NOW + 60);
    expect(await account(A)).toBeUndefined();
  });

  it('deletes it as well when the wallets go between the listing and the computation', async () => {
    const id = await descriptor(A);
    await watched('a1', id, 1);
    const racing = {
      query: db.query.bind(db),
      transaction: async <T>(work: Parameters<SyncDatabase['transaction']>[0]) => {
        await source.query(`DELETE FROM "btc_wallet_descriptor"`);
        return db.transaction(work) as Promise<T>;
      },
    } as unknown as SyncDatabase;
    await run(NOW, PORTFOLIO_BATCH, racing);
    expect(await account(A)).toBeUndefined();
  });

  it('computes the accounts never computed first, at most a batch per run, and runs again for the rest', async () => {
    await watched('a1', await descriptor(A), 1);
    await run(NOW, 1);
    expect(triggered).toBe(0);
    await watched('b1', await descriptor(B), 2);
    await prices(10);
    // Both are due now (new prices); B was never computed, so it goes first.
    await run(NOW + 60, 1);
    expect(triggered).toBe(1);
    expect(log.entries).toContainEqual(expect.objectContaining({ message: 'portfolio backlog' }));
    expect((await account(B)).computed).toBe(String(NOW + 60));
    expect((await account(A)).computed).toBe(String(NOW));
    await run(NOW + 120, 1);
    expect((await account(A)).computed).toBe(String(NOW + 120));
  });

  it('keeps the data of other accounts apart', async () => {
    await watched('a1', await descriptor(A), 100);
    await watched('b1', await descriptor(B), 7);
    await run();
    expect((await holdings(A))[0].balance).toBe('100');
    expect((await holdings(B))[0].balance).toBe('7');
    const owners = await source.query(`SELECT DISTINCT "wallet_account_id" FROM "portfolio_point" ORDER BY 1`);
    expect(owners).toEqual([{ wallet_account_id: A }, { wallet_account_id: B }]);
  });

  it('lets only the sync service write the portfolio, and wallet-api read it', async () => {
    for (const table of ['portfolio_account', 'portfolio_holding', 'portfolio_point', 'portfolio_total_point']) {
      expect(await asRole(source, API_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
      expect(await asRole(source, API_ROLE, `DELETE FROM "${table}"`)).toContain('permission denied');
      expect(await asRole(source, SYNC_ROLE, `DELETE FROM "${table}"`)).toBe('ok');
    }
    const insert = `INSERT INTO "portfolio_account" VALUES ('${A}', 'k', 'k', now(), now(), now(), 0, 0, 0)`;
    expect(await asRole(source, API_ROLE, insert)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, insert)).toBe('ok');
  });

  it('refuses a balance that is known while syncing, a negative one, and an asset key of another shape', async () => {
    await source.query(`INSERT INTO "portfolio_account" VALUES ($1, 'k', 'k', now(), now(), now(), 0, 0, 0)`, [A]);
    const holding = (asset: string, state: string, balance: string, decimals = 8) =>
      asRole(
        source,
        SYNC_ROLE,
        `INSERT INTO "portfolio_holding" VALUES ('${A}', '${asset}', 'chain', '${state}', ${balance}, false, 1, 1, 1,
           ${decimals}, 'btc')`,
      );
    expect(await holding('Bitcoin:BTC', 'syncing', '1')).toContain('check constraint');
    expect(await holding('Bitcoin:BTC', 'synced', 'NULL')).toContain('check constraint');
    expect(await holding('Bitcoin:BTC', 'synced', '-1')).toContain('check constraint');
    expect(await holding('bitcoin btc', 'synced', '1')).toContain('check constraint');
    expect(await holding('bitcoin:BTC', 'synced', '1')).toContain('check constraint');
    expect(await holding('Ethereum:ETH', 'synced', '1', 37)).toContain('check constraint');
    expect(await holding('Bitcoin:BTC', 'synced', '1')).toBe('ok');
    // Every key and number of decimals the asset registry accepts (1798741200000-AssetRegistry) is stored as well.
    expect(await holding('Polygon:USDC.e', 'synced', '1', 6)).toBe('ok');
    expect(await holding('Ethereum:ETH', 'synced', '1', 36)).toBe('ok');
    // The two fiat balances of the linked DFX account (1799120000000-PortfolioFiatHolding), and no other fiat key.
    expect(await holding('fiat:EUR', 'synced', '1', 2)).toBe('ok');
    expect(await holding('fiat:CHF', 'synced', '1', 2)).toBe('ok');
    expect(await holding('fiat:USD', 'synced', '1', 2)).toContain('check constraint');
    expect(await holding('fiat:eur', 'synced', '1', 2)).toContain('check constraint');
    expect(await holding('Fiat:EUR ', 'synced', '1', 2)).toContain('check constraint');
  });

  it('migrates the fiat holdings down and up again, and computes their accounts again', async () => {
    await source.query(`INSERT INTO "portfolio_account" VALUES ($1, 'k', 'k', now(), now(), now(), 1, 1, 1)`, [A]);
    await source.query(`INSERT INTO "portfolio_account" VALUES ($1, 'k', 'k', now(), now(), now(), 1, 1, 1)`, [B]);
    await source.query(
      `INSERT INTO "portfolio_holding" VALUES ($1, 'fiat:EUR', 'fiat', 'synced', 100, false, 1, 1, 1, 2, 'eur'),
         ($2, 'Bitcoin:BTC', 'chain', 'synced', 1, false, 1, 1, 1, 8, 'btc')`,
      [A, B],
    );
    // Undo the later migrations down to and with this one; runMigrations below applies them all again.
    const applied = async (name: string) =>
      (await source.query(`SELECT 1 FROM "migrations" WHERE "name" = $1`, [name])).length > 0;
    expect(await applied('PortfolioFiatHolding1799120000000')).toBe(true);
    while (await applied('PortfolioFiatHolding1799120000000')) {
      await source.undoLastMigration();
    }
    expect(await source.query(`SELECT "wallet_account_id", "asset_id" FROM "portfolio_holding"`)).toEqual([
      { wallet_account_id: B, asset_id: 'Bitcoin:BTC' },
    ]);
    expect(
      await source.query(
        `SELECT "wallet_account_id", "inputs_key" FROM "portfolio_account" ORDER BY "wallet_account_id"`,
      ),
    ).toEqual([
      { wallet_account_id: A, inputs_key: '' },
      { wallet_account_id: B, inputs_key: 'k' },
    ]);
    const fiat = `INSERT INTO "portfolio_holding"
      VALUES ('${A}', 'fiat:EUR', 'fiat', 'synced', 1, false, 1, 1, 1, 2, 'eur')`;
    expect(await asRole(source, SYNC_ROLE, fiat)).toContain('check constraint');
    await source.runMigrations();
    expect(await asRole(source, SYNC_ROLE, fiat)).toBe('ok');
  });

  describe('with the fiat balances of the linked DFX account', () => {
    /**
     * An active DFX link of the account, linked at `linkedAt` (Unix seconds), as wallet-api stores it (the sealed
     * credential is opaque here: only the sync service opens it, and the fiat store only compares it).
     */
    const link = (account: string, linkedAt = NOW - 10 * DAY) =>
      source.query(
        `INSERT INTO "dfx_link" ("wallet_account_id", "state", "credential", "key_id", "linked_at")
         VALUES ($1, 'active', decode(repeat('ab', 80), 'hex'), '0123456789abcdef', to_timestamp($2))`,
        [account, linkedAt],
      );

    const cents = (amount: string) => toCents(amount) as bigint;

    /**
     * One sync of the account's fiat balances at `syncedAt` (Unix seconds), written by the store of `dfx.fiat-balances`
     * (`DfxFiatStore.save`) as the job writes an answer of the DFX API: the balances `[available, reserved, pending]`,
     * the answer's source time `updated` (Unix seconds), and the movements read in this sync.
     */
    async function fiatSynced(
      account: string,
      syncedAt: number,
      eur: [string, string, string],
      chf: [string, string, string] = ['0.00', '0.00', '0.00'],
      movements: FiatMovement[] = [],
      updated = syncedAt,
    ) {
      const [row] = await source.query(`SELECT "credential", "key_id" FROM "dfx_link" WHERE "wallet_account_id" = $1`, [
        account,
      ]);
      const amounts = ([available, reserved, pending]: [string, string, string]) => ({
        available: cents(available),
        reserved: cents(reserved),
        pending: cents(pending),
      });
      const saved = await new DfxFiatStore(db).save(
        { walletAccountId: account, credential: row.credential, keyId: row.key_id },
        { balances: { EUR: amounts(eur), CHF: amounts(chf) }, updated: at(updated) },
        movements,
        at(syncedAt),
      );
      expect(saved).toBe(true);
    }

    /** A movement of an EUR balance at `time` (Unix seconds), as the DFX API reports it. */
    const movement = (id: string, type: FiatMovement['type'], time: number, available: string, reserved: string) => {
      const net = cents(available) + cents(reserved);
      const moved = net === 0n ? cents(reserved) : net;
      return {
        id,
        type,
        currency: 'EUR',
        amount: moved < 0n ? -moved : moved,
        availableDelta: cents(available),
        reservedDelta: cents(reserved),
        orderId: null,
        transactionUid: null,
        created: at(time),
      } as FiatMovement;
    };

    /** BTC at 45'000 CHF, 50'000 EUR, and 55'000 USD, and the EUR and CHF rates the fiat rate job derives from it. */
    async function pricesWithRates() {
      await source.query(`DELETE FROM "price_quote"; DELETE FROM "price_point"`);
      for (const [currency, price] of [
        ['chf', 45_000],
        ['eur', 50_000],
        ['usd', 55_000],
      ] as const) {
        await source.query(`INSERT INTO "price_quote" VALUES ('btc', $1, $2, now(), now())`, [currency, price]);
        for (const period of ['1d', '1w', '1m', '1y', 'all']) {
          await source.query(
            `INSERT INTO "price_point" VALUES ('btc', $1, $2, to_timestamp($3), $4, now()),
               ('btc', $1, $2, to_timestamp($5), $4, now())`,
            [currency, period, NOW - 400 * DAY, price, NOW - 400 * DAY + 1],
          );
        }
      }
      await fiatRateJob(db, 60_000).run();
    }

    /** One run of the job with the fiat balances part of the portfolio, its clock at `now` (Unix seconds). */
    async function runFiat(now = NOW) {
      const config = { intervalMs: 30_000, batch: PORTFOLIO_BATCH, blockchains: SYNCED, fiat: true };
      await portfolioJob(db, config, countTrigger, log, bitcoinHoldings, () => now * 1000).run();
    }

    const holdingValues = async (id: string) =>
      (
        await source.query(
          `SELECT "asset_id", "source", "state", "balance"::text AS "balance", "value_chf", "value_eur", "value_usd"
           FROM "portfolio_holding" WHERE "wallet_account_id" = $1 ORDER BY "asset_id"`,
          [id],
        )
      ).map((row: Record<string, unknown>) => [
        row.asset_id,
        row.source,
        row.state,
        row.balance,
        row.value_chf,
        row.value_eur,
        row.value_usd,
      ]);

    /** One BTC on the chain since two days, and EUR 150.00 deposited three days ago, of which 30.00 bought crypto. */
    async function walletWithFiat(account: string, syncedAt = NOW - 60) {
      const id = await descriptor(account);
      await watched(`${account}-a1`, id, 100_000_000);
      await moved(`${account}-a1`, `${account}-tx1`, 100_000_000, 0, NOW - 2 * DAY);
      await link(account);
      // 100.00 available and 20.00 still reserved: 120.00; the pending sale proceeds of 5.00 are not counted.
      await fiatSynced(account, syncedAt, ['100.00', '20.00', '5.00'], undefined, [
        movement('d1', 'DepositCredited', NOW - 3 * DAY, '150.00', '0.00'),
        // A reservation moves money between available and reserved and keeps the value; only the settled part leaves.
        movement('r1', 'BuyReserved', NOW - DAY - 3600, '-50.00', '50.00'),
        movement('s1', 'BuySettled', NOW - DAY, '0.00', '-30.00'),
      ]);
    }

    beforeEach(pricesWithRates);

    it('revalues the totals with a new BTC price without adding test coins to money', async () => {
      // A: regtest coins and the fiat balances; B: regtest coins only. One job across the runs, as in the sync service.
      await walletWithFiat(A);
      const id = await descriptor(B);
      await watched('b1', id, 100_000_000);
      await moved('b1', 'btx1', 100_000_000, 0, NOW - 2 * DAY);
      let clock = NOW;
      const config = { intervalMs: 30_000, batch: PORTFOLIO_BATCH, blockchains: SYNCED, fiat: true };
      const job = portfolioJob(db, config, countTrigger, log, bitcoinHoldings, () => clock * 1000);
      await job.run();
      expect(await account(A)).toMatchObject({ total_chf: 108 });
      expect(await account(B)).toMatchObject({ total_chf: 45_000 });

      // A new current BTC price alone: the regtest holdings move; the total of A stays its money, that of B follows.
      await source.query(
        `UPDATE "price_quote" SET "price" = 46000, "synced_at" = now() + interval '60 seconds'
         WHERE "asset" = 'btc' AND "currency" = 'chf'`,
      );
      clock = NOW + 60;
      await job.run();
      expect(await holdingValues(A)).toContainEqual([
        'BitcoinRegtest:BTC',
        'chain',
        'synced',
        '100000000',
        46_000,
        50_000,
        55_000,
      ]);
      expect(await account(A)).toMatchObject({ total_chf: 108, total_eur: 120 });
      expect(await account(B)).toMatchObject({ total_chf: 46_000, total_eur: 50_000 });
      expect((await totals(A, '1w')).at(-1)).toMatchObject({ value_chf: 108 });
      expect((await totals(B, '1w')).at(-1)).toMatchObject({ value_chf: 46_000 });
    });

    it('counts the EUR and CHF balances in the holdings, the totals, and every point of the history', async () => {
      await walletWithFiat(A);
      await runFiat();

      expect(await holdingValues(A)).toEqual([
        ['BitcoinRegtest:BTC', 'chain', 'synced', '100000000', 45_000, 50_000, 55_000],
        ['fiat:CHF', 'fiat', 'synced', '0', 0, 0, 0],
        // 120.00 EUR at 0.9 CHF and 1.1 USD per EUR.
        ['fiat:EUR', 'fiat', 'synced', '12000', 108, 120, 132],
      ]);
      // The regtest coins are a test value: never added to the money of the fiat balances (`countedHoldings`).
      expect(await account(A)).toMatchObject({
        total_chf: 108,
        total_eur: 120,
        total_usd: 132,
        computed: String(NOW),
        synced: String(NOW),
      });
      const week = await totals(A, '1w');
      const at = (from: number, to: number) =>
        week.find((row: { time: string }) => Number(row.time) > from && Number(row.time) < to).value_chf;
      // Before the deposit nothing; after it 150.00 EUR; then the regtest BTC, which the total does not count; then the
      // settled buy leaves the fiat balance.
      expect(week[0].value_chf).toBe(0);
      expect(at(NOW - 3 * DAY, NOW - 2 * DAY)).toBe(135);
      expect(at(NOW - 2 * DAY, NOW - DAY)).toBe(135);
      expect(at(NOW - DAY, NOW)).toBe(108);
      expect(week.at(-1)).toMatchObject({ time: String(NOW), value_chf: 108 });
      const eur = await points(A, '1w', 'fiat:EUR');
      expect(eur[0]).toMatchObject({ balance: '0', value_chf: 0 });
      expect(eur.at(-1)).toMatchObject({ balance: '12000', value_chf: 108 });
      // The wallets of the account include its DFX link.
      expect((await account(A)).wallets_key).toBe(await walletsKey(A, true));
    });

    /** The md5 of the account's wallets, its descriptors and, with `withLink`, its DFX link. */
    async function walletsKey(id: string, withLink: boolean): Promise<string> {
      const descriptors = await source.query(
        `SELECT concat_ws(',', 'd', "blockchain", "id") AS "part" FROM "btc_wallet_descriptor"
         WHERE "wallet_account_id" = $1`,
        [id],
      );
      const links = await source.query(
        `SELECT concat_ws(',', 'f', extract(epoch FROM "linked_at")) AS "part" FROM "dfx_link"
         WHERE "wallet_account_id" = $1`,
        [id],
      );
      const parts = [...descriptors, ...(withLink ? links : [])].map((row: { part: string }) => row.part);
      const [row] = await source.query(`SELECT md5(string_agg(p, '|' ORDER BY p)) AS "key" FROM unnest($1::text[]) p`, [
        parts,
      ]);
      return row.key;
    }

    it('leaves the fiat balances out while they are not part of the portfolio', async () => {
      await walletWithFiat(A);
      await run();
      expect(await holdingValues(A)).toEqual([
        ['BitcoinRegtest:BTC', 'chain', 'synced', '100000000', 45_000, 50_000, 55_000],
      ]);
      expect(await account(A)).toMatchObject({ total_chf: 45_000, wallets_key: await walletsKey(A, false) });
      expect(await points(A, '1w', 'fiat:EUR')).toEqual([]);
    });

    /** The balance of the stored point of the holding and period at the first grid time after `time`. */
    const balanceAfter = async (id: string, assetId: string, time: number) =>
      (await points(id, '1w', assetId)).find((row: { time: string }) => Number(row.time) > time).balance;

    it('answers a linked account without a chain wallet', async () => {
      await link(B, NOW - 2 * DAY);
      // The CHF balance without movements; the DFX API changed it five days ago, before the link.
      await fiatSynced(B, NOW - 60, ['0.00', '0.00', '0.00'], ['50.00', '0.00', '0.00'], [], NOW - 5 * DAY);
      await runFiat();
      expect(await holdingValues(B)).toEqual([
        ['fiat:CHF', 'fiat', 'synced', '5000', 50, 55.56, 61.11],
        ['fiat:EUR', 'fiat', 'synced', '0', 0, 0, 0],
      ]);
      expect(await account(B)).toMatchObject({ total_chf: 50 });
      // Without movements, the balance counts from its source time on, which is before the link.
      expect(await balanceAfter(B, 'fiat:CHF', NOW - 6 * DAY)).toBe('0');
      expect(await balanceAfter(B, 'fiat:CHF', NOW - 5 * DAY)).toBe('5000');
    });

    it('keeps the history and computes nothing when only the source time of an answer moves', async () => {
      // A DFX API whose `updated` is the time of each answer: the balance without movements counts from the link on.
      await link(B, NOW - 2 * DAY);
      await fiatSynced(B, NOW - 60, ['0.00', '0.00', '0.00'], ['50.00', '0.00', '0.00']);
      await runFiat();
      expect(await balanceAfter(B, 'fiat:CHF', NOW - 3 * DAY)).toBe('0');
      expect(await balanceAfter(B, 'fiat:CHF', NOW - 2 * DAY)).toBe('5000');
      const before = await points(B, '1w', 'fiat:CHF');

      // The next answer: the same amounts with a new source time. The account is only checked; no point moves.
      await fiatSynced(B, NOW + 30, ['0.00', '0.00', '0.00'], ['50.00', '0.00', '0.00']);
      const [stored] = await source.query(
        `SELECT extract(epoch FROM "source_updated_at")::bigint AS "t" FROM "fiat_balance"
         WHERE "wallet_account_id" = $1 AND "currency" = 'CHF'`,
        [B],
      );
      expect(Number(stored.t)).toBe(NOW + 30);
      await runFiat(NOW + 60);
      expect(await account(B)).toMatchObject({ computed: String(NOW), checked: String(NOW + 60) });
      expect(await points(B, '1w', 'fiat:CHF')).toEqual(before);
    });

    it('answers the fiat holdings syncing before the first fiat sync, never as 0', async () => {
      const id = await descriptor(A);
      await watched('a1', id, 100_000_000);
      await link(A);
      await runFiat();
      expect(await holdingValues(A)).toEqual([
        ['BitcoinRegtest:BTC', 'chain', 'synced', '100000000', 45_000, 50_000, 55_000],
        ['fiat:CHF', 'fiat', 'syncing', null, null, null, null],
        ['fiat:EUR', 'fiat', 'syncing', null, null, null, null],
      ]);
      expect(await account(A)).toMatchObject({ total_chf: null });
      // The first fiat sync makes the account due and computes it.
      await fiatSynced(A, NOW, ['10.00', '0.00', '0.00']);
      await runFiat(NOW + 30);
      expect(await account(A)).toMatchObject({ total_chf: 9, computed: String(NOW + 30) });
    });

    it('marks the fiat holdings stale after five minutes, and computes nothing for an unchanged sync', async () => {
      await walletWithFiat(A);
      await runFiat();
      const before = await totals(A, '1w');

      // A fiat sync that changes no balance and no movement and keeps them current: the account is only checked.
      await fiatSynced(A, NOW + 30, ['100.00', '20.00', '5.00']);
      await runFiat(NOW + 60);
      expect(await totals(A, '1w')).toEqual(before);
      expect(await account(A)).toMatchObject({ computed: String(NOW), checked: String(NOW + 60) });

      // No fiat sync for more than five minutes: the fiat holdings are stale, known current up to their last sync.
      await runFiat(NOW + 30 + 301);
      expect(await holdingValues(A)).toEqual([
        ['BitcoinRegtest:BTC', 'chain', 'synced', '100000000', 45_000, 50_000, 55_000],
        ['fiat:CHF', 'fiat', 'stale', '0', 0, 0, 0],
        ['fiat:EUR', 'fiat', 'stale', '12000', 108, 120, 132],
      ]);
      expect(await account(A)).toMatchObject({ total_chf: 108, synced: String(NOW + 30) });

      // A sync again: current.
      await fiatSynced(A, NOW + 400, ['100.00', '20.00', '5.00']);
      await runFiat(NOW + 420);
      expect((await holdingValues(A)).map((row: unknown[]) => row[2])).toEqual(['synced', 'synced', 'synced']);
    });

    it('recomputes the history when a movement arrives, and drops the fiat holdings when the link ends', async () => {
      await walletWithFiat(A);
      await runFiat();
      await fiatSynced(A, NOW, ['60.00', '20.00', '5.00'], undefined, [
        movement('p1', 'PayoutSent', NOW - DAY / 2, '-40.00', '0.00'),
      ]);
      await runFiat(NOW + 30);
      expect(await holdingValues(A)).toContainEqual(['fiat:EUR', 'fiat', 'synced', '8000', 72, 80, 88]);
      const week = await totals(A, '1w');
      expect(week.find((row: { time: string }) => Number(row.time) > NOW - DAY / 2).value_chf).toBe(72);

      // The link ends (revoked; the sync service deletes the fiat rows with the credential): no fiat holding is left.
      await source.query(
        `UPDATE "dfx_link" SET "state" = 'revoked', "credential" = NULL, "key_id" = NULL
         WHERE "wallet_account_id" = $1`,
        [A],
      );
      await runFiat(NOW + 60);
      expect(await holdingValues(A)).toEqual([
        ['BitcoinRegtest:BTC', 'chain', 'synced', '100000000', 45_000, 50_000, 55_000],
      ]);
      expect(await points(A, '1w', 'fiat:EUR')).toEqual([]);
      expect(await account(A)).toMatchObject({ total_chf: 45_000 });
    });
  });

  it('runs only while the feature portfolioHistory is on', async () => {
    // By default it reads the switches of the environment file; the test sets them itself (CONTRIBUTING.md, "Switch
    // changes"). Without fiatBalances and dfxHistory the fiat balances are not part of the portfolio.
    const portfolioOnly = { portfolioHistory: true, fiatBalances: false, dfxHistory: false, waystoneRegtest: false };
    const withFiat = { portfolioHistory: true, fiatBalances: true, dfxHistory: true, waystoneRegtest: false };
    for (const environment of ['prd', 'loc'] as const) {
      withSwitches(environment, { walletFeatures: portfolioOnly, walletFamilies: { spark: false } }, () => {
        expect(readPortfolioSyncConfig({}, environment)).toEqual({
          enabled: true,
          intervalMs: 30_000,
          batch: PORTFOLIO_BATCH,
          blockchains: [],
          fiat: false,
          spark: false,
          waystone: false,
        });
      });
    }
    // With fiatBalances and dfxHistory on as well, the fiat balances are part of the portfolio; one of them is not enough.
    withSwitches('dev', { walletFeatures: withFiat, walletFamilies: { spark: false } }, () => {
      expect(readPortfolioSyncConfig({}, 'dev')).toEqual({
        enabled: true,
        intervalMs: 30_000,
        batch: PORTFOLIO_BATCH,
        blockchains: [],
        fiat: true,
        spark: false,
        waystone: false,
      });
    });
    for (const [fiatBalances, dfxHistory] of [
      [true, false],
      [false, true],
    ]) {
      withSwitches('dev', { walletFeatures: { portfolioHistory: true, fiatBalances, dfxHistory } }, () => {
        expect(readPortfolioSyncConfig({}, 'dev')).toMatchObject({ enabled: true, fiat: false });
      });
    }
    withSwitches('prd', { walletFeatures: { portfolioHistory: false } }, () => {
      expect(readPortfolioSyncConfig({}, 'prd')).toEqual({ enabled: false });
    });
    // Only while both are on, whatever the portfolio switch says.
    withSwitches('stg', { walletFeatures: { fiatBalances: false, dfxHistory: false } }, () => {
      expect(readPortfolioSyncConfig({}, 'stg', () => true)).toMatchObject({ enabled: true, fiat: false });
    });
    expect(
      readPortfolioSyncConfig(
        {},
        'dev',
        () => true,
        () => false,
      ),
    ).toMatchObject({ enabled: true, fiat: false });
    expect(
      readPortfolioSyncConfig(
        {},
        'prd',
        () => false,
        () => true,
      ),
    ).toEqual({ enabled: false });
    // It values the blockchains the sync service syncs, with the rules of the chain sync (testnet4 only on loc).
    expect(
      readPortfolioSyncConfig({ SYNC_BITCOIN_BLOCKCHAINS: ' Bitcoin, BitcoinTestnet4 ' }, 'loc', () => true),
    ).toMatchObject({
      blockchains: ['Bitcoin', 'BitcoinTestnet4'],
    });
    expect(() => readPortfolioSyncConfig({ SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinTestnet4' }, 'prd', () => true)).toThrow(
      'SYNC_BITCOIN_BLOCKCHAINS: BitcoinTestnet4 is not synced when ENVIRONMENT is prd',
    );
    expect(readPortfolioSyncConfig({ SYNC_PORTFOLIO_INTERVAL_SECONDS: '10' }, 'stg', () => true)).toMatchObject({
      intervalMs: 10_000,
    });
    expect(() => readPortfolioSyncConfig({ SYNC_PORTFOLIO_INTERVAL_SECONDS: '1' }, 'dev', () => true)).toThrow(
      'SYNC_PORTFOLIO_INTERVAL_SECONDS must be an integer between 5 and 30',
    );
    // At most a quarter of the time after which the routes answer an account stale, so a healthy job never makes one
    // stale.
    expect(PORTFOLIO_MAX_INTERVAL_SECONDS * 1000 * 4).toBe(PORTFOLIO_STALE_AFTER_MS);
    expect(readPortfolioSyncConfig({ SYNC_PORTFOLIO_INTERVAL_SECONDS: '30' }, 'dev', () => true)).toMatchObject({
      intervalMs: 30_000,
    });
    expect(() => readPortfolioSyncConfig({ SYNC_PORTFOLIO_INTERVAL_SECONDS: '31' }, 'dev', () => true)).toThrow(
      'SYNC_PORTFOLIO_INTERVAL_SECONDS must be an integer between 5 and 30',
    );

    const triggers: string[] = [];
    const context = (environment: 'prd' | 'loc'): SyncContext => ({
      env: { SYNC_BITCOIN_BLOCKCHAINS: environment === 'prd' ? 'Bitcoin' : CHAIN },
      config: { environment, databaseUrl: testDatabaseUrl(), health: { host: '127.0.0.1', port: 0 }, staleAfterMs: 1 },
      db,
      metrics: new SyncMetrics(),
      log,
      trigger: (job) => triggers.push(job),
    });
    // Without the fiat balances only the portfolio job runs.
    for (const environment of ['prd', 'loc'] as const) {
      const module = await withSwitchesAsync(environment, { walletFeatures: portfolioOnly }, () =>
        portfolioModule(context(environment)),
      );
      expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([[PORTFOLIO_JOB, 30_000]]);
    }
    // While the switch portfolioHistory of the environment is off, the module has no job.
    const switchedOff = await withSwitchesAsync('loc', { walletFeatures: { portfolioHistory: false } }, () =>
      portfolioModule(context('loc')),
    );
    expect(switchedOff.jobs).toEqual([]);
    const { jobs } = await withSwitchesAsync('loc', { walletFeatures: withFiat }, () =>
      portfolioModule(context('loc')),
    );
    // With the fiat balances part of the portfolio (dev), the fiat rate job runs next to it.
    expect(jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      [PORTFOLIO_JOB, 30_000],
      [FIAT_RATES_JOB, FIAT_RATES_INTERVAL_MS],
    ]);
    // The module's job runs on the real clock against the database.
    await watched('a1', await descriptor(A), 3);
    await jobs[0].run();
    expect((await holdings(A))[0].balance).toBe('3');
    expect(triggers).toEqual([]);
    // Its fiat rate job derives the value of one EUR and one CHF from the stored BTC prices.
    await jobs[1].run();
    const [rate] = await source.query(`SELECT "price" FROM "price_quote" WHERE "asset" = 'eur' AND "currency" = 'chf'`);
    expect(rate.price).toBe(1);
    // Without the fiat balances in the portfolio there is no fiat rate job.
    const config = { intervalMs: 30_000, batch: PORTFOLIO_BATCH, blockchains: SYNCED };
    expect(portfolioJobs(db, { ...config, fiat: false }, countTrigger, log).map((job) => job.name)).toEqual([
      PORTFOLIO_JOB,
    ]);
    expect(portfolioJobs(db, config, countTrigger, log).map((job) => job.name)).toEqual([PORTFOLIO_JOB]);
  });

  it("starts the module's job again at once while more accounts are due than one run computes", async () => {
    const triggers: string[] = [];
    const { jobs } = await withSwitchesAsync('loc', { walletFeatures: { portfolioHistory: true } }, () =>
      portfolioModule({
        env: { SYNC_BITCOIN_BLOCKCHAINS: CHAIN },
        config: {
          environment: 'loc',
          databaseUrl: testDatabaseUrl(),
          health: { host: '127.0.0.1', port: 0 },
          staleAfterMs: 1,
        },
        db,
        metrics: new SyncMetrics(),
        log,
        trigger: (job) => triggers.push(job),
      }),
    );
    await source.query(`INSERT INTO "wallet_account" ("id") SELECT gen_random_uuid() FROM generate_series(1, $1)`, [
      PORTFOLIO_BATCH + 1,
    ]);
    await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key", "scanned_at")
       SELECT $1, a."id", 'wpkh(' || a."id" || ')', ${fixtureAccountKeySql(`('wpkh(' || a."id" || ')')`)}, now()
       FROM "wallet_account" a WHERE a."id" NOT IN ($2, $3)`,
      [CHAIN, A, B],
    );
    await jobs[0].run();
    expect(triggers).toEqual([PORTFOLIO_JOB]);
    const [{ n }] = await source.query(`SELECT count(*)::int AS "n" FROM "portfolio_account"`);
    expect(n).toBe(PORTFOLIO_BATCH);
  });

  it('migrates down and up again', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'PortfolioHistory%'`)).length > 0) {
      await source.undoLastMigration();
    }
    const tables = await source.query(
      `SELECT to_regclass('portfolio_point') AS p, to_regclass('portfolio_account') AS a`,
    );
    expect(tables).toEqual([{ p: null, a: null }]);
    await source.runMigrations();
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "portfolio_total_point"')).toBe('ok');
  });
});
